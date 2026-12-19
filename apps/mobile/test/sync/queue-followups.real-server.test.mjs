import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { mobileApiPrefix } from "../../src/connection/client";
import { uuid7 } from "../../src/sync/outbox";
import { fixture, ok } from "./cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const commandsPath = mobileApiPrefix + "/commands";
const DAY = 24 * 60 * 60_000;

function create(workspaceId, title, other = {}) {
  return {
    type: "page.create",
    payload: { id: randomUUID(), workspaceId, title, parentId: null, linkInParent: false, ...other },
    base: {},
    dependsOn: [],
  };
}

async function rename(engine, pageId, title) {
  const seen = await engine.revisions(pageId);
  return engine.enqueue({ type: "page.rename", payload: { id: pageId, title }, base: { title: seen.target.fields.title.revision }, dependsOn: [] }, {}, seen);
}

async function account(f) {
  const credentials = await f.connect();
  const opened = await f.open(credentials);
  expect(await opened.engine.sync()).toEqual({ phase: "idle" });
  return opened;
}

function title(f, id) {
  return f.instance.app.db.$client.prepare("SELECT title FROM pages WHERE id = ?").get(id)?.title;
}

it("keeps sending work on other routes while the server refuses the command route, and says why", async () => {
  const f = await fixture(cleanup);
  const workspace = await f.browser.personalWorkspace();
  const page = await f.browser.createPage(workspace, "Before");
  const { engine, replica } = await account(f);
  const renamed = await rename(engine, page, "After");
  const search = await engine.savedSearches.queue({ type: "create", name: "Field notes", query: "notes", filters: {} });
  let refused = 0;
  f.intercept((path) => {
    if (path !== commandsPath) return;
    refused++;
    return { status: 403, headers: {}, body: JSON.stringify({ error: "mobile_route_not_allowed", message: "Not allowed" }) };
  });
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "forbidden" });
  expect(refused).toBe(1);
  // The saved search goes to its own route and is not held back by the refused one.
  expect((await replica.read("SELECT id, state FROM sync_outbox ORDER BY sequence")).map(({ id, state }) => [id, state])).toEqual([[renamed, "queued"]]);
  expect(f.instance.app.db.$client.prepare("SELECT name FROM saved_searches").all()).toEqual([{ name: "Field notes" }]);
  expect(search).toBeTruthy();
  expect(title(f, page)).toBe("Before");
  f.intercept(undefined);
  // The engine waits for its retry time before trying the refused route again.
  f.skew(61_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(refused).toBe(1);
  expect(title(f, page)).toBe("After");
  expect(await engine.readNotSent()).toEqual([]);
}, 40_000);

it("isolates a command the server answers with an unknown 400 and sends the rest", async () => {
  const f = await fixture(cleanup);
  const workspace = await f.browser.personalWorkspace();
  const page = await f.browser.createPage(workspace, "Before");
  const { engine } = await account(f);
  const bad = await rename(engine, page, "Rejected");
  const good = create(workspace, "Independent");
  const goodId = await engine.enqueue(good);
  let rejections = 0;
  f.intercept((path, body) => {
    if (path !== commandsPath || !JSON.parse(body).commands.some(({ id }) => id === bad)) return;
    rejections++;
    return { status: 400, headers: {}, body: JSON.stringify({ error: "request_error", message: "Bad request" }) };
  });
  await engine.sync();
  expect(title(f, good.payload.id)).toBe("Independent");
  expect(title(f, page)).toBe("Before");
  expect((await engine.readNotSent()).map(({ command, reason }) => [command.id, reason])).toEqual([[bad, "request_refused"]]);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(rejections).toBe(2);
  expect(goodId).toBeTruthy();
}, 40_000);

it("asks for review instead of failing an edit whose confirmed creation was pruned before a restore", async () => {
  const f = await fixture(cleanup);
  const workspace = await f.browser.personalWorkspace();
  const { engine } = await account(f);
  const page = create(workspace, "Created on iPad");
  const created = await engine.enqueue(page);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const renamed = await engine.enqueue({
    type: "page.rename",
    payload: { id: page.payload.id, title: "Renamed after creation" },
    base: { title: { commandId: created } },
    dependsOn: [created],
  });
  f.rotate();
  await engine.sync();
  expect(title(f, page.payload.id)).toBe("Created on iPad");
  expect((await engine.readNotSent()).map(({ command, reason }) => [command.id, reason])).toEqual([[renamed, "edit_base_requires_review"]]);
  const resubmitted = await engine.resubmitNotSent(renamed, { overwrite: true });
  expect(resubmitted).toBeTruthy();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(title(f, page.payload.id)).toBe("Renamed after creation");
}, 40_000);

