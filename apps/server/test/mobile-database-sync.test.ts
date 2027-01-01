import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mobileDatabaseFrameKey, type MobileDatabaseFrame, type MobileDatabasePage } from "@nibloft/shared";
import { buildApp } from "../src/app.js";
import { databaseProperties, databaseViews, pagePermissions, pages } from "../src/db/schema.js";
import { inviteUser, makeApp } from "./helpers.js";
import { applyPage, collect, deviceDatabase, fixture, PATH, responsePage, seedDatabase } from "./mobile-database-fixture.js";

let app: FastifyInstance;
let seed: Awaited<ReturnType<typeof seedDatabase>>;
let read: ReturnType<typeof deviceDatabase>;
const now = new Date(fixture.clock);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  app = await makeApp();
  seed = await seedDatabase(app);
  read = deviceDatabase(app, await seed.headers(seed.owner));
});

afterEach(async () => {
  vi.useRealTimers();
  if (app) {
    await app.close();
    app.db.$client.close();
  }
});

const rowKey = (id: string) => JSON.stringify(["row", id]);
const row = (frames: Map<string, MobileDatabaseFrame>, id: string) => frames.get(rowKey(id)) as Extract<MobileDatabaseFrame, { type: "row" }>;

async function remaining(mode: "projection" | "changes", page: MobileDatabasePage, frames: Map<string, MobileDatabaseFrame>, selector = {}) {
  const keys = new Set<string>();
  const watermark = page.watermark;
  for (;;) {
    for (const change of page.changes) {
      expect(keys.has(change.key)).toBe(false);
      if (change.op === "upsert") expect(change.key).toBe(mobileDatabaseFrameKey(change.frame));
      keys.add(change.key);
    }
    applyPage(frames, page);
    if (!page.more) return page;
    page = responsePage(await read(mode, { limit: "1", ...selector }, page.cursor));
    expect(page.watermark).toEqual(watermark);
  }
}

it("keeps a frozen snapshot and paged delta through concurrent edits, inserts, deletes and dependency changes", async () => {
  const first = responsePage(await read("projection", { limit: "1" }));
  expect(first.more).toBe(true);
  expect(first.changes).toHaveLength(1);
  const rename = app.db.$client.prepare("UPDATE pages SET title = ? WHERE id = ?");
  rename.run("Changed row", "shared-row");
  app.db.$client.prepare("UPDATE pages SET props = json_set(props, '$.target-price', 20) WHERE id = 'target-row'").run();
  app.db.update(pages).set({ deletedAt: now }).where(eq(pages.id, "sibling-row")).run();
  app.db
    .insert(pages)
    .values({ id: "new-row", title: "New row", parentId: "source", workspaceId: "shared-space", kind: "row", position: 99, createdAt: now, updatedAt: now })
    .run();
  const frames = new Map<string, MobileDatabaseFrame>();
  const staged = await remaining("projection", first, frames);
  expect(staged.watermark).toEqual(first.watermark);
  expect(staged.staleDependencies).toEqual(["target"]);
  expect(row(frames, "shared-row").row.title).toBe("Shared row");
  expect(row(frames, "shared-row").computed.sum?.value).toEqual({ kind: "number", value: 11 });
  expect(frames.has(rowKey("sibling-row"))).toBe(true);
  expect(frames.has(rowKey("new-row"))).toBe(false);

  const firstDelta = responsePage(await read("changes", { limit: "1" }, staged.cursor));
  expect(firstDelta.more).toBe(true);
  expect(BigInt(firstDelta.watermark.seq)).toBeGreaterThan(BigInt(staged.watermark.seq));
  expect(firstDelta.staleDependencies).toEqual([]);
  expect(firstDelta.changes).toEqual([{ op: "remove", key: rowKey("sibling-row") }]);
  rename.run("Changed again", "shared-row");
  const repeated = responsePage(await read("changes", { limit: "1" }, staged.cursor));
  expect(repeated).toEqual(firstDelta);
  const caughtUp = await remaining("changes", firstDelta, frames);
  expect(row(frames, "shared-row").row.title).toBe("Changed row");
  expect(row(frames, "shared-row").computed.sum?.value).toEqual({ kind: "number", value: 20 });
  expect(frames.has(rowKey("new-row"))).toBe(true);
  expect(frames.has(rowKey("sibling-row"))).toBe(false);
  const tail = responsePage(await read("changes", {}, caughtUp.cursor));
  expect(tail.changes).toHaveLength(1);
  applyPage(frames, tail);
  expect(row(frames, "shared-row").row.title).toBe("Changed again");
  const empty = responsePage(await read("changes", {}, tail.cursor));
  expect(empty).toMatchObject({ more: false, changes: [], staleDependencies: [] });
});

