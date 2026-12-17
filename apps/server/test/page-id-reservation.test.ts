import { randomUUID } from "node:crypto";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { timeOrderedId } from "../src/audit.js";
import { readContent } from "../src/collab.js";
import { changesSince } from "../src/sync.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const page = (id: string) => "/api/pages/" + id;
const rows = (id: string) => `/api/databases/${id}/rows`;
const commands = "/api/mobile/v1/commands";
const member = { name: "Alice", email: "alice@example.test", password: "alice-password" };
let app: FastifyInstance;
let owner: Client;
let anon: Client;
let space: string;
let incarnation: string;

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  anon = new Client(app);
  space = await owner.personalWorkspace();
  incarnation = app.db.$client.prepare("SELECT incarnation FROM sync_instance").pluck().get() as string;
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

const database = async (browser: Client, workspaceId: string, parentId: string | null = null) =>
  ok(await browser.post("/api/databases", { workspaceId, parentId, title: "Test database" })).database.id as string;
const row = async (browser: Client, databaseId: string) => ok(await browser.post(rows(databaseId), { title: "Test row" })).row.id as string;
const session = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
const make = (type: string, payload: object, base = {}) => ({ id: timeOrderedId(), type, payload, base, dependsOn: [] });
const submit = (batch: ReturnType<typeof make>[], headers: Record<string, string>) => anon.post(commands, { incarnation, commands: batch }, headers);
const retire = async (id: string, browser = owner) => {
  ok(await browser.delete(page(id)));
  ok(await browser.delete(page(id) + "/permanent"));
};

function expectSameResponse(actual: LightMyRequestResponse, expected: LightMyRequestResponse) {
  // Node's HTTP response clock can cross a second between otherwise identical requests.
  const { date: _actualDate, ...actualHeaders } = actual.headers;
  const { date: _expectedDate, ...expectedHeaders } = expected.headers;
  expect(actual.statusCode).toBe(expected.statusCode);
  expect(actual.rawPayload).toEqual(expected.rawPayload);
  expect(actualHeaders).toEqual(expectedHeaders);
}

function expectReserved(ids: string[]) {
  const raw = app.db.$client;
  for (const id of ids) {
    expect(raw.prepare("SELECT id FROM pages WHERE id = ?").get(id)).toBeUndefined();
    expect(raw.prepare("SELECT id FROM surface_retired_pages WHERE id = ?").pluck().get(id)).toBe(id);
    const insert = raw.prepare("INSERT INTO pages (id, workspace_id, kind) VALUES (?, ?, ?)");
    for (const kind of ["page", "row", "database", "block"]) {
      expect(() => insert.run(id, space, kind)).toThrow("page_id_unavailable");
    }
  }
}

