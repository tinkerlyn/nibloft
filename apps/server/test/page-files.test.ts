import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ServerResponse } from "node:http";
import type { PageFiles } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setProsemirrorJSON } from "../src/collab.js";
import { attachments, filePageBodies, pages } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer } from "./mobile-session-helpers.js";

/** The section "Files" of an item's page. */

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

const PDF = await fs.readFile(new URL("fixtures/rent.pdf", import.meta.url));

let app: FastifyInstance;
let boris: Client;
/** Has nothing of the space at all. */
let eve: Client;
/** They have one item only, and are guests: nothing of its database, nothing of the space. */
let editor: Client;
let viewer: Client;
let commenter: Client;
let space: string;
let database: string;
let file: string;
let item: string;
let other: string;

const ok = <T = any>(res: LightMyRequestResponse): T => {
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const at = (page: string, id = "") => `/api/pages/${page}/attachments${id && `/${id}`}`;
const send = (page: string, name: string, { by = boris, data = Buffer.from(name), type = "text/plain" } = {}) => {
  const head = `--x\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`;
  return by.post(at(page), Buffer.concat([Buffer.from(head), data, Buffer.from("\r\n--x--\r\n")]), { "content-type": "multipart/form-data; boundary=x" });
};
const add = async (page: string, name: string, more?: Parameters<typeof send>[2]) => ok(await send(page, name, more)).attachment.id as string;
const list = async (page: string, by = boris) => ok<PageFiles>(await by.get(at(page)));
const names = async (page: string, by = boris) => (await list(page, by)).files.map(({ filename }) => filename);
const row = async (title: string) => ok(await boris.post(`/api/databases/${database}/rows`, { title })).row.id as string;
const share = async (page: string, who: Client, role: string) => ok(await boris.put(`/api/pages/${page}/shares`, { userId: await who.id(), role }));
const image = (id: string) => ({ type: "doc", content: [{ type: "image", attrs: { src: `/api/attachments/${id}` } }] });
const write = async (page: string, content: object) => ok(await boris.put(`/api/pages/${page}/content`, { content }));
const stored = (id: string) => app.db.select().from(attachments).where(eq(attachments.id, id)).get();

beforeAll(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  space = await boris.personalWorkspace();
  const person = async (name: string, guest = true) => {
    const made = await inviteUser(app, boris, { name, email: `${name.toLowerCase()}@example.test`, password: `${name}-passphrase`, locale: "en" });
    if (guest) app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(await made.id());
    return made;
  };
  [eve, editor, viewer, commenter] = [await person("Eve", false), await person("Edda"), await person("Vera"), await person("Cora")];
  database = ok(await boris.post("/api/databases", { workspaceId: space, title: "Items" })).database.id;
  file = ok(await boris.post(`/api/databases/${database}/properties`, { name: "Contract", type: "file" })).property.id;
});
beforeEach(async () => {
  item = await row("Item");
  other = await row("Other item");
  await share(item, editor, "editor");
  await share(item, viewer, "viewer");
  await share(item, commenter, "commenter");
});
afterAll(() => app.close());

