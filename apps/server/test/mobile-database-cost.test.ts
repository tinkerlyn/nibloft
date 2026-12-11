import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  evaluateDatabaseRows, mobileDatabaseInputs, mobileDatabaseRows, MOBILE_CLIENT_ID, MOBILE_DATABASE_MAX_LIMIT,
  type MobileDatabaseFrame, type MobileDatabasePage,
} from "@nibloft/shared";
import { buildApp } from "../src/app.js";
import { databaseProperties, databaseViews, pagePermissions, pages, workspaceMembers, workspaces } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { newToken } from "../src/auth/tokens.js";
import { INDEX_LIMITS } from "../src/mobile/database/frame-index.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { applyPage, deviceDatabase, responsePage } from "./mobile-database-fixture.js";

const instant = new Date("2026-03-08T06:30:01Z");
const selector = { databaseId: "A" };
const accountFrameLimit = INDEX_LIMITS.accountFrames;
let app: FastifyInstance;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(instant);
  app = await makeApp();
});

afterEach(async () => {
  INDEX_LIMITS.accountFrames = accountFrameLimit;
  vi.restoreAllMocks();
  vi.useRealTimers();
  await app.close();
  app.db.$client.close();
});

async function largeDatabase(rowsA: number, rowsB: number, linksPerRow: number, clock = false, uuid = false) {
  const owner = await setupAdmin(app);
  const ownerId = await owner.id();
  const rowId = (i: number) => uuid ? `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` : `a${i}`;
  app.db.transaction((db) => {
    db.insert(workspaces).values({ id: "s", kind: "shared", name: "Cost fixture" }).run();
    db.insert(workspaceMembers).values({ workspaceId: "s", userId: ownerId, role: "owner" }).run();
    for (const id of ["A", "B"]) {
      db.insert(pages).values({ id, workspaceId: "s", kind: "database", title: id, createdAt: instant, updatedAt: instant }).run();
      db.insert(databaseViews)
        .values({ id: `${id}-v`, databaseId: id, name: "Main", type: "table", config: {}, position: 0 })
        .run();
    }
    db.insert(databaseProperties)
      .values([
        { id: "a-t", databaseId: "A", name: "Name", type: "title", config: {}, position: 0 },
        { id: "a-n", databaseId: "A", name: "N", type: "number", config: {}, position: 1 },
        { id: "a-r", databaseId: "A", name: "Links", type: "relation", config: { databaseId: "B" }, position: 2 },
        {
          id: "a-sum",
          databaseId: "A",
          name: "Sum",
          type: "rollup",
          config: { relationPropertyId: "a-r", targetPropertyId: "b-n", rollupFunction: "sum" },
          position: 3,
        },
        { id: "a-f", databaseId: "A", name: "F", type: "formula", config: { expression: clock ? "now()" : 'prop("N") * 2' }, position: 4 },
        { id: "a-l", databaseId: "A", name: "L", type: "formula", config: { expression: 'map(prop("Links"), current.prop("D"))' }, position: 5 },
        { id: "b-t", databaseId: "B", name: "Name", type: "title", config: {}, position: 0 },
        { id: "b-n", databaseId: "B", name: "N", type: "number", config: {}, position: 1 },
        { id: "b-d", databaseId: "B", name: "D", type: "formula", config: { expression: 'prop("N") * 3' }, position: 2 },
      ])
      .run();
    if (clock)
      db.insert(databaseProperties)
        .values([
          { id: "b-clock", databaseId: "B", name: "B clock", type: "formula", config: { expression: "today()" }, position: 3 },
          {
            id: "a-related-clock",
            databaseId: "A",
            name: "Related clock",
            type: "formula",
            config: { expression: 'map(prop("Links"), current.prop("B clock"))' },
            position: 6,
          },
          {
            id: "a-roll-clock",
            databaseId: "A",
            name: "Roll clock",
            type: "rollup",
            config: { relationPropertyId: "a-r", targetPropertyId: "b-clock", rollupFunction: "show_original" },
            position: 7,
          },
          {
            id: "a-local-clock",
            databaseId: "A",
            name: "Local clock",
            type: "formula",
            config: { expression: 'formatDate(prop("F"), "HH:mm:ss")' },
            position: 8,
          },
        ])
        .run();
    const insert = db.insert(pages);
    for (let i = 0; i < rowsB; i += 500)
      insert
        .values(
          Array.from({ length: Math.min(500, rowsB - i) }, (_, k) => ({
            id: `b${i + k}`,
            parentId: "B",
            workspaceId: "s",
            kind: "row" as const,
            title: `B ${i + k}`,
            props: { "b-n": i + k },
            position: i + k,
            createdAt: instant,
            updatedAt: instant,
          })),
        )
        .run();
    for (let i = 0; i < rowsA; i += 500)
      insert
        .values(
          Array.from({ length: Math.min(500, rowsA - i) }, (_, k) => ({
            id: rowId(i + k),
            parentId: "A",
            workspaceId: "s",
            kind: "row" as const,
            title: `A ${i + k}`,
            props: { "a-n": i + k, "a-r": Array.from({ length: linksPerRow }, (_, j) => `b${((i + k) * linksPerRow + j) % rowsB}`) },
            position: i + k,
            createdAt: instant,
            updatedAt: instant,
          })),
        )
        .run();
  });
  const newReader = async (client = owner) => deviceDatabase(app, bearer((await signInDevice(new Client(app), client)).access_token));
  return { owner, ownerId, read: await newReader(), newReader, rowId };
}

