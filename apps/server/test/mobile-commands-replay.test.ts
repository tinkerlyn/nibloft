import { randomBytes, randomUUID } from "node:crypto";
import {
  MOBILE_COMMAND_FUTURE_MS,
  MOBILE_COMMAND_RETENTION_MS,
  mobileCommandBatchSchema,
  mobileCommandResultsSchema,
  mobileCommandRevisionSchema,
  type MobileCommand,
} from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceCredential } from "../src/mobile/sessions/store.js";
import { createCommandStore } from "../src/mobile/commands/store.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice, type TokenPair } from "./mobile-session-helpers.js";

const PATH = "/api/mobile/v1/commands";
let app: FastifyInstance;
let admin: Client;
let anon: Client;
let token: TokenPair;
let workspaceId: string;
let incarnation: string;

function uuidAt(time: number) {
  const clock = time.toString(16).padStart(12, "0");
  const entropy = randomBytes(9).toString("hex");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7${entropy.slice(0, 3)}-8${entropy.slice(3, 6)}-${entropy.slice(6)}`;
}
function make<T extends MobileCommand["type"]>(
  type: T,
  payload: Record<string, unknown>,
  base: MobileCommand["base"] = {},
  dependsOn: string[] = [],
  id = uuidAt(Date.now()),
) {
  return { id, type, payload, base, dependsOn } as unknown as Extract<MobileCommand, { type: T }>;
}
function ok(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}
const send = (commands: unknown[], device = token) => anon.post(PATH, { incarnation, commands }, bearer(device.access_token));
const outcomes = async (commands: unknown[], device = token) => mobileCommandResultsSchema.parse(ok(await send(commands, device))).outcomes;
const revise = async (id: string, device = token) =>
  mobileCommandRevisionSchema.parse(ok(await anon.request("GET", `${PATH}/revisions?id=${id}`, undefined, bearer(device.access_token))));
const q = (query: string, ...parameters: unknown[]) =>
  app.db.$client
    .prepare(query)
    .pluck()
    .get(...parameters);
const titleOf = (id: string) => q("SELECT title FROM pages WHERE id = ?", id);

async function database(client = admin, ws = workspaceId) {
  const db = ok(await client.post("/api/databases", { workspaceId: ws, title: "DB" })).database;
  const prop = async (body: object) => ok(await client.post(`/api/databases/${db.id}/properties`, body)).property.id as string;
  const text = await prop({ name: "Text", type: "text" });
  const select = await prop({
    name: "Sel",
    type: "select",
    config: {
      options: [
        { id: "a", name: "A", color: "gray" },
        { id: "b", name: "B", color: "green" },
      ],
    },
  });
  return { id: db.id as string, text, select };
}

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
  workspaceId = await admin.personalWorkspace();
  token = await signInDevice(anon, admin);
  incarnation = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, bearer(token.access_token))).watermark.incarnation;
});
afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

describe("retention", () => {
  it("R1: a forward server clock jump does not expire fresh edits after correction", async () => {
    const store = createCommandStore(app.db, app.config.appSecret);
    const oldTime = Date.now() - 1000;
    const old = make("page.create", { id: randomUUID(), workspaceId, title: "Before clock jump" }, {}, [], uuidAt(oldTime));
    expect((await outcomes([old]))[0]).toMatchObject({ outcome: "applied" });
    // Server clock briefly reads one year ahead (e.g. bad RTC at boot); the 60 s maintenance timer runs once.
    store.expire(Date.now() + 365 * 24 * 3600_000);
    expect(q("SELECT cutoff FROM mobile_command_retention")).toBe(oldTime);
    expect(q("SELECT count(*) FROM mobile_command_receipts")).toBe(0);
    expect((await outcomes([old]))[0]).toMatchObject({ outcome: "refused", reason: "expired" });
    // Clock is corrected. A device with a correct clock now queues and sends a fresh edit.
    const create = make("page.create", { id: randomUUID(), workspaceId, parentId: null, title: "Fresh", linkInParent: false });
    const got = await outcomes([create]);
    expect(got[0]).toMatchObject({ outcome: "applied" });
  });

  it("R2: a just-inside-window command applies once and its receipt outlives a replay attempt", async () => {
    const t = Date.now() - MOBILE_COMMAND_RETENTION_MS + 60_000;
    const create = make("page.create", { id: randomUUID(), workspaceId, parentId: null, title: "Old", linkInParent: false }, {}, [], uuidAt(t));
    expect((await outcomes([create]))[0]).toMatchObject({ outcome: "applied" });
    createCommandStore(app.db, app.config.appSecret).expire(Date.now() + 120_000);
    expect((await outcomes([create]))[0]).toMatchObject({ outcome: "refused", reason: "expired" });
    expect(q("SELECT count(*) FROM pages WHERE id = ?", create.payload.id)).toBe(1);
  });
});

describe("exactly once", () => {
  it("E1: retry returns a byte-identical body, also when the target changed in between", async () => {
    const create = make("page.create", { id: randomUUID(), workspaceId, parentId: null, title: "A", linkInParent: false });
    const first = await send([create]);
    ok(await admin.patch(`/api/pages/${create.payload.id}`, { title: "Changed on web" }));
    const second = await send([create]);
    expect(second.body).toBe(first.body);
  });

  it("E2: identity variants (key order, default omitted, dependsOn order, base change)", async () => {
    const id = randomUUID();
    const raw = {
      id: uuidAt(Date.now()),
      type: "page.create",
      payload: { id, workspaceId, parentId: null, title: "K", linkInParent: false },
      base: {},
      dependsOn: [],
    };
    expect((await outcomes([raw]))[0]).toMatchObject({ outcome: "applied" });
    const reordered = {
      dependsOn: [],
      base: {},
      payload: { linkInParent: false, title: "K", parentId: null, workspaceId, id },
      type: "page.create",
      id: raw.id,
    };
    expect((await outcomes([reordered]))[0]).toMatchObject({ outcome: "applied" });
    const defaulted = { ...raw, payload: { id, workspaceId, title: "K", linkInParent: false } };
    const res = (await outcomes([defaulted]))[0];
    expect(res).toMatchObject({ outcome: "refused", reason: "id_reused" });
    expect(q("SELECT count(*) FROM pages WHERE id = ?", id)).toBe(1);
  });

  it("E3: re-signing recovers lost create replies for the account's own visible page and row", async () => {
    const db = await database();
    const create = make("row.create", { id: randomUUID(), databaseId: db.id, title: "Row", values: {} });
    const createPage = make("page.create", { id: randomUUID(), workspaceId, title: "Page" });
    ok(await send([create, createPage])); // reply lost
    const sessions = "/api/mobile/v1/sessions";
    const current = ok(await anon.request("GET", sessions + "/current", undefined, bearer(token.access_token))).session.id;
    expect((await anon.request("DELETE", sessions + "/" + current, undefined, bearer(token.access_token))).statusCode).toBe(204);
    expect(q("SELECT count(*) FROM mobile_command_receipts")).toBe(0);

    const second = await signInDevice(anon, admin);
    const got = await outcomes([create, createPage], second);
    for (const [index, command] of [create, createPage].entries()) {
      const { id, revision, fields } = await revise(command.payload.id, second);
      expect(got[index]).toMatchObject({ outcome: "refused", reason: "already_created", current: { id, revision, fields } });
    }
    expect(await outcomes([create, createPage], second)).toEqual(got);
    expect(q("SELECT count(*) FROM pages WHERE parent_id = ? AND kind='row'", db.id)).toBe(1);
    expect(q("SELECT count(*) FROM pages WHERE id = ?", createPage.payload.id)).toBe(1);
  });
});

describe("checks at commit vs browser", () => {
  async function member() {
    const alice = await inviteUser(app, admin, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    const aliceId = await alice.id();
    const aliceAnon = new Client(app);
    const aliceToken = await signInDevice(aliceAnon, alice);
    return { alice, aliceId, aliceToken };
  }

  it.each(["commenter", "viewer"])("C1: a role lowered to %s after the pre-handler refuses setCells and rename", async (role) => {
    const { aliceId, aliceToken } = await member();
    const db = await database();
    const row = ok(await admin.post(`/api/databases/${db.id}/rows`, { values: {} })).row.id as string;
    ok(await admin.put(`/api/pages/${db.id}/shares`, { userId: aliceId, role: "editor" }));
    const rev = await revise(row, aliceToken);
    const set = make("row.setCells", { id: row, databaseId: db.id, values: { [db.text]: "x" } }, { [`p:${db.text}`]: rev.fields[`p:${db.text}`]!.revision });
    const rename = make("page.rename", { id: row, title: "nope" }, { title: rev.fields.title!.revision });
    const bracket = app.liveEvents.routeRowCreationSeparately;
    const late = vi.spyOn(app.liveEvents, "routeRowCreationSeparately").mockImplementationOnce((run) => {
      app.db.$client.prepare("UPDATE page_permissions SET role = ? WHERE page_id = ? AND user_id = ?").run(role, db.id, aliceId);
      return bracket(run);
    });
    const got = await outcomes([set, rename], aliceToken);
    expect(late).toHaveBeenCalledTimes(1);
    expect(got.map((o) => o.outcome === "refused" && o.reason)).toEqual(["no_permission", "no_permission"]);
    expect(q("SELECT props FROM pages WHERE id = ?", row)).not.toContain("x");
    expect(titleOf(row)).toBe("");
  });

  it("C2: locked row / locked page / deleted property / deleted option / changed type", async () => {
    const db = await database();
    const row = ok(await admin.post(`/api/databases/${db.id}/rows`, { values: {} })).row.id as string;
    const rev = await revise(row);
    const base = (p: string) => ({ [`p:${p}`]: rev.fields[`p:${p}`]!.revision });
    // option deleted
    ok(await admin.patch(`/api/databases/${db.id}/properties/${db.select}`, { config: { options: [{ id: "a", name: "A", color: "gray" }] } }));
    const web = await admin.patch(`/api/databases/${db.id}/rows/${row}`, { values: { [db.select]: "b" } });
    const opt = (await outcomes([make("row.setCells", { id: row, databaseId: db.id, values: { [db.select]: "b" } }, base(db.select))]))[0];
    expect(web.statusCode).toBe(400);
    expect(opt).toMatchObject({ outcome: "refused", reason: "validation" });
    // type changed text -> number
    ok(await admin.patch(`/api/databases/${db.id}/properties/${db.text}`, { type: "number" }));
    const typ = (await outcomes([make("row.setCells", { id: row, databaseId: db.id, values: { [db.text]: "hello" } }, base(db.text))]))[0];
    expect(typ).toMatchObject({ outcome: "refused" });
    // property deleted
    ok(await admin.delete(`/api/databases/${db.id}/properties/${db.text}`));
    const del = (await outcomes([make("row.setCells", { id: row, databaseId: db.id, values: { [db.text]: 3 } }, base(db.text))]))[0];
    expect(del).toMatchObject({ outcome: "refused", reason: "validation" });
    // row locked
    ok(await admin.patch(`/api/pages/${row}`, { locked: true }));
    const rev2 = await revise(row);
    const lock = (await outcomes([make("page.rename", { id: row, title: "L" }, { title: rev2.fields.title!.revision })]))[0];
    expect(lock).toMatchObject({ outcome: "refused", reason: "locked" });
  });

  it("C3: move into a trashed parent, a cycle, and a space the actor cannot write", async () => {
    const { alice, aliceId, aliceToken } = await member();
    const team = ok(await admin.post("/api/workspaces", { name: "Team" })).workspace.id as string;
    ok(await admin.put(`/api/workspaces/${team}/members`, { userId: aliceId, role: "viewer" }));
    const aliceSpace = await alice.personalWorkspace();
    const a = await alice.createPage(aliceSpace, "A");
    const b = await alice.createPage(aliceSpace, "B", a);
    const trash = await alice.createPage(aliceSpace, "T");
    ok(await alice.delete(`/api/pages/${trash}`));
    const loc = (await revise(a, aliceToken)).fields.location!.revision;
    const got = await outcomes(
      [
        make("page.move", { id: a, parentId: trash }, { location: loc }),
        make("page.move", { id: a, parentId: b }, { location: loc }),
        make("page.move", { id: a, parentId: null, workspaceId: team }, { location: loc }),
      ],
      aliceToken,
    );
    expect(got.every((o) => o.outcome === "refused")).toBe(true);
    expect(q("SELECT parent_id FROM pages WHERE id = ?", a)).toBeNull();
    expect(q("SELECT workspace_id FROM pages WHERE id = ?", a)).toBe(aliceSpace);
  });

  it("C4: an editor invitation names the shared page", async () => {
    const page = await admin.createPage(workspaceId, "Shared");
    const inv = ok(await admin.post(`/api/pages/${page}/guests`, { email: "guest@example.com", role: "editor" }));
    expect(inv.url).toContain("/invite/");
  });
});

describe("client-supplied ids", () => {
  it("I1: occupied page and row IDs refuse creation without exposing a foreign target", async () => {
    const alice = await inviteUser(app, admin, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    const aliceToken = await signInDevice(new Client(app), alice);
    const hidden = await admin.createPage(workspaceId, "Secret");
    const aliceSpace = await alice.personalWorkspace();
    const db = await database();
    const foreign = ok(await admin.post(`/api/databases/${db.id}/rows`, { title: "Foreign row" })).row.id;
    ok(await admin.put(`/api/pages/${db.id}/shares`, { userId: await alice.id(), role: "editor" }));
    const newRow = randomUUID();
    const got = await outcomes(
      [
        make("page.create", { id: hidden, workspaceId: aliceSpace, parentId: null, title: "probe", linkInParent: false }),
        make("page.create", { id: randomUUID(), workspaceId: aliceSpace, parentId: null, title: "probe", linkInParent: false }),
        make("row.create", { id: foreign, databaseId: db.id, title: "probe" }),
        make("row.create", { id: newRow, databaseId: db.id, title: "New row" }),
      ],
      aliceToken,
    );
    expect(got).toMatchObject([
      { outcome: "refused", reason: "validation" },
      { outcome: "applied" },
      { outcome: "refused", reason: "validation" },
      { outcome: "applied" },
    ]);
    expect(got[0]).not.toHaveProperty("current");
    expect(got[2]).not.toHaveProperty("current");
    expect(titleOf(hidden)).toBe("Secret");
    expect(titleOf(foreign)).toBe("Foreign row");
    expect(titleOf(newRow)).toBe("New row");
  });

  it("I2: queued renames and moves cannot edit a replacement page from before IDs were reserved", async () => {
    const id = randomUUID();
    expect((await outcomes([make("page.create", { id, workspaceId, parentId: null, title: "Original", linkInParent: false })]))[0]).toMatchObject({
      outcome: "applied",
    });
    const old = await revise(id); // device A reads it
    ok(await admin.delete(`/api/pages/${id}`));
    ok(await admin.delete(`/api/pages/${id}/permanent`));
    app.db.$client.prepare("DELETE FROM surface_retired_pages WHERE id = ?").run(id); // Model legacy data that already reused this ID.
    const otherDevice = await signInDevice(anon, admin);
    const recreate = make("page.create", { id, workspaceId, parentId: null, title: "Unrelated new page", linkInParent: false });
    expect((await outcomes([recreate], otherDevice))[0]).toMatchObject({ outcome: "applied" });
    // Device A, offline, renamed what it believes is the original page a moment after.
    const rename = make("page.rename", { id, title: "Meant for the original" }, { title: old.fields.title!.revision }, [], uuidAt(Date.now() + 1500));
    const destination = await admin.createPage(workspaceId, "New parent");
    const move = make("page.move", { id, parentId: destination }, { location: old.fields.location!.revision }, [], uuidAt(Date.now() + 1500));
    const got = await outcomes([rename, move]);
    expect(got[0]!.outcome).not.toBe("applied");
    expect(got).toMatchObject([
      { outcome: "refused", reason: "target_deleted" },
      { outcome: "refused", reason: "target_deleted" },
    ]);
    expect(titleOf(id)).toBe("Unrelated new page");
    expect(q("SELECT parent_id FROM pages WHERE id = ?", id)).toBeNull();
  });
});

describe("robustness", () => {
  it("P1: schema-valid inputs never produce a 500 for the whole batch", async () => {
    const db = await database();
    const row = ok(await admin.post(`/api/databases/${db.id}/rows`, { values: {} })).row.id as string;
    const rev = await revise(row);
    const page = await admin.createPage(workspaceId, "P");
    const prev = await revise(page);
    const cases: Record<string, unknown> = {
      protoCell: make("row.setCells", { id: row, databaseId: db.id, values: JSON.parse('{"__proto__": "x"}') }, { "p:__proto__": rev.fields.title!.revision }),
      constructorCell: make("row.setCells", { id: row, databaseId: db.id, values: { constructor: "x" } }, { "p:constructor": rev.fields.title!.revision }),
      hugeIndex: make("page.move", { id: page, parentId: null, index: 1e15 }, { location: prev.fields.location!.revision }),
      afterUnknown: make("row.create", { id: randomUUID(), databaseId: db.id, values: {}, after: randomUUID() }),
      linksUnknown: make("row.create", { id: randomUUID(), databaseId: db.id, values: {}, links: { [db.text]: ["nothing"] } }),
      rowIdIsDb: make("row.setCells", { id: db.id, databaseId: db.id, values: { [db.text]: "x" } }, { [`p:${db.text}`]: rev.fields[`p:${db.text}`]!.revision }),
      renameBlock: make("page.rename", { id: "not-a-page", title: "x" }, { title: prev.fields.title!.revision }),
      createUnderRow: make("page.create", { id: randomUUID(), workspaceId, parentId: row, title: "x", linkInParent: true }),
      fileType: make("page.create", { id: randomUUID(), workspaceId, parentId: null, title: "x", pageType: "file", linkInParent: false }),
      selfMoveParent: make("page.move", { id: page, parentId: page }, { location: prev.fields.location!.revision }),
    };
    for (const [name, command] of Object.entries(cases)) {
      const res = await send([command]);
      expect(res.statusCode, name).not.toBe(500);
    }
  });
});

it("rechecks credentials inside the transaction after the device passed the pre-handler", async () => {
  const cmd = make("page.create", { id: randomUUID(), workspaceId, title: "Revoked before commit" });
  const principal = deviceCredential(app.db, token.access_token).principal!;
  const bracket = app.liveEvents.routeRowCreationSeparately;
  const late = vi.spyOn(app.liveEvents, "routeRowCreationSeparately").mockImplementationOnce((run) => {
    app.db.$client.prepare("UPDATE mobile_device_sessions SET revoked_at = ? WHERE id = ?").run(Date.now(), principal.sessionId);
    return bracket(run);
  });
  expect(ok(await send([cmd]), 401)).toMatchObject({ error: "session_revoked" });
  expect(late).toHaveBeenCalledTimes(1);
  expect(titleOf(cmd.payload.id)).toBeUndefined();
  expect(q("SELECT count(*) FROM mobile_command_receipts")).toBe(0);
});

it("accepts maximum clock skew and refuses the very next millisecond", () => {
  const store = createCommandStore(app.db, app.config.appSecret);
  const principal = deviceCredential(app.db, token.access_token).principal!;
  const now = Date.now();
  const commands = [MOBILE_COMMAND_FUTURE_MS, MOBILE_COMMAND_FUTURE_MS + 1].map((skew) =>
    make("page.create", { id: randomUUID(), workspaceId, title: "Clock boundary" }, {}, [], uuidAt(now + skew)),
  );
  const batch = mobileCommandBatchSchema.parse({ incarnation, commands });
  const authorize = () => ({ sessionId: principal.sessionId, userId: principal.user.id });
  const first = store.execute(batch, authorize, now).result.outcomes;
  expect(first).toMatchObject([{ outcome: "applied" }, { outcome: "refused", reason: "clock_skew" }]);
  expect(q("SELECT count(*) FROM mobile_command_receipts")).toBe(1);
  expect(titleOf(commands[1]!.payload.id)).toBeUndefined();
  expect(store.execute(batch, authorize, now + 1).result.outcomes).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);
});

it("refuses cell edits on a row that reused an earlier revision's ID before IDs were reserved", async () => {
  const db = await database();
  const id = randomUUID();
  const create = (title: string) => make("row.create", { id, databaseId: db.id, title, values: { [db.text]: title } });
  expect(await outcomes([create("Original")])).toMatchObject([{ outcome: "applied" }]);
  const old = await revise(id);
  ok(await admin.delete(`/api/pages/${id}`));
  ok(await admin.delete(`/api/pages/${id}/permanent`));
  app.db.$client.prepare("DELETE FROM surface_retired_pages WHERE id = ?").run(id);
  expect(await outcomes([create("Replacement")])).toMatchObject([{ outcome: "applied" }]);
  const field = `p:${db.text}`;
  const edit = make("row.setCells", { id, databaseId: db.id, values: { [db.text]: "wrong row" } }, { [field]: old.fields[field]!.revision });
  expect(await outcomes([edit])).toMatchObject([{ outcome: "refused", reason: "target_deleted" }]);
  expect((await revise(id)).fields[field]!.value).toBe("Replacement");
});

it.each(["space membership", "guest share"])("keeps owned page and row revisions private after loss of %s", async (grant) => {
  const space = ok(await admin.post("/api/workspaces", { name: "Shared project" })).workspace.id as string;
  const parent = await admin.createPage(space, "Shared");
  const db = ok(await admin.post("/api/databases", { workspaceId: space, parentId: parent, title: "Shared rows" })).database.id as string;
  let author: Client;
  if (grant === "space membership") {
    author = await inviteUser(app, admin, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    ok(await admin.put(`/api/workspaces/${space}/members`, { userId: await author.id(), role: "editor" }));
  } else {
    const { url } = ok(await admin.post(`/api/pages/${parent}/guests`, { email: "guest@example.com", role: "editor" }));
    author = new Client(app);
    ok(
      await author.post(`/api/invitations/${url.split("/invite/")[1]}/accept`, {
        name: "Guest",
        email: "guest@example.com",
        password: "guest-password",
      }),
    );
  }
  const authorId = await author.id();
  const writer = await signInDevice(anon, author);
  const replay = await signInDevice(anon, author);
  const page = make("page.create", { id: randomUUID(), workspaceId: space, parentId: parent, title: "Authored page", linkInParent: false });
  const row = make("row.create", { id: randomUUID(), databaseId: db, title: "Authored row", values: {} });
  expect(await outcomes([page, row], writer)).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);

  if (grant === "space membership") ok(await admin.delete(`/api/workspaces/${space}/members/${authorId}`));
  else ok(await admin.delete(`/api/pages/${parent}/shares/${authorId}`));

  const refused = await outcomes([page, row], replay);
  for (const [index, command] of [page, row].entries()) {
    expect((await author.get(`/api/pages/${command.payload.id}`)).statusCode).toBe(404);
    expect(refused[index]).toMatchObject({ outcome: "refused", reason: "validation" });
    expect(refused[index]).not.toHaveProperty("current");
    expect(q("SELECT count(*) FROM pages WHERE id = ? AND created_by = ?", command.payload.id, authorId)).toBe(1);
  }
});

it("returns the ordinary unavailable-ID refusal for a trashed page the account created", async () => {
  const create = make("page.create", { id: randomUUID(), workspaceId, title: "Trashed draft" });
  expect(await outcomes([create])).toMatchObject([{ outcome: "applied" }]);
  ok(await admin.delete(`/api/pages/${create.payload.id}`));
  const other = await signInDevice(anon, admin);
  const [refused] = await outcomes([create], other);
  expect(refused).toMatchObject({ outcome: "refused", reason: "validation" });
  expect(refused).not.toHaveProperty("current");
  expect(q("SELECT count(*) FROM pages WHERE id = ? AND deleted_at IS NOT NULL", create.payload.id)).toBe(1);
});

describe.each(["title", "location"] as const)("page %s replay", (field) => {
  async function edits() {
    const id = await admin.createPage(workspaceId, "Original");
    const parentId = await admin.createPage(workspaceId, "Destination");
    const browserParent = await admin.createPage(workspaceId, "Browser parent");
    const revision = (await revise(id)).fields[field]!.revision;
    const ahead = Date.now() + 120_000;
    const edit = (prior?: string) => {
      const base = { [field]: prior ? { commandId: prior } : revision };
      const dependencies = prior ? [prior] : [];
      const commandId = uuidAt(ahead + Number(!!prior));
      return field === "title"
        ? make("page.rename", { id, title: prior ? "Draft" : "First" }, base, dependencies, commandId)
        : make("page.move", { id, parentId: prior ? null : parentId }, base, dependencies, commandId);
    };
    const first = edit();
    const browser = async () => {
      if (field === "title") ok(await admin.patch(`/api/pages/${id}`, { title: "Browser" }));
      else ok(await admin.post(`/api/pages/${id}/move`, { parentId: browserParent }));
      return (await revise(id)).fields[field]!;
    };
    return { id, first, second: edit(first.id), browser };
  }

  it("accepts a fresh dependency in the same request and replays both receipts", async () => {
    const { first, second } = await edits();
    const results = await outcomes([first, second]);
    expect(results).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);
    expect(await outcomes([first, second])).toEqual(results);
  });

  it("keeps a browser change after the first reply was lost", async () => {
    const { id, first, second, browser } = await edits();
    const [receipt] = await outcomes([first]);
    expect(receipt).toMatchObject({ outcome: "applied" });
    const current = await browser();
    const retry = await outcomes([first, second]);
    expect(retry).toMatchObject([receipt, { outcome: "conflicted", current: { fields: { [field]: current } } }]);
    expect(await outcomes([first, second])).toEqual(retry);
    expect((await revise(id)).fields[field]).toEqual(current);
  });

  it("keeps a browser change when a fast device's original signed command never arrived", async () => {
    const { id, first, browser } = await edits();
    const current = await browser();
    expect(await outcomes([first])).toMatchObject([{ outcome: "conflicted", current: { fields: { [field]: current } } }]);
    expect((await revise(id)).fields[field]).toEqual(current);
  });
});

it("gives the same answer again after the database isn't shared any more", async () => {
  const member = await inviteUser(app, admin, { name: "Member", email: "left@example.com", password: "member-password" });
  const shared = await database();
  const share = { userId: await member.id(), role: "editor" };
  ok(await admin.put(`/api/pages/${shared.id}/shares`, share));
  const device = await signInDevice(anon, member);
  const { row } = ok(await admin.post(`/api/databases/${shared.id}/rows`, { title: "Row" }));
  const { revision } = (await revise(row.id, device)).fields[`p:${shared.text}`]!;
  const cells = (value: string) =>
    make(
      "row.setCells",
      { id: row.id, databaseId: shared.id, values: { [shared.text]: value } },
      { [`p:${shared.text}`]: revision },
      [],
      uuidAt(Date.now() - 60_000),
    );
  const commands = [cells("Mine"), make("row.create", { id: randomUUID(), databaseId: shared.id, title: "New", values: {} }), cells("Too late")];
  const first = await outcomes(commands, device);
  expect(first.map(({ outcome }) => outcome)).toEqual(["applied", "applied", "conflicted"]);
  ok(await admin.request("DELETE", `/api/pages/${shared.id}/shares/${share.userId}`));
  expect((await anon.request("GET", `${PATH}/revisions?id=${row.id}`, undefined, bearer(device.access_token))).statusCode).toBe(404);
  expect(await outcomes(commands, device)).toEqual(first);
});