it("keeps a resubmitted child page waiting for its parent that is still on this iPad", async () => {
  const f = await fixture(cleanup);
  const workspace = await f.browser.personalWorkspace();
  const { engine } = await account(f);
  const parent = create(workspace, "Parent");
  const parentId = await engine.enqueue(parent);
  const child = create(workspace, "Child", { parentId: parent.payload.id });
  const childId = await engine.enqueue({ ...child, dependsOn: [parentId] });
  f.intercept((path, body) => {
    if (path !== commandsPath || !JSON.parse(body).commands.some(({ id }) => id === parentId)) return;
    return { status: 400, headers: {}, body: JSON.stringify({ error: "invalid_input", message: "Invalid input" }) };
  });
  await engine.sync();
  expect((await engine.readNotSent()).map(({ command, reason }) => [command.id, reason])).toEqual([
    [parentId, "invalid_input"],
    [childId, "dependency_failed"],
  ]);
  f.intercept(undefined);
  // Both are retried before the next sync, so the parent is still only on this iPad.
  const newParent = await engine.resubmitNotSent(parentId);
  const newChild = await engine.resubmitNotSent(childId);
  expect(newParent && newChild).toBeTruthy();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual([]);
  expect(title(f, parent.payload.id)).toBe("Parent");
  expect(f.instance.app.db.$client.prepare("SELECT title, parent_id FROM pages WHERE id = ?").get(child.payload.id)).toEqual({
    title: "Child",
    parent_id: parent.payload.id,
  });
}, 40_000);

it("sends renames, moves and new pages aimed at a database row the catalog does not list", async () => {
  const f = await fixture(cleanup);
  const workspace = await f.browser.personalWorkspace();
  const database = ok(await f.browser.post("/api/databases", { workspaceId: workspace, parentId: null, title: "Log" })).database.id;
  const { row } = ok(await f.browser.post("/api/databases/" + database + "/rows", { title: "Morning" }));
  const loose = await f.browser.createPage(workspace, "Loose page");
  const { engine, replica } = await account(f);
  expect(await replica.read("SELECT key FROM sync_frames WHERE key = ?", ["page:" + row.id])).toEqual([]);
  const renamed = await rename(engine, row.id, "Evening");
  const child = create(workspace, "Notes under the row", { parentId: row.id });
  const created = await engine.enqueue(child);
  const seen = await engine.revisions(loose);
  const moved = await engine.enqueue(
    { type: "page.move", payload: { id: loose, parentId: row.id }, base: { location: seen.target.fields.location.revision }, dependsOn: [] },
    {},
    seen,
  );
  await engine.sync();
  const refused = (await engine.readNotSent()).map(({ command, reason }) => [command.id, reason]);
  expect(refused.filter(([, reason]) => reason === "access_changed")).toEqual([]);
  expect({ renamed, created, moved }).toBeTruthy();
  expect(title(f, row.id)).toBe("Evening");
  expect(title(f, child.payload.id)).toBe("Notes under the row");
  expect(f.instance.app.db.$client.prepare("SELECT parent_id FROM pages WHERE id = ?").get(loose)).toEqual({ parent_id: row.id });
}, 40_000);

it("lets a proof carried over by the replica upgrade expire 30 days after its command instead of after the upgrade", async () => {
  const f = await fixture(cleanup);
  const workspace = await f.browser.personalWorkspace();
  const page = await f.browser.createPage(workspace, "Before");
  const credentials = await f.connect();
  let { engine, replica } = await f.open(credentials);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const [{ session, generation }] = await replica.read("SELECT session, json_extract(watermark, '$.incarnation') AS generation FROM sync_catalog");
  // Migration 101 copied confirmed commands into proofs that expire 30 days after the upgrade.
  const old = uuid7(randomBytes(16), Date.now() - 31 * DAY);
  await replica.write(function* (tx) {
    yield* tx.run(
      { table: "sync_command_proofs" },
      "INSERT INTO sync_command_proofs (id, wire_id, generation, session, target_id, scope_id, adopted_bases, expires_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)",
      [old, old, generation, session, page, Date.now() + 29 * DAY],
    );
  });
  // The app starts again after the upgrade.
  await replica.close();
  ({ engine, replica } = await f.open(credentials));
  const renamed = await engine.enqueue({ type: "page.rename", payload: { id: page, title: "After" }, base: { title: { commandId: old } }, dependsOn: [old] });
  // The server no longer has that receipt. Without a local expiry the edit would wait for it indefinitely.
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect((await engine.readNotSent()).map(({ command, reason }) => [command.id, reason])).toEqual([[renamed, "dependency_failed"]]);
  expect(await replica.read("SELECT id FROM sync_command_proofs WHERE id = ?", [old])).toEqual([]);
  expect(title(f, page)).toBe("Before");
}, 40_000);