type Reader = ReturnType<typeof deviceDatabase>;
async function snapshot(read: Reader, selection: Record<string, string> = selector) {
  const frames = new Map<string, MobileDatabaseFrame>();
  let page = responsePage(await read("projection", selection));
  let beforeLast: MobileDatabasePage["cursor"] | undefined;
  let requests = 1;
  let framesBytes = 0;
  while (true) {
    applyPage(frames, page);
    for (const change of page.changes) framesBytes += Buffer.byteLength(JSON.stringify(change)) + 1;
    if (!page.more) return { page, frames, requests, framesBytes, beforeLast };
    beforeLast = page.cursor;
    page = responsePage(await read("projection", selection, page.cursor));
    requests++;
  }
}

function checkpointStats() {
  return app.db.$client
    .prepare<[], { n: number; max: number; total: number }>(
      "SELECT count(*) AS n, max(length(CAST(payload AS BLOB))) AS max, sum(length(CAST(payload AS BLOB))) AS total FROM mobile_database_checkpoints",
    )
    .get()!;
}

function next(read: Reader, page: MobileDatabasePage, selection: Record<string, string> = selector) {
  return read("changes", selection, page.cursor).then(responsePage);
}

it("keeps small deltas on a large database small without locking out a second device", async () => {
  const { read, newReader } = await largeDatabase(4_999, 5_000, 4);
  const initial = await snapshot(read);
  expect(initial.requests).toBe(Math.ceil(initial.frames.size / MOBILE_DATABASE_MAX_LIMIT));
  expect(initial.requests).toBe(21);
  const update = app.db.$client.prepare("UPDATE pages SET title = ? WHERE id = 'a1'");
  let page = initial.page;
  let deltaBytes = 0;
  for (let i = 0; i < 16; i++) {
    update.run(`edit ${i}`);
    page = await next(read, page);
    expect(page.changes).toHaveLength(1);
    expect(page).not.toHaveProperty("replace");
    expect(page.more).toBe(false);
    deltaBytes = Buffer.byteLength(JSON.stringify(page.changes[0])) + 1;
  }
  expect(checkpointStats()).toMatchObject({ n: 17 });
  expect(checkpointStats().max).toBeLessThan(1_024);
  expect(responsePage(await (await newReader())("projection", { ...selector, limit: "1" })).more).toBe(true);
  if (process.env.NIBLOFT_S09_COST === "1")
    console.log({ snapshotRequests: initial.requests, snapshotWireBytes: initial.framesBytes, deltaBytes, checkpoint: checkpointStats() });
}, 45_000);

it("caps one device's unfinished projections while a second device stays served", async () => {
  const { read, owner, newReader } = await largeDatabase(4_999, 5_000, 4);
  const codes: number[] = [];
  for (let i = 0; i < 16; i++) codes.push((await read("projection", selector)).statusCode);
  expect(codes[0]).toBe(200);
  expect(codes).toContain(429);
  const otherSession = await newReader();
  const second = await otherSession("projection", selector);
  expect(second.statusCode, second.body).toBe(200);
  const thirdSession = await newReader();
  const more = [];
  for (const device of [otherSession, thirdSession]) {
    for (let i = 0; i < 2; i++) more.push((await device("projection", selector)).statusCode);
  }
  expect(more).toContain(429);
  const viewer = await inviteUser(app, owner, { name: "Reader", email: "byte-share@example.test", password: "fixture-password" });
  app.db
    .insert(workspaceMembers)
    .values({ workspaceId: "s", userId: await viewer.id(), role: "viewer" })
    .run();
  expect((await (await newReader(viewer))("projection", selector)).statusCode).toBe(200);
  if (process.env.NIBLOFT_S09_COST === "1") console.log({ firstDevice: codes, secondDevice: second.statusCode });
}, 45_000);

it("evicts completed batches before refusing new ones and retains each device's own checkpoints", async () => {
  const { read, newReader } = await largeDatabase(2, 1, 1);
  const first = responsePage(await read("projection", { ...selector, limit: "1" }));
  let idle = first;
  while (idle.more) idle = responsePage(await read("projection", selector, idle.cursor));
  for (let device = 0; device < 5; device++) {
    const active = await newReader();
    for (let i = 0; i < 17; i++) responsePage(await active("projection", { ...selector, rowId: "a1" }));
  }
  expect(checkpointStats().n).toBe(86);
  expect((await read("projection", selector, first.cursor)).json()).toMatchObject({ reason: "projection_unavailable" });
  expect(await next(read, idle)).toMatchObject({ cursor: idle.cursor, changes: [] });
  app.db.$client.prepare("UPDATE pages SET title = 'Evicted baseline updated' WHERE id = 'a0'").run();
  const recovered = await next(read, idle);
  expect(recovered.replace).toBeUndefined();
  expect(recovered.changes.map((c) => c.key)).toEqual(['["row","a0"]']);
}, 30_000);

it("sends no rows for clock-only changes and excludes transitive clock values from changed-frame digests", async () => {
  const { read } = await largeDatabase(200, 200, 1, true);
  const initial = await snapshot(read);
  const sourceRow = initial.frames.get('["row","a1"]') as Extract<MobileDatabaseFrame, { type: "row" }>;
  for (const id of ["a-f", "a-related-clock", "a-roll-clock", "a-local-clock"]) expect(sourceRow.computed[id]?.clock).toBe(true);
  vi.setSystemTime(new Date(+instant + 1_100));
  for (let i = 0; i < 26; i++) expect(await next(read, initial.page)).toMatchObject({ changes: [], cursor: initial.page.cursor });
  expect(checkpointStats().n).toBe(1);
  app.db.$client.prepare("UPDATE pages SET title = 'One real edit' WHERE id = 'a1'").run();
  const delta = await next(read, initial.page);
  expect(delta.changes.map((change) => change.key)).toEqual(['["row","a1"]']);
  const updated = delta.changes[0];
  if (updated?.op !== "upsert" || updated.frame.type !== "row") throw new Error("Missing row update");
  expect(updated.frame.computed["a-f"]?.value).not.toEqual(sourceRow.computed["a-f"]?.value);
}, 30_000);