describe("the list", () => {
  it("has the files attached to the page, newest first, with who added them, and those of no other page", async () => {
    const first = await add(item, "plan.txt");
    app.db
      .update(attachments)
      .set({ createdAt: new Date("2026-03-01T10:00:00Z") })
      .where(eq(attachments.id, first))
      .run();
    const second = await add(item, "dot.png", { by: editor, data: PNG, type: "image/png" });
    await add(other, "elsewhere.txt");
    const { files, canEdit } = await list(item);
    expect(canEdit).toBe(true);
    expect(files).toEqual([
      expect.objectContaining({
        id: second,
        filename: "dot.png",
        mimeType: "image/png",
        createdBy: expect.objectContaining({ id: await editor.id(), name: "Edda" }),
      }),
      {
        id: first,
        filename: "plan.txt",
        mimeType: "text/plain",
        size: 8,
        url: `/api/attachments/${first}`,
        createdAt: "2026-03-01T10:00:00.000Z",
        createdBy: { id: await boris.id(), name: "Boris", avatarUrl: null },
        inText: false,
      },
    ]);
    // Whoever added it is no longer there.
    app.db.update(attachments).set({ createdBy: null }).where(eq(attachments.id, first)).run();
    expect((await list(item)).files[1]!.createdBy).toBeNull();
    expect(await names(await boris.createPage(space, "Plain page"))).toEqual([]);
  });

  it("leaves out what another part of the page holds: its cover, its icon, a file column, now or before", async () => {
    const [cover, cell] = [await add(item, "cover.png", { data: PNG, type: "image/png" }), await add(item, "contract.txt")];
    await add(item, "plan.txt");
    expect(await names(item)).toHaveLength(3);
    ok(await boris.patch(`/api/pages/${item}`, { cover: `/api/attachments/${cover}` }));
    const set = async (value: unknown) => ok(await boris.patch(`/api/databases/${database}/rows/${item}`, { values: { [file]: value } }));
    await set([{ id: cell, name: "contract.txt" }]);
    expect(await names(item)).toEqual(["plan.txt"]);
    for (const id of [cover, cell]) {
      expect((await boris.patch(at(item, id), { filename: "mine.txt" })).statusCode).toBe(404);
      expect((await boris.delete(`${at(item, id)}?used=1`)).statusCode).toBe(404);
      expect(stored(id)).toBeTruthy();
    }
    // Taken out of the column: that can be undone, and not everybody was ever sent the column.
    await set([]);
    expect(await names(item)).toEqual(["plan.txt"]);
  });

  it("leaves out a file in a column of the row that the change record doesn't name", async () => {
    const id = await add(item, "contract.txt");
    ok(await boris.patch(`/api/databases/${database}/rows/${item}`, { values: { [file]: [{ id, name: "contract.txt" }] } }));
    app.db.$client.prepare("DELETE FROM row_changes WHERE row_id = ?").run(item);
    expect(await names(item)).toEqual([]);
    expect((await boris.delete(`${at(item, id)}?used=1`)).statusCode).toBe(404);
  });

  it("leaves out the page's icon", async () => {
    const id = await add(item, "icon.png");
    app.db
      .update(pages)
      .set({ icon: `/api/attachments/${id}` })
      .where(eq(pages.id, item))
      .run();
    expect(await names(item)).toEqual([]);
  });

  it("leaves out a cover that a device is still choosing", async () => {
    const id = await add(item, "draft.png");
    const db = app.db.$client;
    // Without the session of a device.
    db.pragma("foreign_keys = OFF");
    db.prepare(
      "INSERT INTO mobile_cover_drafts (attachment_id, session_id, expires_at, operation_id, operation_hash, operation_result) VALUES (?, 'none', ?, ?, ?, '{}')",
    ).run(id, Date.now() + 1_000_000, randomUUID(), "h".repeat(64));
    db.pragma("foreign_keys = ON");
    expect(await names(item)).toEqual([]);
    expect((await boris.delete(`${at(item, id)}?used=1`)).statusCode).toBe(404);
  });

  it("leaves out the PDF of a File page", async () => {
    ok(await boris.put("/api/admin/settings", { pageTypes: { file: true } }));
    const field = `--x\r\nContent-Disposition: form-data; name="workspaceId"\r\n\r\n${space}\r\n`;
    const part = '--x\r\nContent-Disposition: form-data; name="file"; filename="receipt.pdf"\r\nContent-Type: application/pdf\r\n\r\n';
    const body = Buffer.concat([Buffer.from(field + part), PDF, Buffer.from("\r\n--x--\r\n")]);
    const made = await boris.post("/api/file-pages", body, { "content-type": "multipart/form-data; boundary=x", "idempotency-key": randomUUID() });
    const page = made.json().page.id as string;
    const pdf = app.db.select().from(filePageBodies).where(eq(filePageBodies.pageId, page)).get()!.attachmentId;
    await add(page, "note.txt");
    expect(await names(page)).toEqual(["note.txt"]);
    expect((await boris.delete(`${at(page, pdf)}?used=1`)).statusCode).toBe(404);
  });
});

describe("a file of the text", () => {
  it("is marked, and deleted only when that was confirmed", async () => {
    const [shown, loose] = [await add(item, "shown.png", { data: PNG, type: "image/png" }), await add(item, "loose.txt")];
    await write(item, image(shown));
    const marks = async () => Object.fromEntries((await list(item)).files.map(({ filename, inText }) => [filename, inText]));
    expect(await marks()).toEqual({ "shown.png": true, "loose.txt": false });
    const refused = await boris.delete(at(item, shown));
    expect([refused.statusCode, refused.json().error]).toEqual([409, "file_in_text"]);
    expect(stored(shown)).toBeTruthy();
    ok(await boris.delete(at(item, loose)));
    ok(await boris.delete(`${at(item, shown)}?used=1`));
    expect(await names(item)).toEqual([]);
  });

  it("is known while the text is being typed, before it is stored", async () => {
    const id = await add(item, "typed.png", { data: PNG, type: "image/png" });
    const typing = await app.collab.openDirectConnection(item);
    try {
      await typing.transact((doc) => setProsemirrorJSON(doc, image(id)));
      expect((await list(item)).files[0]!.inText).toBe(true);
      expect((await boris.delete(at(item, id))).json().error).toBe("file_in_text");
    } finally {
      await typing.disconnect();
    }
  });

  it("asks too when the text was copied to another page, but tells nobody of a page they can't open", async () => {
    const [id, second] = [await add(item, "copied.txt"), await add(item, "copied too.txt")];
    await write(other, { type: "doc", content: [...image(id).content, ...image(second).content] });
    expect((await list(item)).files.map(({ inText }) => inText)).toEqual([false, false]);
    expect((await boris.delete(at(item, id))).json().error).toBe("file_in_other_text");
    ok(await editor.delete(at(item, id)));
    ok(await boris.delete(`${at(item, second)}?used=1`));
  });
});

