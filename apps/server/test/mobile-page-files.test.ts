import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { pageFilesSchema, type MobileDatabaseFrame, type PageFiles } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { timeOrderedId } from "../src/audit.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { applyPage, collect, deviceDatabase, responsePage } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/** The section "Files" of an item's page, as a device asks for it and changes it. The browser's side: page-files.test.ts. */

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let app: FastifyInstance;
let boris: Client;
type Headers = Record<string, string>;
/** The devices of these people. Eve has nothing at all, the guests this one item only. */
let mine: Headers;
let eve: Headers;
let editor: Headers;
let viewer: Headers;
let commenter: Headers;
let browsers: Record<"eve" | "editor" | "viewer" | "commenter", Client>;
let database: string;
let column: string;
let item: string;
let other: string;

const ok = <T = any>(res: LightMyRequestResponse): T => {
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json();
};
const at = (page: string, id = "") => `/api/pages/${page}/attachments${id && `/${id}`}`;
const online = () => ({ "idempotency-key": timeOrderedId(), "x-nibloft-generation": mobileGeneration(app.db) });
const call = (by: Headers, method: "GET" | "PATCH" | "DELETE" | "POST", url: string, body?: object, headers = method === "GET" ? {} : online()) =>
  new Client(app).request(method, url, body, { ...by, ...headers });
const list = async (by: Headers, page = item) => pageFilesSchema.parse(ok(await call(by, "GET", at(page)))) as PageFiles;
const names = async (by: Headers, page = item) => (await list(by, page)).files.map(({ filename }) => filename);

const uploads = "/api/mobile/v1/assets/uploads";
const start = (by: Headers, page: string, name: string, bytes = Buffer.from(name)) => {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const incarnation = mobileGeneration(app.db);
  const input = {
    incarnation,
    requestId: timeOrderedId(),
    target: { kind: "attachment", pageId: page },
    filename: name,
    mediaType: "text/plain",
    size: bytes.length,
    sha256,
  };
  return call(by, "POST", uploads, input, {} as never);
};
const chunk = (by: Headers, stageId: string, name: string) =>
  new Client(app).request("PATCH", `${uploads}?incarnation=${mobileGeneration(app.db)}&stageId=${stageId}&offset=0`, Buffer.from(name), {
    ...by,
    "content-type": "application/octet-stream",
  });
const finalize = (by: Headers, stageId: string) =>
  call(by, "POST", `${uploads}/finalize`, { incarnation: mobileGeneration(app.db), stageId, requestId: timeOrderedId() }, {} as never);
const download = (by: Headers, id: string) => call(by, "GET", `/api/mobile/v1/assets/download?id=${id}&incarnation=${mobileGeneration(app.db)}`);
const said = ({ statusCode, body }: LightMyRequestResponse) => [statusCode, body];
async function add(by: Headers, page: string, name: string): Promise<string> {
  const { stageId } = ok(await start(by, page, name));
  ok(await chunk(by, stageId, name));
  return ok(await finalize(by, stageId)).asset.id;
}
const share = async (page: string, who: Client, role: string) => ok(await boris.put(`/api/pages/${page}/shares`, { userId: await who.id(), role }));
const lock = async (locked: boolean) => ok(await boris.patch(`/api/pages/${item}`, { locked }));

const section = (kind: string) => ({ id: kind, kind, title: "", folded: false });
const layout = (...kinds: string[]) => ({
  format: 1,
  layouts: [{ id: "l", name: "L", tabs: [{ id: "t", name: "", main: kinds.map(section), side: [] }] }],
  properties: {},
});
async function show(...kinds: string[]) {
  const { version } = ok(await boris.get(`/api/databases/${database}`)).presentation;
  ok(await boris.put(`/api/databases/${database}/presentation`, { baseVersion: version, document: layout(...kinds) }));
}

/** New sessions for a group of tests: what one session may write in a minute is limited. */
async function signIn() {
  const device = async (client: Client) => bearer((await signInDevice(new Client(app), client)).access_token);
  [mine, eve, editor, viewer, commenter] = [
    await device(boris),
    await device(browsers.eve),
    await device(browsers.editor),
    await device(browsers.viewer),
    await device(browsers.commenter),
  ];
}