it.each(["browser", "device"])("keeps a surviving link dead after %s deletion and gives a second account only the usual collision response", async (by) => {
  const auth = await session(owner);
  const id = randomUUID();
  const original = make("page.create", { id, workspaceId: space, title: "Original secret" });
  const applied = ok(await submit([original], auth)).outcomes[0];
  expect(applied).toMatchObject({ outcome: "applied", target: { id } });
  const source = await owner.createPage(space, "Page with a link");
  const link = { type: "pageLink", attrs: { pageId: id, title: "Original secret" } };
  ok(await owner.put(page(source) + "/content", { content: { type: "doc", content: [{ type: "paragraph", content: [link] }] } }));
  ok(await owner.get(page(id)));
  ok(await owner.delete(page(id)));
  if (by === "device") {
    const revision = ok(await anon.request("GET", `${commands}/revisions?id=${id}&field=lifecycle`, undefined, auth)).fields.lifecycle.revision;
    const deletion = make("page.deletePermanently", { id }, { lifecycle: revision });
    expect(ok(await submit([deletion], auth)).outcomes[0]).toMatchObject({ outcome: "applied", target: { id, fields: {} } });
  } else {
    ok(await owner.delete(page(id) + "/permanent"));
  }

  const alice = await inviteUser(app, owner, member);
  const aliceAuth = await session(alice);
  const aliceSpace = await alice.personalWorkspace();
  const sourcePage = await alice.createPage(aliceSpace, "Copy source");
  const db = await database(alice, aliceSpace);
  const sourceRow = await row(alice, db);
  const hidden = await owner.createPage(space, "Another secret");
  expect((await alice.get(page(hidden))).statusCode).toBe(404);
  const attempts = (target: string) => [
    make("page.create", { id: target, workspaceId: aliceSpace, title: "Replacement" }),
    make("page.duplicate", { id: sourcePage, copyId: target }),
    make("row.create", { id: target, databaseId: db, title: "Replacement" }),
    make("row.duplicate", { id: sourceRow, databaseId: db, copyId: target }),
    make("inbox.capture", { id: target, title: "Replacement" }),
  ];
  const reserved = attempts(id);
  const refused = await submit(reserved, aliceAuth);
  const outcomes = ok(refused).outcomes;
  for (const [i, command] of reserved.entries()) {
    expect(outcomes[i]).toEqual({
      id: command.id,
      outcome: "refused",
      reason: "validation",
      message: outcomes[0].message,
    });
  }
  // Use the exact same command IDs for the control. Only the attempted target changes.
  for (const command of reserved) {
    app.db.$client.prepare("DELETE FROM mobile_command_receipts WHERE command_id = ?").run(command.id);
    app.db.$client.prepare("DELETE FROM mobile_capture_receipts WHERE command_id = ?").run(command.id);
  }
  const occupied = attempts(hidden).map((command, i) => ({ ...command, id: reserved[i]!.id }));
  if (by === "device") {
    // Exercise the same response comparison on opposite sides of a real HTTP Date boundary.
    await vi.waitFor(() => expect(new Date().toUTCString()).not.toBe(refused.headers.date), { timeout: 2000, interval: 25 });
  }
  const taken = await submit(occupied, aliceAuth);
  if (by === "device") expect(taken.headers.date).not.toBe(refused.headers.date);
  expectSameResponse(refused, taken);
  expect(ok(await owner.get(page(hidden))).page.title).toBe("Another secret");
  expect((await owner.get(page(id))).statusCode).toBe(404);
  expect(readContent(app.collab, app.db, source)).toMatchObject({ content: [{ content: [link] }] });
  expect(ok(await submit([original], auth)).outcomes).toEqual([{ ...applied, target: { ...applied.target, fields: {} } }]);
  expect(ok(await submit([{ ...original, payload: { ...original.payload, title: "Different" } }], auth)).outcomes[0]).toMatchObject({
    outcome: "refused",
    reason: "id_reused",
  });
  expectReserved([id]);
});

it("replays page and row copies, row creation and quick capture after deletion without returning their fields", async () => {
  const auth = await session(owner);
  const source = await owner.createPage(space, "Page source");
  ok(await owner.put("/api/capture/target", { target: { pageId: source } }));
  const db = await database(owner, space);
  const sourceRow = await row(owner, db);
  const ids = Array.from({ length: 4 }, () => randomUUID());
  const batch = [
    make("page.duplicate", { id: source, copyId: ids[0] }),
    make("row.duplicate", { id: sourceRow, databaseId: db, copyId: ids[1] }),
    make("row.create", { id: ids[2], databaseId: db, title: "Row secret" }),
    make("inbox.capture", { id: ids[3], title: "Capture secret", text: "Body secret" }),
  ];
  const first = await submit(batch, auth);
  expectSameResponse(await submit(batch, auth), first);
  const applied = ok(first).outcomes as { outcome: string; target: { id: string; revision: string; fields: object } }[];
  expect(applied.map(({ outcome, target }) => [outcome, target.id])).toEqual(ids.map((id) => ["applied", id]));
  const captured = ok(first).outcomes[3].capture;
  expect(captured.destination).toBe("page");
  for (const id of ids) await retire(id);
  const replay = ok(await submit(batch, auth)).outcomes;
  expect(replay).toEqual(applied.map((receipt) => ({ ...receipt, target: { ...receipt.target, fields: {} } })));
  expect(replay[3].capture).toEqual(captured);
  expectReserved(ids);
});