it("sends only affected predecessor links for real row moves and a duplicate", async () => {
  const { read, owner } = await largeDatabase(1_000, 10, 1);
  const before = await snapshot(read);
  let page = before.page;
  async function checkOrder() {
    const browser = await owner.get("/api/databases/A");
    expect(browser.statusCode, browser.body).toBe(200);
    expect(mobileDatabaseRows(before.frames.values()).map((f) => f.row.id)).toEqual(browser.json().database.rows.map((r: { id: string }) => r.id));
  }
  for (const [id, after] of [
    ["a999", null],
    ["a999", "a0"],
    ["a500", "a998"],
  ] as const) {
    const move = await owner.post(`/api/databases/A/rows/${id}/move`, { after });
    expect(move.statusCode, move.body).toBe(200);
    page = await next(read, page);
    expect(page.changes.length).toBeGreaterThan(0);
    expect(page.changes.length).toBeLessThanOrEqual(3);
    applyPage(before.frames, page);
    await checkOrder();
  }
  const duplicate = await owner.post("/api/databases/A/rows/a1/duplicate");
  expect(duplicate.statusCode, duplicate.body).toBe(200);
  page = await next(read, page);
  expect(page.changes).toHaveLength(2);
  expect(page.changes.map((c) => c.key)).toContain(JSON.stringify(["row", duplicate.json().row.id]));
  applyPage(before.frames, page);
  await checkOrder();
}, 30_000);

it("checks revisions before building an empty poll and rebuilds on source, dependency and person changes", async () => {
  const { read, ownerId } = await largeDatabase(4_999, 5_000, 4);
  app.db.insert(databaseProperties).values({ id: "owner", databaseId: "A", name: "Owner", type: "person", position: 7 }).run();
  app.db.$client.prepare("UPDATE pages SET props = json_set(props, '$.owner', json(?)) WHERE id = 'a0'").run(JSON.stringify([ownerId]));
  const initial = await snapshot(read);
  const prepared = vi.spyOn(app.db.$client, "prepare");
  const count = () => prepared.mock.calls.filter(([query]) => query.startsWith('select "id", "page_type"')).length;
  const start = performance.now();
  let elapsed = 0;
  for (let i = 0; i < 30; i++) {
    expect(await next(read, initial.page)).toMatchObject({ changes: [], cursor: initial.page.cursor });
    if (i === 0) elapsed = performance.now() - start;
  }
  expect(count()).toBe(0);
  expect(checkpointStats().n).toBe(1);
  app.db.$client.prepare("UPDATE pages SET props = json_set(props, '$.b-n', 999) WHERE id = 'b7'").run();
  const dependency = await next(read, initial.page);
  expect(dependency.changes).toContainEqual(expect.objectContaining({ key: '["relatedRow","B","b7"]' }));
  expect(count()).toBeGreaterThan(0);
  app.db.$client.prepare("UPDATE users SET name = 'New owner name' WHERE id = ?").run(ownerId);
  const person = await next(read, dependency);
  expect(person.changes).toContainEqual(expect.objectContaining({ frame: { type: "person", id: ownerId, name: "New owner name" } }));
  app.db.$client.prepare("UPDATE pages SET title = 'Updated source' WHERE id = 'a0'").run();
  expect((await next(read, person)).changes.map((change) => change.key)).toEqual(['["row","a0"]']);
  if (process.env.NIBLOFT_S09_COST === "1") console.log({ firstEmptyPollMs: elapsed.toFixed(2), emptyPollBuilds: 0 });
}, 45_000);

it("caps four sessions of one account and recovers abandoned snapshots after one minute", async () => {
  const { owner, read, newReader } = await largeDatabase(3, 1, 1);
  let held = 0;
  let first: MobileDatabasePage | undefined;
  for (const device of [read, await newReader(), await newReader(), await newReader()]) {
    for (let i = 0; i < 16; i++) {
      const result = await device("projection", { ...selector, limit: "1" });
      if (result.statusCode === 200) {
        first ??= responsePage(result);
        held++;
      } else {
        expect(result.statusCode).toBe(429);
        expect(Number(result.headers["retry-after"])).toBeLessThanOrEqual(60);
      }
    }
  }
  expect(held).toBe(24);
  const viewer = await inviteUser(app, owner, { name: "Other", email: "other-account@example.test", password: "fixture-password" });
  app.db
    .insert(pagePermissions)
    .values({ pageId: "A", userId: await viewer.id(), role: "viewer" })
    .run();
  expect((await (await newReader(viewer))("projection", selector)).statusCode).toBe(200);
  expect((await read("projection", { ...selector, limit: "1" })).statusCode).toBe(429);
  vi.setSystemTime(+instant + 61_000);
  const abandoned = await read("projection", selector, first!.cursor);
  expect(abandoned.statusCode).toBe(409);
  expect(abandoned.json()).toMatchObject({ reason: "projection_unavailable" });
  expect((await read("projection", selector)).statusCode).toBe(200);
}, 30_000);

it("keeps all twenty device deltas incremental through two rounds of cache pressure", async () => {
  const { newReader } = await largeDatabase(4_999, 5_000, 1);
  const devices = [];
  for (let i = 0; i < 20; i++) {
    const read = await newReader();
    const replica = await snapshot(read);
    devices.push({ read, page: replica.page });
  }
  const update = app.db.$client.prepare("UPDATE pages SET title = ? WHERE id = 'a1'");
  for (let round = 0; round < 2; round++) {
    // This account exceeds its completed-batch share while all applied cursors stay indexed.
    for (let i = 0; i < 6; i++) responsePage(await devices[0]!.read("projection", { ...selector, rowId: "a0" }));
    const replay = await devices[1]!.read("projection", selector, devices[1]!.page.cursor);
    expect(replay.statusCode).toBe(409);
    expect(replay.json()).toMatchObject({ reason: "projection_unavailable" });
    update.run(`round ${round}`);
    for (const device of devices) {
      device.page = await next(device.read, device.page);
      expect(device.page.replace).toBeUndefined();
      expect(device.page.changes.map((c) => c.key)).toEqual(['["row","a1"]']);
    }
  }
}, 90_000);