it("resets a staged snapshot, completed cursor and delta when permission changes", async () => {
  const account = await inviteUser(app, seed.owner, { name: "Reader", email: "perms@example.test", password: "fixture-password" });
  const userId = await account.id();
  const other = deviceDatabase(app, await seed.headers(account));
  app.db
    .insert(pagePermissions)
    .values(["source", "target"].map((pageId) => ({ pageId, userId, role: "viewer" as const })))
    .run();
  const incomplete = responsePage(await other("projection", { limit: "1" }));
  const { page: applied } = await collect(other);
  app.db.$client.prepare("UPDATE pages SET title = 'Updated target' WHERE id = 'target-row'").run();
  const delta = responsePage(await other("changes", { limit: "1" }, applied.cursor));
  expect(delta.more).toBe(true);
  app.db.delete(pagePermissions).where(eq(pagePermissions.pageId, "target")).run();
  const refusal = { error: "database_projection_reset", reason: "grants_changed" };
  for (const [mode, cursor] of [
    ["projection", incomplete.cursor],
    ["changes", applied.cursor],
    ["changes", delta.cursor],
  ] as const) {
    const response = await other(mode, {}, cursor);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject(refusal);
    expect(response.body).not.toContain("Related row");
  }
  const redacted = await collect(other);
  expect(row(redacted.frames, "shared-row").computed).not.toHaveProperty("sum");
  app.db.insert(pagePermissions).values({ pageId: "target", userId, role: "viewer" }).run();
  expect((await other("changes", {}, redacted.page.cursor)).json()).toMatchObject(refusal);
  app.db.delete(pagePermissions).where(eq(pagePermissions.pageId, "source")).run();
  expect((await other("changes", {}, applied.cursor)).json()).toMatchObject(refusal);
  expect((await other()).statusCode).toBe(404);
});

it("refuses a frozen row that moved out of the reader's authorized database", async () => {
  const account = await inviteUser(app, seed.owner, { name: "Reader", email: "moved@example.test", password: "fixture-password" });
  const other = deviceDatabase(app, await seed.headers(account));
  app.db
    .insert(pagePermissions)
    .values({ pageId: "source", userId: await account.id(), role: "viewer" })
    .run();
  const staged = responsePage(await other("projection", { limit: "1" }));
  app.db.update(pages).set({ parentId: "hidden", workspaceId: "private-space" }).where(eq(pages.id, "shared-row")).run();
  expect((await other("projection", {}, staged.cursor)).json()).toMatchObject({ error: "database_projection_reset", reason: "grants_changed" });
});

it("resets a frozen projection after an editor becomes a viewer", async () => {
  const account = await inviteUser(app, seed.owner, { name: "Editor", email: "downgrade@example.test", password: "fixture-password" });
  const other = deviceDatabase(app, await seed.headers(account));
  const userId = await account.id();
  app.db.insert(pagePermissions).values({ pageId: "source", userId, role: "editor" }).run();
  const first = responsePage(await other("projection", { limit: "1" }));
  expect(first.more).toBe(true);
  app.db.update(pagePermissions).set({ role: "viewer" }).where(eq(pagePermissions.userId, userId)).run();
  expect((await account.get("/api/databases/source")).json().database.role).toBe("viewer");
  const result = await other("projection", {}, first.cursor);
  expect(result.statusCode).toBe(409);
  expect(result.json()).toMatchObject({ error: "database_projection_reset", reason: "grants_changed" });
});