it.each(["notebook", "whiteboard"])("uses the same HTTP response for retired IDs and private live IDs on %s page and row routes", async (pageType) => {
  ok(await owner.put("/api/admin/settings", { pageTypes: { [pageType]: true } }));
  const id = await owner.createPage(space, "Deleted document");
  const hidden = await owner.createPage(space, "Private document");
  await retire(id);
  const alice = await inviteUser(app, owner, member);
  const aliceSpace = await alice.personalWorkspace();
  const db = await database(alice, aliceSpace);
  const body = { pageType, ...(pageType === "notebook" && { initialSheetId: randomUUID() }) };
  for (const [url, location] of [
    ["/api/pages", { workspaceId: aliceSpace }],
    [rows(db), {}],
  ] as const) {
    const headers = { "idempotency-key": randomUUID(), "x-nibloft-sync-incarnation": incarnation };
    const post = (target: string) => alice.post(url, { ...body, ...location, id: target }, headers);
    const retired = await post(id);
    expect(retired.statusCode).toBe(409);
    expect(retired.json().error).toBe("page_id_unavailable");
    expectSameResponse(retired, await post(hidden));
    ok(await post(randomUUID()));
  }
});

it("reserves each nested page, database, row, template and synced block in a deleted tree", async () => {
  const root = await owner.createPage(space, "Root");
  const child = await owner.createPage(space, "Nested page", root);
  const db = await database(owner, space, child);
  const r = await row(owner, db);
  const template = ok(await owner.post(`/api/databases/${db}/templates`)).template.id as string;
  const block = randomUUID();
  app.db.$client.prepare("INSERT INTO pages (id, workspace_id, parent_id, kind) VALUES (?, ?, ?, 'block')").run(block, space, r);
  await retire(root);
  expectReserved([root, child, db, r, template, block]);
});

it.each(["", "/content"])("reserves every page when a shared space is deleted at /api/workspaces/:id%s", async (suffix) => {
  const ws = ok(await owner.post("/api/workspaces", { name: "Discarded space" })).workspace.id as string;
  const root = await owner.createPage(ws, "Root");
  const db = await database(owner, ws, root);
  const r = await row(owner, db);
  ok(await owner.delete(page(r)));
  ok(await owner.delete(`/api/workspaces/${ws}${suffix}`));
  expectReserved([root, db, r]);
});

it("reserves the deleted account's content across accounts", async () => {
  const alice = await inviteUser(app, owner, member);
  const personal = await alice.personalWorkspace();
  const root = await alice.createPage(personal, "Alice's private notes");
  const child = await alice.createPage(personal, "Alice's child", root);
  ok(await alice.request("DELETE", "/api/auth/me", { password: member.password }));
  expectReserved([root, child]);
});

it("leaves a trashed page restorable until the actual delete", async () => {
  const id = await owner.createPage(space, "Keep on restore");
  ok(await owner.delete(page(id)));
  expect(app.db.$client.prepare("SELECT id FROM surface_retired_pages WHERE id = ?").get(id)).toBeUndefined();
  ok(await owner.post(page(id) + "/restore"));
  expect(ok(await owner.get(page(id))).page.id).toBe(id);
});

it("silently skips a retired ID in a desktop push, just like a page held by another space", async () => {
  const ws = ok(await owner.post("/api/workspaces", { name: "Synced space" })).workspace.id as string;
  const id = await owner.createPage(ws, "Will be deleted");
  const change = changesSince(app.db, ws, 0, null).changes.find((c) => c.id === id);
  if (!change || change.entity !== "page" || change.deleted) throw new Error("Missing fixture page");
  const push = (target: string) =>
    owner.post(`/api/sync/${ws}/push`, {
      peer: "test-desktop",
      changes: [{ ...change, id: target, data: { ...change.data, id: target } }],
    });
  // A stale client must never turn a permanent deletion back into an insert.
  ok(await owner.delete(page(id)));
  const deletion = { entity: "page", id, deleted: true, removedFromSpace: true };
  expect(ok(await owner.post(`/api/sync/${ws}/push`, { peer: "test-desktop", changes: [deletion] })).applied).toBe(1);
  const hidden = await owner.createPage(space, "Private page");
  const reserved = await push(id);
  const occupied = await push(hidden);
  expect(ok(reserved).applied).toBe(0);
  expectSameResponse(reserved, occupied);
  expect(ok(await push(randomUUID())).applied).toBe(1);
  expectReserved([id]);
});