it("keeps five large selections on one device incremental when a related row changes", async () => {
  const { read } = await largeDatabase(4_999, 5_000, 1);
  const ids = ["A", "A2", "A3", "A4", "A5"];
  const sql = app.db.$client;
  sql.transaction(() => {
    for (const id of ids.slice(1)) {
      sql
        .prepare("INSERT INTO pages (id, workspace_id, title, kind, created_at, updated_at) VALUES (?, 's', ?, 'database', ?, ?)")
        .run(id, id, +instant, +instant);
      sql
        .prepare("INSERT INTO database_properties (id, database_id, type, name, config, position) VALUES (?, ?, 'relation', 'Links', ?, 0)")
        .run(`${id}-relation`, id, JSON.stringify({ databaseId: "B" }));
      sql
        .prepare(
          `INSERT INTO pages (id, parent_id, workspace_id, title, kind, props, position, created_at, updated_at)
        SELECT ? || p.id, ?, workspace_id, p.title, 'row', json_object(?, json_extract(p.props, '$."a-r"')), position, created_at, updated_at
        FROM pages p WHERE p.parent_id = 'A'`,
        )
        .run(id, id, `${id}-relation`);
    }
  })();
  const states = new Map<string, MobileDatabasePage>();
  for (const databaseId of ids) states.set(databaseId, (await snapshot(read, { databaseId })).page);
  for (let round = 0; round < 2; round++) {
    sql.prepare("UPDATE pages SET title = ? WHERE id = 'b1'").run(`target edit ${round}`);
    for (const databaseId of ids) {
      const page = await next(read, states.get(databaseId)!, { databaseId });
      expect(page.replace).toBeUndefined();
      expect(page.changes.map((c) => c.key)).toEqual(['["relatedRow","B","b1"]']);
      states.set(databaseId, page);
    }
  }
}, 60_000);

it("keeps a quiet cursor incremental beyond the completed response cache lifetime", async () => {
  const { owner } = await largeDatabase(4_999, 5_000, 1);
  const anon = new Client(app);
  let tokens = await signInDevice(anon, owner);
  let read = deviceDatabase(app, bearer(tokens.access_token));
  const { page: baseline, beforeLast } = await snapshot(read);
  for (let minute = 1; minute <= 16; minute++) {
    vi.setSystemTime(+instant + minute * 60_000);
    if (minute % 4 === 0) {
      const refreshed = await anon.post("/api/oauth/token", {
        grant_type: "refresh_token",
        client_id: MOBILE_CLIENT_ID,
        refresh_token: tokens.refresh_token,
        refresh_request_id: newToken(),
      });
      expect(refreshed.statusCode, refreshed.body).toBe(200);
      tokens = refreshed.json();
      read = deviceDatabase(app, bearer(tokens.access_token));
    }
    expect(await next(read, baseline)).toMatchObject({ changes: [], cursor: baseline.cursor });
  }
  expect(responsePage(await read("projection", selector, beforeLast!)).cursor).toEqual(baseline.cursor);
  app.db.$client.prepare("UPDATE pages SET title = 'after quiet' WHERE id = 'a1'").run();
  const page = await next(read, baseline);
  expect(page.replace).toBeUndefined();
  expect(page.changes.map((c) => c.key)).toEqual(['["row","a1"]']);
}, 45_000);

it("writes the durable frame index once at completion, then only for changed and removed keys", async () => {
  const { read } = await largeDatabase(4_999, 5_000, 4);
  const sql = app.db.$client;
  sql.exec(`CREATE TEMP TABLE index_write_probe (action TEXT, bytes INTEGER);
    CREATE TEMP TRIGGER index_probe_insert AFTER INSERT ON mobile_database_index_frames BEGIN
      INSERT INTO index_write_probe VALUES ('insert', length(new.session_id) + length(new.selection) + length(new.frame_key) + length(new.digest) + coalesce(length(new.row_id), 0) + coalesce(length(new.parent_id), 0));
    END;
    CREATE TEMP TRIGGER index_probe_update AFTER UPDATE ON mobile_database_index_frames BEGIN
      INSERT INTO index_write_probe VALUES ('update', length(new.session_id) + length(new.selection) + length(new.frame_key) + length(new.digest) + coalesce(length(new.row_id), 0) + coalesce(length(new.parent_id), 0));
    END;
    CREATE TEMP TRIGGER index_probe_delete AFTER DELETE ON mobile_database_index_frames BEGIN
      INSERT INTO index_write_probe VALUES ('delete', 0);
    END;`);
  const summary = sql.prepare<[], { action: string; frames: number; bytes: number }>(
    "SELECT action, count(*) AS frames, sum(bytes) AS bytes FROM index_write_probe GROUP BY action",
  );
  const clear = sql.prepare("DELETE FROM index_write_probe");
  const first = responsePage(await read("projection", { ...selector, limit: "1" }));
  expect(first.more).toBe(true);
  expect(summary.all()).toEqual([]);
  const initial = await snapshot(read);
  const snapshotWrites = summary.all();
  expect(snapshotWrites).toEqual([{ action: "insert", frames: initial.frames.size, bytes: expect.any(Number) }]);
  clear.run();
  expect((await next(read, initial.page)).changes).toEqual([]);
  expect(summary.all()).toEqual([]);
  sql.prepare("UPDATE pages SET title = 'one durable write' WHERE id = 'a1'").run();
  const page = await next(read, initial.page);
  expect(page.changes).toHaveLength(1);
  const deltaWrites = summary.all();
  expect(deltaWrites).toEqual([{ action: "update", frames: 1, bytes: expect.any(Number) }]);
  clear.run();
  sql.prepare("UPDATE pages SET deleted_at = ? WHERE id = 'a1'").run(+instant);
  expect((await next(read, page)).changes).toEqual(expect.arrayContaining([{ op: "remove", key: '["row","a1"]' }]));
  expect(summary.all()).toEqual([
    { action: "delete", frames: 1, bytes: 0 },
    { action: "update", frames: 1, bytes: expect.any(Number) },
  ]);
  if (process.env.NIBLOFT_S09_COST === "1") console.log({ snapshotWrites, deltaWrites });
}, 45_000);

