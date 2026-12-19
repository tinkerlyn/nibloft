import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { RetryParentFirst } from "../../src/sync/engine";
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
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "commands_refused" });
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

it("keeps the whole queue when something in front of the server answers 400 for a while, and delivers it once that ends", async () => {
  const f = await fixture(cleanup);
  const workspace = await f.browser.personalWorkspace();
  const { engine, replica } = await account(f);
  const pages = [];
  for (let i = 0; i < 6; i++) {
    const page = create(workspace, "Offline page " + i);
    pages.push({ page, id: await engine.enqueue(page) });
  }
  const child = create(workspace, "Child", { parentId: pages[0].page.payload.id });
  await engine.enqueue({ ...child, dependsOn: [pages[0].id] });
  const search = await engine.savedSearches.queue({ type: "create", name: "Field notes", query: "notes", filters: {} });
  let posts = 0;
  // For example a reverse proxy, firewall or captive portal answering with its own error page.
  f.intercept((path) => {
    if (path !== commandsPath) return;
    posts++;
    return { status: 400, headers: { "content-type": "text/html" }, body: "<html><body><h1>400 Bad Request</h1></body></html>" };
  });
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "commands_refused" });
  // One request: no command is blamed, nothing is split or listed under Not sent.
  expect(posts).toBe(1);
  expect(await engine.readNotSent()).toEqual([]);
  expect((await replica.read("SELECT state FROM sync_outbox ORDER BY sequence")).map(({ state }) => state)).toEqual(Array(7).fill("queued"));
  // Work on another route still went out.
  expect(f.instance.app.db.$client.prepare("SELECT name FROM saved_searches").all()).toEqual([{ name: "Field notes" }]);
  expect(search).toBeTruthy();
  // The same for Fastify's request-level error, which is the Nibloft envelope but not about any command.
  f.intercept((path) => {
    if (path !== commandsPath) return;
    posts++;
    return { status: 400, headers: {}, body: JSON.stringify({ error: "request_error", message: "Bad Request" }) };
  });
  f.skew(61_000);
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "commands_refused" });
  expect(posts).toBe(2);
  expect(await engine.readNotSent()).toEqual([]);
  f.intercept(undefined);
  f.skew(122_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(pages.map(({ page }) => title(f, page.payload.id))).toEqual(pages.map((_, i) => "Offline page " + i));
  expect(f.instance.app.db.$client.prepare("SELECT parent_id FROM pages WHERE id = ?").get(child.payload.id)).toEqual({ parent_id: pages[0].page.payload.id });
  expect(await engine.readNotSent()).toEqual([]);
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
}, 60_000);

it("recognises an applied create through its receipt when its retry first meets an unrelated 400", async () => {
  const f = await fixture(cleanup);
  const workspace = await f.browser.personalWorkspace();
  const { engine, replica } = await account(f);
  const page = create(workspace, "Made offline");
  const id = await engine.enqueue(page);
  // The server applies the batch but the reply is lost on the way back.
  f.onReply(() => {
    throw new ConnectionError("timeout", { delivery: "unknown" });
  });
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  expect(title(f, page.payload.id)).toBe("Made offline");
  expect(await replica.read("SELECT state, wire_command IS NOT NULL AS wired FROM sync_outbox")).toEqual([{ state: "sent", wired: 1 }]);
  f.intercept((path) => (path === commandsPath ? { status: 400, headers: {}, body: "Bad Request" } : undefined));
  f.skew(120_000);
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "commands_refused" });
  expect(await engine.readNotSent()).toEqual([]);
  expect(await replica.read("SELECT state, wire_command IS NOT NULL AS wired FROM sync_outbox")).toEqual([{ state: "sent", wired: 1 }]);
  f.intercept(undefined);
  f.skew(240_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  // The retry sent the original bytes and the server answered from its receipt.
  const sent = f.calls.filter(({ request }) => request.commands.some((command) => command.payload.id === page.payload.id));
  expect(sent.map(({ request }) => request.commands.map((command) => command.id))).toEqual([[id], [id]]);
  expect(sent[1].response.outcomes).toMatchObject([{ id, outcome: "applied" }]);
  expect(f.instance.app.db.$client.prepare("SELECT count(*) AS count FROM pages WHERE title = ?").get("Made offline")).toEqual({ count: 1 });
  expect(await engine.readNotSent()).toEqual([]);
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
}, 60_000);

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
  // Retrying the child first would fail as access_changed, so it waits for its parent.
  await expect(engine.resubmitNotSent(childId)).rejects.toThrow(RetryParentFirst);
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

it("retries a child page whose parent is listed under Not sent but already exists on the server", async () => {
  const f = await fixture(cleanup);
  const workspace = await f.browser.personalWorkspace();
  const { engine, replica } = await account(f);
  const parent = create(workspace, "Parent");
  const parentId = await engine.enqueue(parent);
  // The server creates the parent but the reply is lost, and the iPad stays away for longer than receipts are kept.
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  f.skew(31 * DAY);
  const child = create(workspace, "Child", { parentId: parent.payload.id });
  const childId = await engine.enqueue({ ...child, dependsOn: [parentId] });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect((await engine.readNotSent()).map(({ command, reason }) => [command.id, reason])).toEqual([
    [parentId, "delivery_unconfirmed_after_expiry"],
    [childId, "dependency_failed"],
  ]);
  // The catalog lists the parent, so the child can go without it. (The clock comes back so that the server accepts the retry.)
  expect(await replica.read("SELECT key FROM sync_frames WHERE key = ?", ["page:" + parent.payload.id])).toHaveLength(1);
  f.skew(0);
  expect(await engine.resubmitNotSent(childId)).toBeTruthy();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.instance.app.db.$client.prepare("SELECT title, parent_id FROM pages WHERE id = ?").get(child.payload.id)).toEqual({
    title: "Child",
    parent_id: parent.payload.id,
  });
  expect((await engine.readNotSent()).map(({ command }) => command.id)).toEqual([parentId]);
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