it("binds cursors to their selector and device, validates positions, and resets after S05 restore", async () => {
  const previous = responsePage(await read("projection", { limit: "1" }));
  expect((await read("changes", {}, previous.cursor)).statusCode).toBe(400);
  const { page } = await collect(read);
  expect((await read("changes", { databaseId: "target" }, page.cursor)).statusCode).toBe(400);
  expect((await read("changes", { rowId: "shared-row" }, page.cursor)).statusCode).toBe(400);
  const otherDevice = deviceDatabase(app, await seed.headers(seed.owner));
  expect((await otherDevice("changes", {}, page.cursor)).statusCode).toBe(400);
  const p = page.cursor.position;
  expect((await read("changes", {}, { ...page.cursor, position: p.slice(0, -1) + (p.endsWith("a") ? "b" : "a") })).statusCode).toBe(400);
  const clock = app.db.$client.prepare("SELECT seq FROM mobile_database_clock").pluck().get();
  const setPosition = app.db.$client.prepare("UPDATE mobile_database_clock SET seq = ? WHERE id = 1");
  setPosition.run(0);
  expect((await read("changes", {}, page.cursor)).json()).toMatchObject({ error: "database_projection_reset", reason: "cursor_ahead" });
  setPosition.run(clock);
  const generation = "c".repeat(32);
  app.db.$client.prepare("UPDATE sync_instance SET incarnation = ?").run(generation);
  for (const [mode, cursor] of [
    ["projection", previous.cursor],
    ["changes", page.cursor],
  ] as const) {
    const response = await read(mode, {}, cursor);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: "database_projection_reset", reason: "generation_changed", generation });
  }
});

it("recovers a compact checkpoint after restart only when the cursor has the final operation count", async () => {
  const headers = await seed.headers(seed.owner);
  const firstProcess = deviceDatabase(app, headers);
  const first = responsePage(await firstProcess("projection", { limit: "1" }));
  const replica = new Map<string, MobileDatabaseFrame>();
  let complete = first;
  applyPage(replica, complete);
  while (complete.more) {
    complete = responsePage(await firstProcess("projection", { limit: "1" }, complete.cursor));
    applyPage(replica, complete);
  }
  const released = await firstProcess("projection", { limit: "1" }, first.cursor);
  expect(released.statusCode).toBe(409);
  expect(released.json()).toMatchObject({ reason: "projection_unavailable" });
  const unfinished = responsePage(await firstProcess("projection", { limit: "1" }));
  const restarted = await buildApp({ db: app.db, config: app.config });
  try {
    const resumed = deviceDatabase(restarted, headers);
    const empty = responsePage(await resumed("changes", {}, complete.cursor));
    expect(empty).toMatchObject({ changes: [], cursor: complete.cursor });
    const partial = await resumed("changes", {}, first.cursor);
    expect(partial.statusCode).toBe(409);
    expect(partial.json()).toMatchObject({ error: "database_projection_reset", reason: "projection_unavailable" });
    app.db.update(pages).set({ title: "After restart" }).where(eq(pages.id, "shared-row")).run();
    app.db.update(pages).set({ deletedAt: now }).where(eq(pages.id, "sibling-row")).run();
    const delta = responsePage(await resumed("changes", {}, complete.cursor));
    expect(delta.replace).toBeUndefined();
    expect(delta.changes.map((c) => c.key)).toEqual([rowKey("sibling-row"), rowKey("shared-row")]);
    applyPage(replica, delta);
    expect(row(replica, "shared-row").row.title).toBe("After restart");
    expect(replica.has(rowKey("sibling-row"))).toBe(false);
    const unavailable = await resumed("projection", {}, unfinished.cursor);
    expect(unavailable.statusCode).toBe(409);
    expect(unavailable.json()).toMatchObject({ error: "database_projection_reset", reason: "projection_unavailable" });
  } finally {
    await restarted.close();
  }
});