it("recomputes when only the plugin revision changes", async () => {
  const { read } = await largeDatabase(3, 1, 1);
  const initial = await snapshot(read);
  const prepared = vi.spyOn(app.db.$client, "prepare");
  app.db.$client.prepare("INSERT INTO plugins (id, enabled, settings, updated_at) VALUES ('test-plugin', 1, '{}', ?)").run(+instant);
  expect((await next(read, initial.page)).changes).toEqual([]);
  expect(prepared.mock.calls.some(([sql]) => sql.startsWith('select "id", "page_type"'))).toBe(true);
});

it("recomputes when only the caller's locale changes", async () => {
  const { read, owner } = await largeDatabase(3, 1, 1);
  const initial = await snapshot(read);
  expect(initial.page.locale).toBe("fr");
  const updated = await owner.patch("/api/auth/me", { locale: "en" });
  expect(updated.statusCode, updated.body).toBe(200);
  const prepared = vi.spyOn(app.db.$client, "prepare");
  expect((await next(read, initial.page)).locale).toBe("en");
  expect(prepared.mock.calls.some(([sql]) => sql.startsWith('select "id", "page_type"'))).toBe(true);
});

it("recomputes when only the evaluator time zone changes", async () => {
  const { read } = await largeDatabase(3, 1, 1);
  const original = process.env.TZ;
  try {
    process.env.TZ = "Etc/UTC";
    const initial = await snapshot(read);
    process.env.TZ = "America/New_York";
    const prepared = vi.spyOn(app.db.$client, "prepare");
    expect((await next(read, initial.page)).timeZone).toBe("America/New_York");
    expect(prepared.mock.calls.some(([sql]) => sql.startsWith('select "id", "page_type"'))).toBe(true);
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

it("updates a clock-dependent rollup after its related input changes and resolves names per relation", async () => {
  const { read } = await largeDatabase(3, 3, 1);
  const sql = app.db.$client;
  sql.prepare("INSERT INTO pages (id, workspace_id, title, kind, created_at, updated_at) VALUES ('C', 's', 'C', 'database', ?, ?)").run(+instant, +instant);
  sql
    .prepare(
      "INSERT INTO pages (id, parent_id, workspace_id, title, kind, props, created_at, updated_at) VALUES ('c0', 'C', 's', 'C row', 'row', '{\"c-n\":14}', ?, ?)",
    )
    .run(+instant, +instant);
  const insert = sql.prepare("INSERT INTO database_properties (id, database_id, type, name, config, position) VALUES (?, ?, ?, ?, ?, 9)");
  for (const [id, db, type, name, config] of [
    ["b-k", "B", "number", "K", {}],
    ["b-clock", "B", "formula", "Due", { expression: 'dateAdd(today(), prop("K"), "days")' }],
    ["c-n", "C", "number", "Due", {}],
    ["a-rel-c", "A", "relation", "C links", { databaseId: "C" }],
    ["a-c-lookup", "A", "formula", "C lookup", { expression: 'map(prop("C links"), current.prop("Due"))' }],
    ["a-b-lookup", "A", "formula", "B lookup", { expression: 'map(prop("Links"), current.prop("Due"))' }],
    ["a-due", "A", "rollup", "Due roll", { relationPropertyId: "a-r", targetPropertyId: "b-clock", rollupFunction: "show_original" }],
  ] as const)
    insert.run(id, db, type, name, JSON.stringify(config));
  sql.prepare(`UPDATE pages SET props = json_set(props, '$."a-rel-c"', json('["c0"]')) WHERE id = 'a0'`).run();
  sql.prepare(`UPDATE pages SET props = json_set(props, '$."b-k"', 1) WHERE parent_id = 'B'`).run();
  const baseline = await snapshot(read);
  const row = () => mobileDatabaseRows(baseline.frames.values()).find((f) => f.row.id === "a0")!;
  expect(row().computed["a-c-lookup"]).toEqual({ value: { kind: "list", value: ["14"] } });
  expect(row().computed["a-b-lookup"]?.clock).toBe(true);
  expect(row().computed["a-due"]?.clock).toBe(true);
  const old = row().computed["a-due"]?.value;
  vi.setSystemTime(+instant + 1100);
  sql.prepare(`UPDATE pages SET props = json_set(props, '$."b-k"', 40) WHERE id = 'b0'`).run();
  const page = await next(read, baseline.page);
  expect(page.changes.map((c) => c.key)).toEqual(['["relatedRow","B","b0"]', '["row","a0"]']);
  applyPage(baseline.frames, page);
  expect(row().computed["a-due"]?.value).not.toEqual(old);
  const fresh = await snapshot(read);
  expect(row().computed).toEqual(mobileDatabaseRows(fresh.frames.values())[0]?.computed);
});


it("keeps all row-order edits under four frames and 4 KiB on a UUID database", async () => {
  const { read, owner, rowId } = await largeDatabase(4_999, 10, 1, false, true);
  const state = await snapshot(read);
  let page = state.page;
  const measured: Record<string, { rows: number; bytes: number; frameBytes: number }> = {};
  async function measure(label: string) {
    const response = await read("changes", selector, page.cursor);
    page = responsePage(response);
    expect(page.replace).toBeUndefined();
    expect(page.more).toBe(false);
    const rows = page.changes.filter((c) => c.key.startsWith('["row",')).length;
    const bytes = Buffer.byteLength(response.body);
    expect(page.changes.length).toBeGreaterThan(0);
    expect(rows).toBeLessThanOrEqual(4);
    expect(bytes).toBeLessThan(4_000);
    measured[label] = { rows, bytes, frameBytes: page.changes.reduce((size, change) => size + Buffer.byteLength(JSON.stringify(change)) + 1, 0) };
    applyPage(state.frames, page);
    const browser = await owner.get("/api/databases/A");
    expect(browser.statusCode, browser.body).toBe(200);
    expect(mobileDatabaseRows(state.frames.values()).map((f) => f.row.id))
      .toEqual(browser.json().database.rows.map((r: { id: string }) => r.id));
  }
  const created = await owner.post("/api/databases/A/rows", {});
  expect(created.statusCode, created.body).toBe(200);
  await measure("insert");
  expect((await owner.post("/api/databases/A/rows/delete", { ids: [rowId(10)] })).statusCode).toBe(200);
  await measure("trash");
  expect((await owner.post(`/api/pages/${rowId(10)}/restore`)).statusCode).toBe(200);
  await measure("restore");
  expect((await owner.post(`/api/databases/A/rows/${rowId(4_998)}/move`, { after: null })).statusCode).toBe(200);
  await measure("move");
  expect((await owner.post("/api/databases/A/rows/delete", { ids: [created.json().row.id] })).statusCode).toBe(200);
  await measure("trim");
  expect((await owner.post(`/api/databases/A/rows/${rowId(1)}/duplicate`)).statusCode).toBe(200);
  await measure("duplicate");
  if (process.env.NIBLOFT_S09_COST === "1") console.log({ rowOrder: measured });
}, 45_000);

it.each([true, false])("reads the projection only once on a large delta with clock formulas %s", async (clock) => {
  const { read } = await largeDatabase(4_999, 5_000, 1, clock);
  let page = (await snapshot(read)).page;
  const prepared = vi.spyOn(app.db.$client, "prepare");
  const timings = [];
  for (let i = 0; i < 4; i++) {
    vi.setSystemTime(+instant + (i + 1) * 1_000);
    app.db.$client.prepare("UPDATE pages SET title = ? WHERE id = 'a1'").run(`e${i}`);
    prepared.mockClear();
    const start = performance.now();
    page = await next(read, page);
    timings.push(Math.round(performance.now() - start));
    expect(page.changes.map((c) => c.key)).toEqual(['["row","a1"]']);
    expect(prepared.mock.calls.filter(([sql]) => sql.startsWith('select "id", "page_type"'))).toHaveLength(2);
  }
  if (process.env.NIBLOFT_S09_COST === "1") console.log({ clock, largeDeltaMs: timings });
}, 45_000);

it("labels clock lookups across let, lets, nested bindings, shadowing and opaque sources", async () => {
  const { owner } = await largeDatabase(3, 3, 1, true);
  const forms = {
    "let-clock": 'let(x, prop("Links"), map(x, current.prop("B clock")))',
    "lets-clock": 'lets(x, prop("Links"), y, x, map(y, current.prop("B clock")))',
    "nested-clock": 'map(prop("Links"), let(x, current, let(y, x, y.prop("B clock"))))',
    "shadowed-clock": 'let(x, [], let(x, prop("Links"), map(x, current.prop("B clock"))))',
    "shadowed-scalar": 'let(x, prop("Links"), let(x, [1], map(x, current.prop("B clock"))))',
    "opaque-clock": 'map(split("a,b", ","), current.prop("B clock"))',
    "conditional-opaque": '(true ? prop("Links") : split("a,b", ",")).prop("D")',
    "conditional-known": '(true ? prop("Links") : []).prop("D")',
  };
  app.db.insert(databaseProperties).values(Object.entries(forms).map(([id, expression], i) => ({
    id, databaseId: "A", name: id, type: "formula", position: 11 + i, config: { expression },
  }))).run();
  const session = await reusableSession(owner);
  const result = await snapshot(session.reader());
  const row = mobileDatabaseRows(result.frames.values())[0]!;
  for (const id of ["let-clock", "lets-clock", "nested-clock", "shadowed-clock", "opaque-clock", "conditional-opaque"]) {
    expect(row.computed[id]?.clock, id).toBe(true);
  }
  expect(row.computed["shadowed-scalar"]?.clock).toBeUndefined();
  expect(row.computed["conditional-known"]?.clock).toBeUndefined();
  expect(row.computed["conditional-opaque"]?.value).toEqual(row.computed["conditional-known"]?.value);
  const later = +instant + 2 * 24 * 60 * 60_000;
  vi.setSystemTime(later);
  await session.refresh();
  expect((await next(session.reader(), result.page)).changes).toEqual([]);
  const schema = result.frames.get("schema");
  if (schema?.type !== "schema") throw new Error("Missing database schema");
  const { rows } = evaluateDatabaseRows({
    ...mobileDatabaseInputs(result.frames.values()),
    databaseId: schema.databaseId,
    properties: schema.properties,
    rows: [row.row],
    locale: result.page.locale,
    timeZone: result.page.timeZone,
    now: () => later,
    functions: () => undefined,
  });
  const browser = await owner.get("/api/databases/A");
  expect(browser.statusCode, browser.body).toBe(200);
  const current = browser.json().database.rows[0].values;
  for (const id of ["let-clock", "lets-clock", "nested-clock", "shadowed-clock"]) {
    expect(current[id]).not.toEqual(row.computed[id]!.value);
    expect(rows.get(row.row.id)?.values[id]).toEqual(current[id]);
  }
});

async function reusableSession(client: Client) {
  const anon = new Client(app);
  let tokens = await signInDevice(anon, client);
  return {
    reader: (server = app) => deviceDatabase(server, bearer(tokens.access_token)),
    async refresh() {
      const response = await anon.post("/api/oauth/token", {
        grant_type: "refresh_token", client_id: MOBILE_CLIENT_ID, refresh_token: tokens.refresh_token, refresh_request_id: newToken(),
      });
      expect(response.statusCode, response.body).toBe(200);
      tokens = response.json();
    },
  };
}

it("keeps 256 indexed selections and gives 64 round-robin polls empty deltas", async () => {
  const { owner } = await largeDatabase(256, 1, 1);
  const session = await reusableSession(owner);
  const pages = [];
  const selectors = Array.from({ length: 256 }, (_, i) => ({ ...selector, rowId: `a${i}` }));
  for (const [i, params] of selectors.entries()) {
    if (i && i % 20 === 0) {
      vi.setSystemTime(+instant + (i / 20) * 61_000);
      await session.refresh();
    }
    pages.push(responsePage(await session.reader()("projection", params)));
  }
  expect(app.db.$client.prepare("SELECT count(*) FROM mobile_database_index_heads").pluck().get()).toBe(256);
  for (let cycle = 0; cycle < 2; cycle++) {
    vi.setSystemTime(+instant + (20 + cycle) * 61_000);
    await session.refresh();
    for (let i = 0; i < 64; i++) {
      const page = await next(session.reader(), pages[i]!, selectors[i]);
      expect(page).toMatchObject({ changes: [], cursor: pages[i]!.cursor });
      expect(page.replace).toBeUndefined();
    }
  }
}, 45_000);

it("renews a quiet checkpoint once a day during 30 days of six-hour polls", async () => {
  const { owner } = await largeDatabase(2, 1, 1);
  const session = await reusableSession(owner);
  const watched = responsePage(await session.reader()("projection", { ...selector, rowId: "a0" }));
  const idle = responsePage(await session.reader()("projection", { ...selector, rowId: "a1" }));
  const sql = app.db.$client;
  sql.exec(`CREATE TEMP TABLE lease_writes (expires_at INTEGER);
    CREATE TEMP TRIGGER count_checkpoint_renewals AFTER UPDATE OF expires_at ON mobile_database_checkpoints
    BEGIN INSERT INTO lease_writes VALUES (new.expires_at); END;`);
  for (let poll = 1; poll <= 120; poll++) {
    vi.setSystemTime(+instant + poll * 6 * 60 * 60_000);
    await session.refresh();
    expect(await next(session.reader(), watched, { ...selector, rowId: "a0" })).toMatchObject({ cursor: watched.cursor, changes: [] });
  }
  expect(sql.prepare("SELECT count(*) FROM lease_writes").pluck().get()).toBe(30);
  const expired = await session.reader()("changes", { ...selector, rowId: "a1" }, idle.cursor);
  expect(expired.statusCode).toBe(409);
  expect(expired.json()).toMatchObject({ reason: "projection_unavailable" });
}, 45_000);

it("extends unfinished pages for only sixty seconds per read and ten minutes in total", async () => {
  const { owner } = await largeDatabase(5, 1, 1);
  const session = await reusableSession(owner);
  const readPage = () => session.reader()("projection", { ...selector, limit: "1" });
  const a = responsePage(await readPage());
  const b = responsePage(await readPage());
  const replay = (page: MobileDatabasePage) => session.reader()("projection", { ...selector, limit: "1" }, page.cursor);
  for (let i = 1; i < 12; i++) {
    vi.setSystemTime(+instant + i * 50_000);
    await session.refresh();
    expect((await replay(a)).statusCode).toBe(200);
    if (i === 1) expect((await replay(b)).statusCode).toBe(200);
    if (i === 3) expect((await replay(b)).json()).toMatchObject({ reason: "projection_unavailable" });
  }
  vi.setSystemTime(+instant + 600_000);
  await session.refresh();
  expect((await replay(a)).json()).toMatchObject({ reason: "projection_unavailable" });
  expect((await readPage()).statusCode).toBe(200);
});

it("keeps a fourth account served while three accounts each hold their entire batch share", async () => {
  const { owner, newReader } = await largeDatabase(4, 1, 1);
  for (let account = 0; account < 3; account++) {
    const reader = await inviteUser(app, owner, { name: `Load ${account}`, email: `load-${account}@example.test`, password: "fixture-password" });
    app.db.insert(pagePermissions).values({ pageId: "A", userId: await reader.id(), role: "viewer" }).run();
    const devices = [await newReader(reader), await newReader(reader)];
    for (let i = 0; i < 24; i++) responsePage(await devices[i < 16 ? 0 : 1]!("projection", { ...selector, limit: "1" }));
    expect((await devices[1]!("projection", { ...selector, limit: "1" })).statusCode).toBe(429);
  }
  expect((await (await newReader())("projection", selector)).statusCode).toBe(200);
}, 30_000);

it("protects persisted selections for ten minutes after a restart", async () => {
  INDEX_LIMITS.accountFrames = 2;
  const { owner } = await largeDatabase(2, 2, 1);
  const device = await reusableSession(owner);
  const old = { databaseId: "B", rowId: "b0" };
  const incoming = { databaseId: "B", rowId: "b1" };
  const existing = responsePage(await device.reader()("projection", old));

  const restartedAt = +instant + 11 * 60_000;
  vi.setSystemTime(restartedAt);
  await device.refresh();
  const restarted = await buildApp({ db: app.db, config: app.config });
  try {
    const read = () => device.reader(restarted);
    const refused = responsePage(await read()("projection", incoming));
    expect((await next(read(), refused, incoming)).replace).toBe(true);
    expect(await next(read(), existing, old)).toMatchObject({ changes: [], cursor: existing.cursor });

    vi.setSystemTime(restartedAt + 10 * 60_000);
    await device.refresh();
    const accepted = await next(read(), refused, incoming);
    expect(accepted.replace).toBe(true);
    expect(await next(read(), accepted, incoming)).toMatchObject({ changes: [], cursor: accepted.cursor });
  } finally {
    await restarted.close();
  }
});

it("does not evict a selection to make room for its own growth", async () => {
  const { owner, read } = await largeDatabase(2, 2, 1);
  const params = { databaseId: "B" };
  const baseline = await snapshot(read, params);
  INDEX_LIMITS.accountFrames = baseline.frames.size;

  vi.setSystemTime(+instant + 11 * 60_000);
  const created = await owner.post("/api/databases/B/rows", {});
  expect(created.statusCode, created.body).toBe(200);
  const grown = await snapshot(read, params);
  expect(grown.frames.size).toBe(baseline.frames.size + 1);
  expect((await next(read, grown.page, params)).replace).toBe(true);
  const head = app.db.$client.prepare("SELECT cursor_id, frame_count FROM mobile_database_index_heads").get();
  expect(head).toEqual({ cursor_id: baseline.page.cursor.position.split(".")[1], frame_count: baseline.frames.size });
});

it("charges the new frame count when an existing index grows or shrinks", async () => {
  const { owner, read } = await largeDatabase(2, 2, 1);
  const params = { databaseId: "B" };
  const rowOnly = { ...params, rowId: "b0" };
  const baseline = await snapshot(read, params);
  const count = baseline.frames.size;
  INDEX_LIMITS.accountFrames = count + 2;
  const headCount = () => app.db.$client.prepare("SELECT frame_count FROM mobile_database_index_heads").pluck().get();

  const added = await owner.post("/api/databases/B/rows", {});
  expect(added.statusCode, added.body).toBe(200);
  const grown = await next(read, baseline.page, params);
  expect(grown.replace).toBeUndefined();
  expect(headCount()).toBe(count + 1);
  const refused = responsePage(await read("projection", rowOnly));
  expect((await next(read, refused, rowOnly)).replace).toBe(true);

  const deleted = await owner.post("/api/databases/B/rows/delete", { ids: [added.json().row.id] });
  expect(deleted.statusCode, deleted.body).toBe(200);
  const shrunk = await next(read, grown, params);
  expect(shrunk.replace).toBeUndefined();
  expect(headCount()).toBe(count);
  const accepted = await next(read, refused, rowOnly);
  expect(accepted.replace).toBe(true);
  expect(await next(read, accepted, rowOnly)).toMatchObject({ changes: [], cursor: accepted.cursor });
});

it.each([
  { cap: "account", accountFrames: 4, processFrames: 16 },
  { cap: "process", accountFrames: 16, processFrames: 6 },
])("protects recently polled selections and evicts only the coldest at the $cap cap", async ({ accountFrames, processFrames }) => {
  const limits = { ...INDEX_LIMITS };
  Object.assign(INDEX_LIMITS, { accountFrames, processFrames });
  try {
    const { owner } = await largeDatabase(3, 3, 1);
    const active = await reusableSession(owner);
    const params = (i: number) => ({ databaseId: "B", rowId: `b${i}` });
    const first = responsePage(await active.reader()("projection", params(0)));
    vi.setSystemTime(+instant + 100);
    const second = responsePage(await active.reader()("projection", params(1)));
    vi.setSystemTime(+instant + 200);
    const other = await inviteUser(app, owner, { name: "Other", email: "shared-index@example.test", password: "fixture-password" });
    app.db.insert(pagePermissions).values({ pageId: "B", userId: await other.id(), role: "viewer" }).run();
    const otherDevice = await reusableSession(other);
    const otherPage = responsePage(await otherDevice.reader()("projection", params(2)));
    const refused = responsePage(await active.reader()("projection", params(2)));
    expect((await next(active.reader(), refused, params(2))).replace).toBe(true);
    expect(app.db.$client.prepare("SELECT count(*) FROM mobile_database_index_heads").pluck().get()).toBe(3);

    vi.setSystemTime(+instant + 4 * 60_000);
    await active.refresh();
    expect((await next(active.reader(), second, params(1))).changes).toEqual([]);
    vi.setSystemTime(+instant + 5 * 60_000);
    await active.refresh();
    expect((await next(active.reader(), first, params(0))).changes).toEqual([]);
    await otherDevice.refresh();
    expect((await next(otherDevice.reader(), otherPage, params(2))).changes).toEqual([]);
    vi.setSystemTime(+instant + 11 * 60_000);
    await active.refresh();
    expect((await next(active.reader(), refused, params(2))).replace).toBe(true);
    expect(app.db.$client.prepare("SELECT cursor_id FROM mobile_database_index_heads").pluck().all()).toContain(second.cursor.position.split(".")[1]);
    vi.setSystemTime(+instant + 16 * 60_000);
    await active.refresh();
    const replacement = await next(active.reader(), refused, params(2));
    expect(replacement.replace).toBe(true);
    expect((await next(active.reader(), first, params(0))).changes).toEqual([]);
    expect(app.db.$client.prepare("SELECT cursor_id FROM mobile_database_index_heads").pluck().all()).not.toContain(second.cursor.position.split(".")[1]);
    expect(app.db.$client.prepare("SELECT count(*) FROM mobile_database_index_heads").pluck().get()).toBe(3);
    await otherDevice.refresh();
    expect(await next(otherDevice.reader(), otherPage, params(2))).toMatchObject({ changes: [], cursor: otherPage.cursor });
  } finally {
    Object.assign(INDEX_LIMITS, limits);
  }
}, 30_000);