beforeAll(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  const person = async (name: string, guest = true) => {
    const made = await inviteUser(app, boris, { name, email: `${name.toLowerCase()}@example.test`, password: `${name}-passphrase`, locale: "en" });
    if (guest) app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(await made.id());
    return made;
  };
  browsers = { eve: await person("Eve", false), editor: await person("Edda"), viewer: await person("Vera"), commenter: await person("Cora") };
  const workspaceId = await boris.personalWorkspace();
  database = ok(await boris.post("/api/databases", { workspaceId, title: "Items" })).database.id;
  column = ok(await boris.post(`/api/databases/${database}/properties`, { name: "Contract", type: "file" })).property.id;
  await show("text", "files");
  await signIn();
});
beforeEach(async () => {
  const row = async (title: string) => ok(await boris.post(`/api/databases/${database}/rows`, { title })).row.id as string;
  [item, other] = [await row("Item"), await row("Other item")];
  for (const role of ["editor", "viewer", "commenter"] as const) await share(item, browsers[role], role);
});
afterAll(async () => {
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

describe("access of a device", () => {
  it("gives everybody the list they have in the browser", async () => {
    const id = await add(editor, item, "plan.txt");
    expect((await list(mine)).files).toEqual([expect.objectContaining({ id, filename: "plan.txt", createdBy: expect.objectContaining({ name: "Edda" }) })]);
    for (const [device, browser] of [
      [editor, browsers.editor],
      [viewer, browsers.viewer],
      [commenter, browsers.commenter],
    ] as const)
      expect(await list(device)).toEqual(ok(await browser.get(at(item))));
    expect(await list(viewer)).toMatchObject({ canEdit: false });
    expect(await list(editor)).toMatchObject({ canEdit: true });
  });

  it("answers somebody without the item as if there were none, and a guest for the item next to it", async () => {
    const [id, next] = [await add(mine, item, "secret name.txt"), await add(mine, other, "next.txt")];
    const tryAll = async (by: Headers, page: string, file: string) => {
      const all = [
        await call(by, "GET", at(page)),
        await call(by, "PATCH", at(page, file), { filename: "taken.txt" }),
        await call(by, "DELETE", at(page, file)),
        await call(by, "DELETE", `${at(page, file)}?used=1`),
        await start(by, page, "new.txt"),
      ];
      return all.map(({ statusCode, body }) => [statusCode, body]);
    };
    const real = await tryAll(eve, item, id);
    expect(real.map(([status]) => status)).toEqual([404, 404, 404, 404, 404]);
    expect(real).toEqual(await tryAll(eve, randomUUID(), id));
    for (const guest of [editor, viewer]) expect((await tryAll(guest, other, next)).map(([status]) => status)).toEqual([404, 404, 404, 404, 404]);
    for (const reader of [viewer, commenter]) expect((await tryAll(reader, item, id)).map(([status]) => status)).toEqual([200, 404, 404, 404, 404]);
    expect([await names(mine), await names(mine, other)]).toEqual([["secret name.txt"], ["next.txt"]]);
  });

  it("lets a guest with this one item add, rename and delete", async () => {
    const id = await add(editor, item, "draft.txt");
    ok(await call(editor, "PATCH", at(item, id), { filename: "final.txt" }));
    expect(await names(viewer)).toEqual(["final.txt"]);
    ok(await call(editor, "DELETE", at(item, id)));
    expect(await names(editor)).toEqual([]);
  });

  it("offers a locked item nothing, at each step of an upload", async () => {
    const id = await add(mine, item, "kept.txt");
    const { stageId } = ok(await start(mine, item, "late.txt"));
    const open = ok(await start(mine, item, "later.txt")).stageId;
    ok(await chunk(mine, open, "later.txt"));
    await lock(true);
    for (const res of [
      await start(mine, item, "new.txt"),
      await chunk(mine, stageId, "late.txt"),
      await finalize(mine, open),
      await call(mine, "PATCH", at(item, id), { filename: "x" }),
      await call(mine, "DELETE", `${at(item, id)}?used=1`),
    ])
      expect(res.statusCode, res.body).toBe(423);
    expect(await list(mine)).toMatchObject({ canEdit: false, files: [{ filename: "kept.txt" }] });
  });

  it("refuses an upload whose role is taken away on the way", async () => {
    const { stageId } = ok(await start(editor, item, "late.txt"));
    ok(await chunk(editor, stageId, "late.txt"));
    await share(item, browsers.editor, "viewer");
    expect((await finalize(editor, stageId)).statusCode).toBe(404);
    expect(await names(mine)).toEqual([]);
  });

  it("doesn't reach a file of another item or of a column through this item, also not for the owner", async () => {
    const [next, contract] = [await add(mine, other, "next.txt"), await add(mine, item, "contract.txt")];
    ok(await boris.patch(`/api/databases/${database}/rows/${item}`, { values: { [column]: [{ id: contract, name: "contract.txt" }] } }));
    for (const by of [mine, editor]) {
      for (const id of [next, contract]) {
        const tries = async (file: string) => [
          said(await call(by, "PATCH", at(item, file), { filename: "taken.txt" })),
          said(await call(by, "DELETE", at(item, file))),
          said(await call(by, "DELETE", `${at(item, file)}?used=1`)),
        ];
        const real = await tries(id);
        expect(real.map(([status]) => status)).toEqual([404, 404, 404]);
        expect(real).toEqual(await tries(randomUUID()));
      }
    }
    expect(await names(mine, other)).toEqual(["next.txt"]);
    expect((await download(mine, contract)).statusCode).toBe(200);
  });

  it("answers an item in the trash as if there were none, also its owner", async () => {
    const id = await add(mine, item, "kept.txt");
    ok(await boris.delete(`/api/pages/${item}`));
    for (const by of [mine, editor]) {
      for (const res of [
        await call(by, "GET", at(item)),
        await call(by, "PATCH", at(item, id), { filename: "x.txt" }),
        await call(by, "DELETE", `${at(item, id)}?used=1`),
        await start(by, item, "new.txt"),
        await download(by, id),
      ])
        expect(res.statusCode, res.body).toBe(404);
    }
  });

  it("keeps an upload to the device and the item it was started for, and lists it only when it is done", async () => {
    const { stageId } = ok(await start(editor, item, "plan.txt"));
    ok(await chunk(editor, stageId, "plan.txt"));
    const second = bearer((await signInDevice(new Client(app), browsers.editor)).access_token);
    for (const by of [mine, viewer, second]) {
      expect((await chunk(by, stageId, "plan.txt")).statusCode).toBe(404);
      expect((await finalize(by, stageId)).statusCode).toBe(404);
    }
    for (const by of [editor, mine]) expect((await download(by, stageId)).statusCode).toBe(404);
    expect(await names(mine)).toEqual([]);
    expect(ok(await finalize(editor, stageId))).toMatchObject({ pageId: item });
    expect([await names(mine), await names(mine, other)]).toEqual([["plan.txt"], []]);
  });
});

describe("a change from a device", () => {
  beforeAll(signIn);

  it("needs the headers of an online write, and answers a repeated one as before", async () => {
    const id = await add(mine, item, "draft.txt");
    expect((await call(mine, "DELETE", at(item, id), undefined, {} as never)).statusCode).toBeGreaterThanOrEqual(400);
    expect(await names(mine)).toEqual(["draft.txt"]);
    const headers = online();
    for (let i = 0; i < 2; i++) expect(ok(await call(mine, "DELETE", at(item, id), undefined, headers))).toEqual({ ok: true });
    expect((await call(mine, "DELETE", at(item, id))).statusCode).toBe(404);
  });

  it("isn't answered again for somebody else, nor once the item is no longer shared", async () => {
    const id = await add(mine, item, "draft.txt");
    const headers = online();
    ok(await call(editor, "DELETE", at(item, id), undefined, headers));
    expect((await call(viewer, "DELETE", at(item, id), undefined, headers)).statusCode).toBe(404);
    ok(await boris.delete(`/api/pages/${item}/shares/${await browsers.editor.id()}`));
    expect((await call(editor, "DELETE", at(item, id), undefined, headers)).statusCode).toBe(404);
  });

  it("deletes the bytes too, but not those of a duplicated item", async () => {
    const id = await add(mine, item, "plan.txt");
    ok(await boris.post(`/api/databases/${database}/rows/${item}/duplicate`, {}));
    const copy = app.db.$client.prepare("SELECT id FROM attachments WHERE filename = 'plan.txt' AND page_id NOT IN (?, ?)").pluck();
    const [copied] = copy.all(item, other).slice(-1) as string[];
    const stored = () => fs.readdirSync(app.config.dataDir, { recursive: true }).filter((name) => String(name).includes(id));
    expect(stored()).not.toEqual([]);
    ok(await call(editor, "DELETE", at(item, id)));
    expect(stored()).toEqual([]);
    expect((await download(mine, copied!)).statusCode).toBe(200);
  });

  it("asks before it deletes a file of the text, and does it with the same key after that", async () => {
    const id = await add(mine, item, "photo.txt");
    const content = { type: "doc", content: [{ type: "image", attrs: { src: `/api/attachments/${id}` } }] };
    ok(await boris.put(`/api/pages/${item}/content`, { content }));
    const headers = online();
    const refused = await call(mine, "DELETE", at(item, id), undefined, headers);
    expect([refused.statusCode, refused.json().error]).toEqual([409, "file_in_text"]);
    expect((await list(mine)).files[0]).toMatchObject({ id, inText: true });
    ok(await call(mine, "DELETE", `${at(item, id)}?used=1`, undefined, headers));
    expect(await names(mine)).toEqual([]);
  });
});

describe("what a copy of the database says of it", () => {
  const stamp = (frames: Map<string, MobileDatabaseFrame>, row = item) => {
    const frame = frames.get(JSON.stringify(["row", row]));
    return frame?.type === "row" ? frame.files : null;
  };
  async function copy(by: Headers, scope: { databaseId: string; rowId?: string }) {
    const read = deviceDatabase(app, by);
    const { frames, page } = await collect(read, scope);
    let cursor = page.cursor;
    return {
      frames,
      pull: async () => {
        const reply = responsePage(await read("changes", scope, cursor));
        applyPage(frames, reply);
        cursor = reply.cursor;
        return { stamp: stamp(frames), changes: reply.changes };
      },
    };
  }

  it("is another text after a file was added, renamed or deleted, for the database and for one item", async () => {
    const whole = await copy(mine, { databaseId: database });
    const one = await copy(viewer, { databaseId: database, rowId: item });
    expect([stamp(whole.frames), stamp(one.frames)]).toEqual([undefined, undefined]);
    const seen = new Set<string | null | undefined>([undefined]);
    const next = async (distinct = true) => {
      const [a, b] = [await whole.pull(), await one.pull()];
      expect(a.stamp).toBe(b.stamp);
      if (distinct) expect(seen).not.toContain(a.stamp);
      // Only this row was sent again.
      expect(a.changes.map(({ key }) => key)).toEqual([JSON.stringify(["row", item])]);
      seen.add(a.stamp);
      return a.stamp;
    };
    const id = await add(mine, item, "draft.txt");
    const first = await next();
    ok(await boris.patch(at(item, id), { filename: "final.txt" }));
    await next();
    const second = await add(editor, item, "more.txt");
    await next();
    ok(await boris.patch(at(item, id), { filename: "draft.txt" }));
    await next();
    ok(await boris.delete(at(item, second)));
    // The same list as at first.
    expect(await next(false)).toBe(first);
    // A lock decides whether they can be changed.
    ok(await boris.patch(`/api/pages/${item}`, { locked: true }));
    await next();
    ok(await boris.patch(`/api/pages/${item}`, { locked: false }));
    expect(await next(false)).toBe(first);
    ok(await boris.delete(at(item, id)));
    expect((await whole.pull()).stamp).toBeUndefined();
    ok(await boris.patch(`/api/pages/${item}`, { locked: true }));
    expect((await whole.pull()).stamp).toEqual(expect.any(String));
    ok(await boris.patch(`/api/pages/${item}`, { locked: false }));
    expect((await whole.pull()).stamp).toBeUndefined();
  });

  it("goes only to who can read the item, and names no file", async () => {
    const id = await add(mine, item, "Payroll 2026.pdf");
    const asks = async (by: Headers, scope: Record<string, string>) => (await deviceDatabase(app, by)("projection", scope)).statusCode;
    expect([await asks(eve, { databaseId: database }), await asks(eve, { databaseId: database, rowId: item })]).toEqual([404, 404]);
    expect([await asks(viewer, { databaseId: database }), await asks(viewer, { databaseId: database, rowId: other })]).toEqual([404, 404]);
    const { frames } = await copy(viewer, { databaseId: database, rowId: item });
    expect(stamp(frames)).toEqual(expect.any(String));
    const sent = JSON.stringify([...frames]);
    expect(sent).not.toContain("Payroll");
    expect(sent).not.toContain(id);
  });

  it("is missing where no layout shows files, and names no file of a column", async () => {
    const id = await add(mine, item, "contract.txt");
    const before = await copy(viewer, { databaseId: database, rowId: item });
    expect(stamp(before.frames)).toEqual(expect.any(String));
    ok(await boris.patch(`/api/databases/${database}/rows/${item}`, { values: { [column]: [{ id, name: "contract.txt" }] } }));
    expect((await before.pull()).stamp).toBeUndefined();
    await add(mine, item, "plan.txt");
    const whole = await copy(mine, { databaseId: database });
    expect(stamp(whole.frames)).toEqual(expect.any(String));
    await show("text");
    expect((await whole.pull()).stamp).toBeUndefined();
    await show("text", "files");
    expect((await whole.pull()).stamp).toEqual(expect.any(String));
  });
});

it("puts the files of the section among those a device keeps with the item, only where a layout shows it", async () => {
  const id = await add(mine, item, "plan.txt");
  const kept = async (by: Headers) => {
    const res = await call(by, "GET", `/api/mobile/v1/assets/manifest?incarnation=${mobileGeneration(app.db)}&pageId=${item}`);
    return ok(res).pages[0].assets.map((asset: { id: string }) => asset.id);
  };
  expect(await kept(viewer)).toEqual([id]);
  await show("text");
  expect(await kept(viewer)).toEqual([]);
  await show("text", "files");
});