describe("changing the list", () => {
  it("renames a file, for its download too", async () => {
    const id = await add(item, "draft.txt");
    ok(await boris.patch(at(item, id), { filename: "  final/v2.txt " }));
    expect(await names(item)).toEqual(["final_v2.txt"]);
    expect((await boris.get(`/api/attachments/${id}?download`)).headers["content-disposition"]).toContain("final_v2.txt");
    for (const filename of ["", "   ", "x".repeat(256), 7]) expect((await boris.patch(at(item, id), { filename })).statusCode).toBe(400);
    expect(await names(item)).toEqual(["final_v2.txt"]);
  });

  it("deletes the file with its bytes", async () => {
    const id = await add(item, "gone.txt");
    const bytes = path.join(app.config.dataDir, "uploads", id);
    await fs.access(bytes);
    ok(await boris.delete(at(item, id)));
    expect((await boris.get(`/api/attachments/${id}`)).statusCode).toBe(404);
    await expect(fs.access(bytes)).rejects.toThrow();
    expect((await boris.delete(at(item, id))).statusCode).toBe(404);
  });

  it("isn't possible on a locked page, whose list stays readable", async () => {
    const id = await add(item, "kept.txt");
    ok(await boris.patch(`/api/pages/${item}`, { locked: true }));
    expect(await list(item)).toMatchObject({ canEdit: false, files: [{ filename: "kept.txt" }] });
    for (const res of [await send(item, "new.txt"), await boris.patch(at(item, id), { filename: "x" }), await boris.delete(`${at(item, id)}?used=1`)])
      expect(res.statusCode).toBe(423);
    expect(await names(item)).toEqual(["kept.txt"]);
  });

  it("says nothing of the lock for a file that isn't the page's", async () => {
    const elsewhere = await add(other, "next.txt");
    ok(await boris.patch(`/api/pages/${item}`, { locked: true }));
    for (const id of [elsewhere, randomUUID()]) expect((await editor.delete(at(item, id))).statusCode).toBe(404);
  });

  it("isn't possible through another page", async () => {
    const id = await add(item, "here.txt");
    expect((await boris.patch(at(other, id), { filename: "x" })).statusCode).toBe(404);
    expect((await boris.delete(`${at(other, id)}?used=1`)).statusCode).toBe(404);
    expect(await names(item)).toEqual(["here.txt"]);
  });
});