it("returns 401 on both routes after revocation and preserves legacy browser reads", async () => {
  const { page } = await collect(read);
  app.db.$client.prepare("UPDATE mobile_device_sessions SET revoked_at = ?").run(Date.now());
  expect((await read()).statusCode).toBe(401);
  expect((await read("changes", {}, page.cursor)).statusCode).toBe(401);
  expect((await seed.owner.get("/api/databases/source")).statusCode).toBe(200);
  expect((await seed.owner.get(`${PATH}/projection?databaseId=source`)).statusCode).toBe(401);
  expect((await seed.anon.request("POST", `${PATH}/projection?databaseId=source`, {})).statusCode).toBe(404);
});

it("rejects malformed, oversized and unsupported selections", async () => {
  const invalid: Record<string, string>[] = [
    { limit: "0" },
    { limit: "501" },
    { rowId: "", blockId: "block-a" },
    { pageId: "host" },
    { rowId: "shared-row", pageId: "host", blockId: "block-a" },
    { generation: "a".repeat(32) },
    { databaseId: "x".repeat(1000) },
    { other: "extra" },
  ];
  for (const selector of invalid) expect((await read("projection", selector)).statusCode).toBe(400);
  expect((await read("changes")).statusCode).toBe(400);
});

it("caps staged schema size, view count, raw bytes and individual frame size", async () => {
  app.db
    .insert(databaseProperties)
    .values(Array.from({ length: 129 }, (_, i) => ({ id: `extra-${i}`, databaseId: "target", name: `Extra ${i}`, type: "text", position: 100 + i })))
    .run();
  expect((await read()).json().error).toBe("database_projection_too_large");
  app.db.$client.prepare("DELETE FROM database_properties WHERE id LIKE 'extra-%'").run();
  app.db
    .insert(databaseViews)
    .values(Array.from({ length: 64 }, (_, i) => ({ id: `view-${i}`, databaseId: "source", name: `View ${i}`, type: "table", position: 100 + i })))
    .run();
  expect((await read()).statusCode).toBe(413);
  app.db.$client.prepare("DELETE FROM database_views WHERE id LIKE 'view-%'").run();
  const update = app.db.$client.prepare("UPDATE pages SET title = ? WHERE id = 'shared-row'");
  update.run("x".repeat(520_000));
  expect((await read()).statusCode).toBe(413);
  update.run("x".repeat(9 * 1024 * 1024));
  expect((await read()).statusCode).toBe(413);
});

it("caps relation targets and references and paginates large frames by serialized bytes", async () => {
  app.db
    .insert(databaseProperties)
    .values(
      Array.from({ length: 33 }, (_, i) => ({
        id: `relation-${i}`,
        databaseId: "source",
        name: `Extra ${i}`,
        type: "relation",
        position: 100 + i,
        config: { databaseId: `missing-${i}` },
      })),
    )
    .run();
  expect((await read()).statusCode).toBe(413);
  app.db.$client.prepare("DELETE FROM database_properties WHERE id LIKE 'relation-%'").run();
  const original = fixture.rows[0]!.props;
  app.db
    .update(pages)
    .set({ props: { ...original, links: Array<string>(20_001).fill("target-row") } })
    .where(eq(pages.id, "shared-row"))
    .run();
  expect((await read()).statusCode).toBe(413);
  app.db.insert(databaseProperties).values({ id: "people", databaseId: "source", name: "People", type: "person", position: 100 }).run();
  app.db
    .update(pages)
    .set({ props: { ...original, people: Array<string>(20_001).fill("person") } })
    .where(eq(pages.id, "shared-row"))
    .run();
  expect((await read()).statusCode).toBe(413);
  app.db.delete(databaseProperties).where(eq(databaseProperties.id, "people")).run();
  app.db.update(pages).set({ props: original }).where(eq(pages.id, "shared-row")).run();
  app.db.$client.prepare("UPDATE pages SET title = ? WHERE parent_id = 'source'").run("x".repeat(180_000));
  const first = await read();
  const paged = responsePage(first);
  expect(paged.more).toBe(true);
  expect(Buffer.byteLength(first.body)).toBeLessThan(512 * 1024);
  const frames = new Map<string, MobileDatabaseFrame>();
  await remaining("projection", paged, frames);
  expect([row(frames, "shared-row").row.title.length, row(frames, "sibling-row").row.title.length]).toEqual([180_000, 180_000]);
});

it("charges reads and continuations to a shared per-device budget and returns Retry-After", async () => {
  const first = responsePage(await read("projection", { limit: "1" }));
  for (let i = 0; i < 119; i++) expect((await read("projection", { limit: "1" }, first.cursor)).statusCode).toBe(200);
  const throttled = await read("projection", { limit: "1" }, first.cursor);
  expect(throttled.statusCode, throttled.body).toBe(429);
  expect(Number(throttled.headers["retry-after"])).toBeGreaterThan(0);
  expect(throttled.json().error).toBe("too_many_requests");
  const other = deviceDatabase(app, await seed.headers(seed.owner));
  expect((await other()).statusCode).toBe(200);
}, 30_000);

it("limits projection builds independently of continuation reads", async () => {
  const selector = { rowId: "shared-row" };
  responsePage(await read("projection", selector));
  for (let i = 0; i < 39; i++) expect((await read("projection", selector)).statusCode).toBe(200);
  expect(app.db.$client.prepare("SELECT count(*) FROM mobile_database_checkpoints").pluck().get()).toBe(40);
  const throttled = await read("projection", { rowId: "shared-row" });
  expect(throttled.statusCode).toBe(429);
  expect(throttled.json().error).toBe("too_many_requests");
  expect(Number(throttled.headers["retry-after"])).toBeGreaterThan(0);
});

it("reads only referenced rows using set queries across a large fixture", async () => {
  const count = 1000;
  const sqlite = app.db.$client;
  const insert = sqlite.prepare(
    "INSERT INTO pages (id, parent_id, workspace_id, title, kind, props, position, created_at, updated_at) VALUES (?, ?, 'shared-space', 'Fixture', 'row', ?, ?, ?, ?)",
  );
  sqlite.transaction(() => {
    for (let i = 0; i < count; i++) insert.run(`source-${i}`, "source", '{"links":["target-row"]}', i + 2, +now, +now);
    for (let i = 0; i < 10 * count; i++) insert.run(`target-${i}`, "target", '{"target-price":42}', i + 2, +now, +now);
  })();
  const prepare = sqlite.prepare.bind(sqlite);
  const readCounts: number[] = [];
  const work = vi.spyOn(sqlite, "prepare").mockImplementation((query) => {
    const statement = prepare(query);
    if (query.startsWith('select "id", "page_type"') && query.includes('from "pages"')) {
      const all = statement.all.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((...params) => {
        const rows = all(...params);
        readCounts.push(rows.length);
        return rows;
      });
    }
    return statement;
  });
  const projected = await collect(read, { limit: "100" });
  expect(projected.frames.size).toBeGreaterThan(count);
  expect(readCounts.sort((a, b) => a - b)).toEqual([1, 1, count + 2]);
  const readings = work.mock.calls.filter(([sql]) => sql.includes('from "pages"') || sql.includes("FROM pages"));
  // None for each row. Two of them ask, once for each answer, whether a rollup shows a database that is read only in part.
  expect(readings.length).toBeLessThan(84);
  work.mockRestore();
  const link = sqlite.prepare("UPDATE pages SET props = ? WHERE id = ?");
  sqlite.transaction(() => {
    for (let i = 0; i < 51; i++) link.run(JSON.stringify({ links: Array.from({ length: 100 }, (_, j) => `target-${100 * i + j}`) }), `source-${i}`);
  })();
  const tooManyRelated = await read();
  expect(tooManyRelated.statusCode).toBe(413);
  expect(tooManyRelated.json().error).toBe("database_projection_too_large");
  sqlite.transaction(() => {
    for (let i = count; i < 5000; i++) insert.run(`source-${i}`, "source", "{}", i + 2, +now, +now);
  })();
  expect((await read()).statusCode).toBe(413);
}, 45_000);

it("rebuilds an unchanged durable checkpoint when its evaluator revision differs", async () => {
  const headers = await seed.headers(seed.owner);
  const { page } = await collect(deviceDatabase(app, headers));
  app.db.$client.prepare("UPDATE mobile_database_checkpoints SET payload = json_set(payload, '$.evaluatorRevision', 1)").run();
  const restarted = await buildApp({ db: app.db, config: app.config });
  try {
    const result = responsePage(await deviceDatabase(restarted, headers)("changes", {}, page.cursor));
    expect(result.evaluatorRevision).toBe(page.evaluatorRevision);
    expect(result).toMatchObject({ replace: true });
    expect(result.changes.some((change) => change.op === "upsert" && change.frame.type === "row")).toBe(true);
  } finally {
    await restarted.close();
  }
});