describe("access", () => {
  const tryAll = async (who: Client, page: string, id: string) => [
    await who.get(at(page)),
    await who.patch(at(page, id), { filename: "taken.txt" }),
    await who.delete(at(page, id)),
    await who.delete(`${at(page, id)}?used=1`),
    await send(page, "new.txt", { by: who }),
  ];
  const answers = (all: LightMyRequestResponse[]) => all.map(({ statusCode, body }) => [statusCode, body]);

  it("answers somebody without the page as if it didn't exist", async () => {
    const id = await add(item, "secret name.txt");
    const real = answers(await tryAll(eve, item, id));
    expect(real.map(([status]) => status)).toEqual([404, 404, 404, 404, 404]);
    expect(real).toEqual(answers(await tryAll(eve, randomUUID(), id)));
    expect(JSON.stringify(real)).not.toContain("secret");
    // The guests have the item, not the one next to it.
    const next = await add(other, "next.txt");
    for (const guest of [editor, viewer]) expect((await tryAll(guest, other, next)).map(({ statusCode }) => statusCode)).toEqual([404, 404, 404, 404, 404]);
    expect(await names(item)).toEqual(["secret name.txt"]);
    expect((await new Client(app).get(at(item))).statusCode).toBe(401);
  });

  it.each(["viewer", "commenter"])("lets a %s read the list and change nothing", async (role) => {
    const id = await add(item, "plan.txt");
    const [read, ...writes] = await tryAll(role === "viewer" ? viewer : commenter, item, id);
    expect(ok(read!)).toMatchObject({ canEdit: false, files: [{ id, filename: "plan.txt" }] });
    expect(writes.map(({ statusCode }) => statusCode)).toEqual([404, 404, 404, 404]);
    expect(await names(item)).toEqual(["plan.txt"]);
  });

  it("gives a guest with this one item the whole section, though the database isn't there for them", async () => {
    expect((await editor.get(`/api/databases/${database}`)).statusCode).toBe(404);
    const id = await add(item, "from guest.txt", { by: editor });
    expect(await list(item, editor)).toMatchObject({ canEdit: true, files: [{ id, createdBy: { name: "Edda" } }] });
    ok(await editor.patch(at(item, id), { filename: "renamed.txt" }));
    expect(await names(item, viewer)).toEqual(["renamed.txt"]);
    ok(await editor.delete(at(item, id)));
    expect(await names(item, editor)).toEqual([]);
  });

  it("lets a personal token read the list, never delete or rename", async () => {
    const id = await add(item, "plan.txt");
    const { token } = ok(await boris.post("/api/tokens", { name: "Helper", workspaceIds: [space], readOnly: false, expiresInDays: null }));
    const call = (method: string, url: string, body?: object) => new Client(app).request(method, url, body, bearer(token));
    expect(ok(await call("GET", at(item))).files).toHaveLength(1);
    expect((await call("DELETE", at(item, id))).statusCode).toBe(403);
    expect((await call("PATCH", at(item, id), { filename: "x" })).statusCode).toBe(403);
  });

  it("tells a visitor of a public page nothing: no list, no name of a file, no section", async () => {
    await add(item, "internal price list.txt");
    const section = (kind: string) => ({ id: kind, kind, title: kind === "files" ? "Papers of the deal" : "", folded: false });
    const tab = (id: string, ...kinds: string[]) => ({ id, name: id === "files-tab" ? "Paperwork" : "", main: kinds.map(section), side: [] });
    const document = { format: 1, layouts: [{ id: "l", name: "L", tabs: [tab("t", "text"), tab("files-tab", "files")] }], properties: {} };
    ok(await boris.put(`/api/databases/${database}/presentation`, { baseVersion: 0, document }));
    const { link } = ok(await boris.put(`/api/pages/${item}/public-link`, {}));
    const visitor = new Client(app);
    const shown = await visitor.get(`/api/public/${link.token}/pages/${item}`);
    expect(ok(shown).page.title).toBe("Item");
    expect(shown.body).not.toMatch(/price list|Papers|Paperwork|files/);
    expect((await visitor.get(at(item))).statusCode).toBe(401);
    expect((await visitor.get(`/api/public/${link.token}/pages/${item}/attachments`)).statusCode).toBe(404);
  });
});

/** An open tab: what it was told of files since it was asked last. */
const tab = async (who: Client) => {
  const got: { type: string }[] = [];
  app.liveEvents.connect(await who.id(), {
    write: (chunk: string) => void got.push(JSON.parse(chunk.replace(/^data: /, ""))),
    end() {},
  } as unknown as ServerResponse);
  return () => {
    app.liveEvents.flush();
    return got.splice(0).filter(({ type }) => type === "files");
  };
};

it("tells the open tabs of its readers, and nobody else, that the files changed", async () => {
  const tab = async (who: Client) => {
    const got: { type: string }[] = [];
    app.liveEvents.connect(await who.id(), {
      write: (chunk: string) => void got.push(JSON.parse(chunk.replace(/^data: /, ""))),
      end() {},
    } as unknown as ServerResponse);
    return () => {
      app.liveEvents.flush();
      return got.splice(0).filter(({ type }) => type === "files");
    };
  };
  app.liveEvents.flush();
  const [reader, stranger] = [await tab(viewer), await tab(eve)];
  const told = [{ type: "files", pageId: item }];
  const id = await add(item, "plan.txt");
  expect(reader()).toEqual(told);
  ok(await boris.patch(at(item, id), { filename: "plan 2.txt" }));
  expect(reader()).toEqual(told);
  ok(await boris.delete(at(item, id)));
  expect(reader()).toEqual(told);
  await add(other, "elsewhere.txt");
  expect(reader()).toEqual([]);
  expect(stranger()).toEqual([]);
  // An item that is made with files, as by an import, isn't open anywhere yet.
  const owner = await tab(boris);
  owner();
  const made = await row("Made with a file");
  app.db.insert(attachments).values({ id: randomUUID(), pageId: made, filename: "a.txt", mimeType: "text/plain", size: 1 }).run();
  expect(owner()).toEqual([]);
  await add(made, "later.txt");
  expect(owner()).toEqual([{ type: "files", pageId: made }]);
});

it("tells of no page when the files of more than a hundred change at once", async () => {
  const told = await tab(boris);
  const made: string[] = [];
  for (let i = 0; i < 101; i++) made.push(await row(`Row ${i}`));
  told();
  const attach = (some: string[]) =>
    app.db
      .insert(attachments)
      .values(some.map((pageId) => ({ id: randomUUID(), pageId, filename: "a.txt", mimeType: "text/plain", size: 1 })))
      .run();
  attach(made.slice(0, 100));
  expect(told()).toHaveLength(100);
  attach(made);
  expect(told()).toEqual([]);
});