it("signals grants_changed for a row moved to a hidden database after the batch cache is lost", async () => {
  const viewer = await inviteUser(app, seed.owner, { name: "Viewer", email: "restart-move@example.test", password: "fixture-password" });
  const headers = await seed.headers(viewer);
  app.db
    .insert(pagePermissions)
    .values({ pageId: "source", userId: await viewer.id(), role: "viewer" })
    .run();
  const { page } = await collect(deviceDatabase(app, headers));
  const restarted = await buildApp({ db: app.db, config: app.config });
  try {
    app.db.update(pages).set({ parentId: "hidden", workspaceId: "private-space" }).where(eq(pages.id, "shared-row")).run();
    const result = await deviceDatabase(restarted, headers)("changes", {}, page.cursor);
    expect(result.statusCode, result.body).toBe(409);
    expect(result.json()).toMatchObject({ reason: "grants_changed" });
  } finally {
    await restarted.close();
  }
});

it("replaces a two-deltas-old cursor instead of comparing it with the newer head", async () => {
  const old = await collect(read);
  app.db.update(pages).set({ title: "First title" }).where(eq(pages.id, "shared-row")).run();
  const first = responsePage(await read("changes", {}, old.page.cursor));
  app.db.update(pages).set({ title: "Second title" }).where(eq(pages.id, "sibling-row")).run();
  responsePage(await read("changes", {}, first.cursor));
  const result = responsePage(await read("changes", {}, old.page.cursor));
  expect(result.replace).toBe(true);
  const frames = new Map<string, MobileDatabaseFrame>();
  applyPage(frames, result);
  expect(row(frames, "shared-row").row.title).toBe("First title");
  expect(row(frames, "sibling-row").row.title).toBe("Second title");
});

it("rebuilds a cursor with a damaged frame count and purges the old index on replacement", async () => {
  const baseline = await collect(read);
  app.db.$client.prepare("DELETE FROM mobile_database_index_frames WHERE frame_key = ?").run(rowKey("shared-row"));
  app.db.update(pages).set({ deletedAt: now }).where(eq(pages.id, "sibling-row")).run();
  const result = responsePage(await read("changes", {}, baseline.page.cursor));
  expect(result.replace).toBe(true);
  expect(app.db.$client.prepare("SELECT frame_key FROM mobile_database_index_frames WHERE frame_key = ?").get(rowKey("sibling-row"))).toBeUndefined();
  expect(responsePage(await read("changes", {}, result.cursor)).changes).toEqual([]);
});

it("resets a pending batch when a newer snapshot advances the index head", async () => {
  const first = responsePage(await read("projection", { limit: "1" }));
  expect(first.more).toBe(true);
  await collect(read);
  const stale = await read("projection", { limit: "1" }, first.cursor);
  expect(stale.statusCode).toBe(409);
  expect(stale.json()).toMatchObject({ reason: "projection_unavailable" });
});

it("allows retrying a final page only while that batch is still the index head", async () => {
  const first = responsePage(await read("projection", { limit: "1" }));
  const last = responsePage(await read("projection", {}, first.cursor));
  expect(last.more).toBe(false);
  expect(responsePage(await read("projection", {}, first.cursor))).toEqual(last);
  await collect(read);
  const stale = await read("projection", {}, first.cursor);
  expect(stale.statusCode).toBe(409);
  expect(stale.json()).toMatchObject({ reason: "projection_unavailable" });
});

it("keeps only the newest 256 unindexed checkpoints when a selection commits", async () => {
  const { page: protectedPage } = await collect(read, { rowId: "shared-row" });
  const { page: old } = await collect(read);
  const id = (page: MobileDatabasePage) => page.cursor.position.split(".")[1]!;
  const sql = app.db.$client;
  // Fill the retention window before making an indexed checkpoint the oldest unindexed one.
  sql.prepare<[string]>(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 256)
    INSERT INTO mobile_database_checkpoints (id, session_id, expires_at, payload)
    SELECT 'retained-' || n.i, c.session_id, c.expires_at, c.payload
    FROM n JOIN mobile_database_checkpoints c ON c.id = ?
  `).run(id(old));
  const { page: replacement } = await collect(read);
  const retained = sql.prepare("SELECT id FROM mobile_database_checkpoints").pluck().all();
  expect(retained).toHaveLength(258);
  expect(retained).toEqual(expect.arrayContaining([id(protectedPage), id(replacement), "retained-1", "retained-256"]));
  expect(retained).not.toContain(id(old));
});

it("does not renew an expired checkpoint while its completed batch is still cached", async () => {
  const headers = await seed.headers(seed.owner);
  const device = deviceDatabase(app, headers);
  const { page } = await collect(device);
  const expiresAt = +now + 1_000;
  const id = page.cursor.position.split(".")[1]!;
  const sql = app.db.$client;
  sql.prepare("UPDATE mobile_database_checkpoints SET expires_at = ? WHERE id = ?").run(expiresAt, id);

  vi.setSystemTime(expiresAt);
  // A warm batch can supply the payload without reading the durable checkpoint.
  expect(responsePage(await device("changes", {}, page.cursor))).toMatchObject({ changes: [], cursor: page.cursor });
  expect(sql.prepare("SELECT expires_at FROM mobile_database_checkpoints WHERE id = ?").pluck().get(id)).toBe(expiresAt);

  const restarted = await buildApp({ db: app.db, config: app.config });
  try {
    const cold = await deviceDatabase(restarted, headers)("changes", {}, page.cursor);
    expect(cold.statusCode).toBe(409);
    expect(cold.json()).toMatchObject({ reason: "projection_unavailable" });
  } finally {
    await restarted.close();
  }
});

it("rebuilds a lost multi-page response when retried from its original applied cursor", async () => {
  const baseline = await collect(read);
  app.db.$client.prepare("UPDATE pages SET title = 'Changed pair' WHERE parent_id = 'source'").run();
  const first = responsePage(await read("changes", { limit: "1" }, baseline.page.cursor));
  expect(first.more).toBe(true);
  expect(responsePage(await read("changes", {}, first.cursor)).more).toBe(false);
  const replay = responsePage(await read("changes", {}, baseline.page.cursor));
  expect(replay.replace).toBe(true);
});

it("caps distinct moved parents even if each destination is readable", async () => {
  const at = +now;
  const sql = app.db.$client;
  const database = sql.prepare("INSERT INTO pages (id, workspace_id, title, kind, created_at, updated_at) VALUES (?, 'shared-space', 'Destination', 'database', ?, ?)");
  const child = sql.prepare("INSERT INTO pages (id, parent_id, workspace_id, title, kind, created_at, updated_at) VALUES (?, 'source', 'shared-space', 'Move', 'row', ?, ?)");
  for (let i = 0; i < 33; i++) {
    database.run(`dst-${i}`, at, at);
    child.run(`move-${i}`, at, at);
  }
  const { page } = await collect(read);
  const move = sql.prepare("UPDATE pages SET parent_id = ? WHERE id = ?");
  for (let i = 0; i < 33; i++) move.run(`dst-${i}`, `move-${i}`);
  const result = await read("changes", {}, page.cursor);
  expect(result.statusCode).toBe(409);
  expect(result.json()).toMatchObject({ reason: "grants_changed" });
});

it("removes a durable index when its source database is permanently deleted", async () => {
  const { page } = await collect(read);
  app.db.$client.prepare("DELETE FROM pages WHERE id = 'source'").run();
  expect(app.db.$client.prepare("SELECT count(*) FROM mobile_database_index_heads WHERE database_id = 'source'").pluck().get()).toBe(0);
  expect(app.db.$client.prepare("SELECT count(*) FROM mobile_database_index_frames").pluck().get()).toBe(0);
  expect((await read("changes", {}, page.cursor)).json()).toMatchObject({ reason: "grants_changed" });
});
