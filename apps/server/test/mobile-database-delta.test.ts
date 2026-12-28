import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { MOBILE_CLIENT_ID, registerFormulaFunction, type MobileDatabasePage } from "@nibloft/shared";
import { seedDatabaseCost } from "../bench/mobile-database-fixture.js";
import { openDb, schema, type Db } from "../src/db/index.js";
import { pagePermissions, pages, users, workspaces } from "../src/db/schema.js";
import { withLocale } from "../src/i18n.js";
import * as frameIndex from "../src/mobile/database/frame-index.js";
import { databaseDeltaJournal } from "../src/mobile/database/revisions.js";
import { HttpError } from "../src/http.js";
import * as projection from "../src/mobile/database/projection.js";
import { createDatabaseStore } from "../src/mobile/database/store.js";
import { deviceSessions } from "../src/mobile/sessions/schema.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const instant = new Date("2026-03-08T06:30:01Z");
const selector = { databaseId: "A" };
const connections: Database.Database[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const sqlite of connections.splice(0)) sqlite.close();
});

function fixture(rows = 24, targetRows = 8, clock = false) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(instant);
  const db = openDb(":memory:");
  connections.push(db.$client);
  // SQLite's wall clock can differ between the two writes. Use the same
  // explicit sync clocks a peer would supply, including for tied rows.
  db.$client.exec("INSERT INTO sync_state (key, value) VALUES ('applying', 'differential')");
  const principals = ["owner", "reader"].map((id) => {
    const user = db
      .insert(users)
      .values({ id, name: id, email: `${id}@example.test`, passwordHash: "unused" })
      .returning()
      .get();
    db.insert(deviceSessions)
      .values({
        id,
        userId: id,
        clientId: MOBILE_CLIENT_ID,
        deviceName: id,
        platform: "ipad",
        appVersion: "1",
        createdAt: +instant,
        lastUsedAt: +instant,
        lastIp: "",
        lastUserAgent: "",
        expiresAt: Number.MAX_SAFE_INTEGER,
        absoluteExpiresAt: Number.MAX_SAFE_INTEGER,
        accessHash: id,
        accessExpiresAt: Number.MAX_SAFE_INTEGER,
      })
      .run();
    return { kind: "mobile" as const, user, sessionId: id, clientId: MOBILE_CLIENT_ID };
  });
  seedDatabaseCost(db, "owner", instant, rows, targetRows, 1, { clock });
  db.insert(workspaces).values({ id: "private", name: "Private", kind: "shared" }).run();
  db.insert(pages).values({ id: "private-db", workspaceId: "private", kind: "database", title: "Private", createdAt: instant, updatedAt: instant }).run();
  db.insert(pagePermissions).values({ pageId: "A", userId: "reader", role: "viewer" }).run();
  db.$client.prepare("UPDATE pages SET sync_clock = ?").run(+instant);
  const clone = new Database(db.$client.serialize());
  clone.pragma("foreign_keys = ON");
  connections.push(clone);
  const oracle = drizzle(clone, { schema }) as Db;
  const batchCounts = new Map<Db, number>();
  const makeStore = (db: Db, fullProjection = false) =>
    createDatabaseStore(db, "differential-secret", {
      fullProjection,
      batchId: () => {
        const count = (batchCounts.get(db) ?? 0) + 1;
        batchCounts.set(db, count);
        return String(count).padStart(22, "0");
      },
    });
  let full = makeStore(oracle, true);
  let sparse = makeStore(db);
  const restart = () => {
    full = makeStore(oracle, true);
    sparse = makeStore(db);
  };
  const project = vi.spyOn(projection, "projectDatabase");
  const mutate = (sql: string, ...args: unknown[]) => {
    for (const connection of [db.$client, clone]) connection.prepare(sql).run(...args);
    // A column's identity is random, and part of the proofs that go with a page.
    for (const { id, identity } of db.$client.prepare("SELECT property_id AS id, identity FROM mobile_database_property_versions").all() as { id: string; identity: number }[])
      clone.prepare("UPDATE mobile_database_property_versions SET identity = ? WHERE property_id = ?").run(identity, id);
  };
  let clockAt = +instant;
  const tick = () => vi.setSystemTime((clockAt += 61_000));

  type Cursor = MobileDatabasePage["cursor"];
  function read(
    device: number,
    cursor?: Cursor,
    mode: "projection" | "changes" = cursor ? "changes" : "projection",
    limit = 500,
    selection = selector as projection.DatabaseSelection,
  ) {
    project.mockClear();
    const authorize = () => principals[device]!;
    function run(store: ReturnType<typeof makeStore>) {
      try {
        return { page: store.read(authorize, selection, mode, limit, cursor) };
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return { status: error.statusCode, code: error.code, data: error.data };
      }
    }
    const result = run(sparse);
    const paths = project.mock.calls.map((call) => (call[6] ? "slice" : "full"));
    expect(JSON.stringify(result)).toBe(JSON.stringify(run(full)));
    return { ...result, paths };
  }
  function drain(device: number, cursor?: Cursor, limit = 500) {
    const mode = cursor ? "changes" : "projection";
    let result = read(device, cursor, mode, limit);
    const changes = [...(result.page?.changes ?? [])];
    while (result.page?.more) {
      result = read(device, result.page.cursor, mode, limit);
      changes.push(...(result.page?.changes ?? []));
    }
    return { ...result, changes };
  }
  return { mutate, read, drain, tick, db, restart, project };
}

it.each([7, 919, 3_107])(
  "matches every byte for replay seed %i, including the signed cursors",
  (seed) => {
    const { mutate, read, drain, tick } = fixture();
    let state = seed;
    const next = (max: number) => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state % max;
    };
    let granted = false;
    const row = () => `a${next(24)}`;
    const target = () => `b${next(8)}`;
    const sqlEdit = (field: string, value: unknown, id: string) =>
      mutate("UPDATE pages SET props = json_set(props, ?, json(?)) WHERE id = ?", '$."' + field + '"', JSON.stringify(value), id);
    const edits: (() => void)[] = [
      () => sqlEdit("a-n", next(99), row()),
      () => sqlEdit("b-n", next(99), target()),
      () => sqlEdit("a-r", [target(), target()], row()),
      // An emptied cell is left out of its row's frame, in a small change as in a full copy.
      () => sqlEdit("a-n", null, row()),
      () => sqlEdit("a-r", null, row()),
      () => mutate("UPDATE pages SET title = ? WHERE id = ?", `title ${next(9)}`, target()),
      () => mutate("UPDATE pages SET position = ? WHERE id = ?", next(25), row()),
      () => mutate("UPDATE pages SET deleted_at = ? WHERE id = ?", next(2) ? +instant : null, row()),
      () => mutate("UPDATE pages SET parent_id = ? WHERE id = ?", next(2) ? "private-db" : "A", row()),
      () => mutate("UPDATE database_views SET name = ? WHERE id = 'A-v'", `view ${next(9)}`),
      () => mutate("UPDATE database_properties SET config = ? WHERE id = 'b-d'", JSON.stringify({ expression: `prop("N") * ${2 + next(9)}` })),
      () => {
        if (granted) mutate("DELETE FROM page_permissions WHERE page_id = 'B' AND user_id = 'reader'");
        else mutate("INSERT INTO page_permissions (page_id, user_id, role) VALUES ('B', 'reader', 'viewer')");
        granted = !granted;
      },
    ];
    const heads = [drain(0, undefined, 7).page!.cursor, drain(1, undefined, 7).page!.cursor];
    const older = [...heads];
    let sawSlice = false;
    let sawReset = false;
    for (let step = 0; step < 70; step++) {
      tick();
      if (step % 11 === 0) {
        const id = `new-${step}`;
        mutate(
          "INSERT INTO pages (id, parent_id, workspace_id, kind, title, position, created_at, updated_at, sync_clock) VALUES (?, 'A', 's', 'row', ?, ?, ?, ?, ?)",
          id,
          id,
          100 + step,
          Date.now(),
          Date.now(),
          Date.now(),
        );
        if (step > 0) mutate("DELETE FROM pages WHERE id = ?", `new-${step - 11}`);
      } else {
        edits[step <= edits.length ? step - 1 : next(edits.length)]!();
      }
      for (const device of [0, 1]) {
        const from = step > 3 && next(11) === 0 ? older[device]! : heads[device]!;
        const first = read(device, from, "changes", 3);
        sawSlice ||= first.paths.includes("slice");
        sawReset ||= first.status === 409;
        if (next(3) === 0) read(device, from, "changes", 3); // Response lost.
        if (device === 1 && step % 3 === 0 && first.page?.more) continue; // Devices keep different heads.
        const last = first.page?.more ? drain(device, from, 3) : first;
        older[device] = heads[device]!;
        heads[device] = (last.page ?? drain(device, undefined, 7).page)!.cursor;
      }
    }
    expect(sawSlice).toBe(true);
    expect(sawReset).toBe(true);
  },
  180_000,
);

it("uses the slice for a source edit, rollup and formula fan-out, and a relation edit between published rows", () => {
  const { mutate, drain, read } = fixture();
  let page = drain(0).page!;
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-n\"', 91) WHERE id = 'a1'");
  let delta = read(0, page.cursor);
  expect(delta.paths).toEqual(["slice"]);
  expect(delta.page?.changes.map((c) => c.key)).toEqual(['["row","a1"]']);
  page = delta.page!;
  mutate("UPDATE pages SET props = json_set(props, '$.\"b-n\"', 92) WHERE id = 'b1'");
  delta = read(0, page.cursor);
  expect(delta.paths).toEqual(["slice"]);
  expect(delta.page?.changes.map((c) => c.key)).toEqual(['["relatedRow","B","b1"]', '["row","a1"]', '["row","a9"]', '["row","a17"]']);
  page = delta.page!;
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-r\"', json('[\"b2\"]')) WHERE id = 'a1'");
  delta = read(0, page.cursor);
  expect(delta.paths).toEqual(["slice"]);
  expect(delta.page?.changes.map((c) => c.key)).toEqual(['["row","a1"]']);
});

it.each([
  ["property definition", "UPDATE database_properties SET name = 'Amount' WHERE id = 'a-n'"],
  ["view definition", "UPDATE database_views SET name = 'Renamed' WHERE id = 'A-v'"],
  ["database title", "UPDATE pages SET title = 'Renamed' WHERE id = 'A'"],
  ["journal history was pruned", "DELETE FROM mobile_database_delta_events"],
  ["pre-upgrade head", "UPDATE mobile_database_index_heads SET delta = NULL"],
  ["people revision", "UPDATE users SET name = 'Renamed' WHERE id = 'owner'"],
  ["new related membership", "UPDATE pages SET deleted_at = 1 WHERE id = 'b1'"],
  ["order ties", "UPDATE pages SET position = 10 WHERE id = 'a1'"],
])("uses full reconciliation after %s", (_name, update) => {
  const { mutate, drain, read } = fixture();
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET title = 'intermediate edit' WHERE id = 'a1'");
  mutate(update);
  mutate("UPDATE pages SET title = 'edit' WHERE id = 'a1'");
  expect(read(0, cursor).paths.at(-1)).toBe("full");
});

it("resets a reader before projection when access to a previously visible target is revoked", () => {
  const { mutate, drain, read } = fixture();
  mutate("INSERT INTO page_permissions (page_id, user_id, role) VALUES ('B', 'reader', 'viewer')");
  const { cursor } = drain(1).page!;
  mutate("DELETE FROM page_permissions WHERE page_id = 'B' AND user_id = 'reader'");
  mutate("UPDATE pages SET title = 'private' WHERE id = 'b1'");
  expect(read(1, cursor)).toMatchObject({ status: 409, data: { reason: "grants_changed" }, paths: [] });
});

it("rechecks where indexed rows moved before returning a sparse delta to a reader", () => {
  const { mutate, drain, read } = fixture();
  const { cursor } = drain(1).page!;
  mutate("UPDATE pages SET parent_id = 'private-db', title = 'private' WHERE id = 'a1'");
  expect(read(1, cursor)).toMatchObject({ status: 409, data: { reason: "grants_changed" }, paths: [] });
});

it("does a full evaluation when a formula or related rollup depends on the clock", () => {
  const { mutate, drain, read, tick } = fixture(12, 4, true);
  const { cursor } = drain(0).page!;
  tick();
  mutate("UPDATE pages SET title = 'edit' WHERE id = 'a1'");
  expect(read(0, cursor).paths).toEqual(["full"]);
});

it("uses full evaluation for plugin functions", () => {
  const unregister = registerFormulaFunction("deltaCounter", { min: 0, max: 0, help: "", run: () => 1 });
  try {
    const { mutate, drain, read } = fixture();
    mutate("UPDATE database_properties SET config = '{\"expression\":\"deltaCounter()\"}' WHERE id = 'a-f'");
    const { cursor } = drain(0).page!;
    mutate("UPDATE pages SET title = 'edit' WHERE id = 'a1'");
    expect(read(0, cursor).paths).toEqual(["full"]);
  } finally {
    unregister();
  }
});

it("bounds the event scan and reader fan-out", () => {
  const { mutate, drain, read } = fixture(2_001, 1);
  let page = drain(0).page!;
  mutate("UPDATE pages SET title = 'target edit' WHERE id = 'b0'");
  const fanOut = read(0, page.cursor);
  expect(fanOut.paths).toEqual(["full"]);
  page = drain(0, page.cursor).page!;
  mutate(`INSERT INTO mobile_database_delta_events(database_id, row_id)
    SELECT 'A', 'a1' FROM (WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i < 4096) SELECT i FROM n)`);
  mutate("UPDATE pages SET title = 'edit' WHERE id = 'a1'");
  expect(read(0, page.cursor).paths).toEqual(["full"]);
});

it("skips delta frame lookups when the changed source rows already exceed the row budget", () => {
  const { databaseFrameIndex } = frameIndex;
  const lookups = vi.fn();
  vi.spyOn(frameIndex, "databaseFrameIndex").mockImplementation((...args) => {
    const index = databaseFrameIndex(...args);
    const { some } = index;
    return {
      ...index,
      some(key, keys) {
        lookups(key, keys.length);
        return some(key, keys);
      },
    };
  });
  const { mutate, drain, read } = fixture(2_001, 1);
  const { cursor } = drain(0).page!;
  lookups.mockClear();
  mutate("UPDATE pages SET title = 'edit' WHERE parent_id = 'A'");
  expect(read(0, cursor).paths).toEqual(["full"]);
  expect(lookups).not.toHaveBeenCalled();
});

it("preserves projection-wide input, row and wire bounds across small edits", () => {
  const { mutate, drain, read } = fixture(5_000, 1);
  const { cursor } = drain(0).page!;
  mutate("INSERT INTO pages (id, parent_id, workspace_id, kind, position) VALUES ('too-many', 'A', 's', 'row', 6000)");
  expect(read(0, cursor)).toMatchObject({ status: 413, paths: ["full"] });
  mutate("DELETE FROM pages WHERE id = 'too-many'");
  mutate("UPDATE pages SET props = json_set(props, '$.ignored', ?) WHERE id = 'a1'", "x".repeat(8 * 1024 * 1024));
  expect(read(0, cursor)).toMatchObject({ status: 413, paths: ["slice", "full"] });
});

it("reconciles an unshared target field whose formula starts reading it", () => {
  const { mutate, drain, read } = fixture();
  mutate(
    "UPDATE database_properties SET config = ? WHERE id = 'a-l'",
    JSON.stringify({
      expression: 'if(prop("N") > 50, map(prop("Links"), current.prop("Name")), [0])',
    }),
  );
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-n\"', 91) WHERE id = 'a1'");
  expect(read(0, cursor).paths).toEqual(["slice", "full"]);
});

it("reconciles nested relation labels and person fields with the full evaluator", () => {
  const { mutate, drain, read } = fixture();
  mutate(
    "INSERT INTO database_properties (id, database_id, type, name, config, position) VALUES ('b-r', 'B', 'relation', 'Nested', '{\"databaseId\":\"B\"}', 4)",
  );
  mutate("UPDATE database_properties SET config = ? WHERE id = 'a-l'", JSON.stringify({ expression: 'map(prop("Links"), current.prop("Nested"))' }));
  mutate("UPDATE pages SET props = json_set(props, '$.\"b-r\"', json('[\"b2\"]')) WHERE id = 'b1'");
  let { cursor } = drain(0).page!;
  mutate("UPDATE pages SET title = 'edit' WHERE id = 'b2'");
  expect(read(0, cursor).paths).toEqual(["full"]);
  mutate("UPDATE database_properties SET type = 'person', config = '{}' WHERE id = 'b-r'");
  ({ cursor } = drain(0).page!);
  mutate("UPDATE pages SET title = 'edit 2' WHERE id = 'a1'");
  expect(read(0, cursor).paths).toEqual(["full"]);
});

it("catches aggregate relation-reference overflow when the changed row is small", () => {
  const { mutate, drain, read } = fixture(3, 1);
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-r\"', json(?)) WHERE id = 'a0'", JSON.stringify(Array(19_998).fill("b0")));
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-r\"', json('[\"b0\",\"b0\"]')) WHERE id = 'a1'");
  expect(read(0, cursor)).toMatchObject({ status: 413, paths: ["slice", "full"] });
});

it("catches aggregate input bytes above the cap when the changed row is small", () => {
  const { mutate, drain, read } = fixture(8, 1);
  mutate("UPDATE pages SET props = json_set(props, '$.ignored', ?) WHERE id <> 'a1' AND parent_id = 'A'", "x".repeat(1_170_000));
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET props = json_set(props, '$.ignored', ?) WHERE id = 'a1'", "x".repeat(250_000));
  expect(read(0, cursor)).toMatchObject({ status: 413, paths: ["slice", "full"] });
});

it("catches aggregate serialized frame bytes above the cap before paging", () => {
  const { mutate, drain, read } = fixture(40, 1);
  mutate("UPDATE pages SET title = ? WHERE parent_id = 'A'", "a".repeat(100_000));
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET title = ? WHERE parent_id = 'A' AND position < 5", "b".repeat(145_000));
  expect(read(0, cursor)).toMatchObject({ status: 413, paths: ["slice", "full"] });
});

it("seeks directly to the chosen row IDs for both size checks and evaluation", () => {
  const { db, mutate, drain, read } = fixture();
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET title = 'edit' WHERE id = 'a1'");
  const prepare = vi.spyOn(db.$client, "prepare");
  expect(read(0, cursor).paths).toEqual(["slice"]);
  const queries = prepare.mock.calls.map(([sql]) => sql).filter((sql) => /IN \(SELECT value FROM json_each/.test(sql) && sql.includes('"props"'));
  prepare.mockRestore();
  expect(queries).toHaveLength(4);
  for (const sql of queries) {
    const plan = db.$client
      .prepare<unknown[], { detail: string }>("EXPLAIN QUERY PLAN " + sql)
      .all(...Array((sql.match(/\?/g) ?? []).length).fill("[]"))
      .map(({ detail }) => detail);
    expect(plan).toContain("SEARCH pages USING INDEX sqlite_autoindex_pages_1 (id=?)");
    expect(plan.some((detail) => detail.includes("parent_id=?"))).toBe(false);
  }
});

it("uses the slice for a source reorder and repairs the predecessors next to the moved row", () => {
  const { mutate, drain, read } = fixture();
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET position = -1 WHERE id = 'a1'");
  const delta = read(0, cursor);
  expect(delta.paths).toEqual(["slice"]);
  expect(delta.page?.changes.map((c) => c.key)).toEqual(['["row","a1"]', '["row","a0"]', '["row","a2"]']);
});

it("keeps denied target values and names out of a source slice", () => {
  const { mutate, drain, read } = fixture();
  mutate("INSERT INTO page_permissions (page_id, user_id, role) VALUES ('B', 'reader', 'viewer')");
  mutate("INSERT INTO pages (id, parent_id, workspace_id, title, kind) VALUES ('private-row', 'private-db', 'private', 'private title', 'row')");
  mutate(
    "INSERT INTO database_properties (id, database_id, type, name, config, position) VALUES ('private-ref', 'A', 'relation', 'Private', '{\"databaseId\":\"private-db\"}', 7)",
  );
  mutate("UPDATE pages SET props = json_set(props, '$.\"private-ref\"', json('[\"private-row\"]')) WHERE id = 'a1'");
  const { cursor } = drain(1).page!;
  mutate("UPDATE pages SET title = 'never sent' WHERE id = 'private-row'");
  mutate("UPDATE pages SET title = 'visible edit' WHERE id = 'a1'");
  const delta = read(1, cursor);
  expect(delta.paths).toEqual(["slice"]);
  expect(delta.page?.changes.map((c) => c.key)).toEqual(['["row","a1"]']);
  expect(JSON.stringify(delta.page)).not.toContain("never sent");
  expect(JSON.stringify(delta.page)).not.toContain("private-row");
});

it("reconciles a newly published related row and a related row whose last reader unlinks it", () => {
  const { mutate, drain, read } = fixture(8, 9);
  let page = drain(0).page!;
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-r\"', json('[\"b1\",\"b8\"]')) WHERE id = 'a1'");
  let delta = read(0, page.cursor);
  expect(delta.paths).toEqual(["slice", "full"]);
  expect(delta.page?.changes).toContainEqual(expect.objectContaining({ key: '["relatedRow","B","b8"]' }));
  page = delta.page!;
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-r\"', json('[\"b1\"]')) WHERE id = 'a1'");
  delta = read(0, page.cursor);
  expect(delta.paths).toEqual(["slice", "full"]);
  expect(delta.page?.changes).toContainEqual({ op: "remove", key: '["relatedRow","B","b8"]' });
});

it("reconciles when the plugin revision or evaluator environment changes", () => {
  const { mutate, drain, read } = fixture();
  let page = drain(0).page!;
  mutate("INSERT INTO plugins (id, updated_at) VALUES ('delta-fixture', ?)", +instant);
  mutate("UPDATE pages SET title = 'edit' WHERE id = 'a1'");
  const updated = read(0, page.cursor);
  expect(updated.paths).toEqual(["full"]);
  page = updated.page!;
  const original = process.env.TZ;
  try {
    process.env.TZ = page.timeZone === "UTC" ? "Europe/Amsterdam" : "UTC";
    mutate("UPDATE pages SET title = 'second edit' WHERE id = 'a1'");
    expect(read(0, page.cursor).paths).toEqual(["full"]);
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

it("bounds both forward link enumeration and duplicated reverse readers", () => {
  {
    const { mutate, drain, read } = fixture(2, 2_100);
    mutate(
      "UPDATE pages SET props = json_set(props, '$.\"a-r\"', json(?)) WHERE parent_id = 'A'",
      JSON.stringify(Array.from({ length: 2_100 }, (_, i) => `b${i}`)),
    );
    const { cursor } = drain(0).page!;
    mutate("UPDATE pages SET title = 'edit' WHERE parent_id = 'A'");
    expect(read(0, cursor).paths).toEqual(["full"]);
  }
  {
    const { mutate, drain, read } = fixture(1_400, 3);
    mutate('UPDATE pages SET props = json_set(props, \'$."a-r"\', json(\'["b0","b1","b2"]\')) WHERE parent_id = \'A\'');
    const { cursor } = drain(0).page!;
    mutate("UPDATE pages SET title = 'edit' WHERE parent_id = 'B'");
    expect(read(0, cursor).paths).toEqual(["full"]);
  }
});

it("uses full reconciliation when exactly 4,097 reverse links lead to fewer than 2,000 readers", () => {
  const { mutate, drain, read } = fixture(64, 65);
  mutate(
    "UPDATE pages SET props = json_set(props, '$.\"a-r\"', json(?)) WHERE parent_id = 'A' AND id <> 'a63'",
    JSON.stringify(Array.from({ length: 65 }, (_, i) => `b${i}`)),
  );
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-r\"', json('[\"b0\",\"b1\"]')) WHERE id = 'a63'");
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET title = 'target edit' WHERE parent_id = 'B'");
  expect(read(0, cursor).paths).toEqual(["full"]);
});

it("reconciles if the reverse index cannot account for the evaluator's visible links", () => {
  const { mutate, drain, read } = fixture();
  const { cursor } = drain(0).page!;
  mutate("DELETE FROM mobile_database_delta_links WHERE row_id = 'a1'");
  // Keep the materialized count consistent to exercise the forward-input check separately.
  mutate("UPDATE mobile_database_delta_link_counts SET members = members - 1 WHERE database_id = 'A' AND target_id = 'b1'");
  mutate("UPDATE pages SET title = 'edit' WHERE id = 'a1'");
  expect(read(0, cursor).paths).toEqual(["slice", "full"]);
});

it("uses full reconciliation for related rows tied in projection order", () => {
  const { mutate, drain, read } = fixture();
  mutate("UPDATE pages SET position = 1 WHERE id = 'b0'");
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET title = 'edit' WHERE id IN ('b0', 'b1')");
  expect(read(0, cursor).paths).toEqual(["full"]);
});

it("reconciles self-relations when one edited row is both a source and an input", () => {
  const { mutate, drain, read } = fixture();
  mutate("UPDATE database_properties SET config = '{\"databaseId\":\"A\"}' WHERE id = 'a-r'");
  mutate('UPDATE database_properties SET config = \'{"relationPropertyId":"a-r","targetPropertyId":"a-n","rollupFunction":"sum"}\' WHERE id = \'a-sum\'');
  mutate("UPDATE database_properties SET config = ? WHERE id = 'a-l'", JSON.stringify({ expression: 'map(prop("Links"), current.prop("N"))' }));
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-r\"', json_array('a' || (position % 8))) WHERE parent_id = 'A'");
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-n\"', 88) WHERE id = 'a1'");
  const delta = read(0, cursor);
  expect(delta.paths).toEqual(["slice"]);
  expect(delta.page?.changes.map((c) => c.key)).toEqual(['["relatedRow","A","a1"]', '["row","a1"]', '["row","a9"]', '["row","a17"]']);
});

it("rechecks moves for a paged slice superseded by a fresh snapshot", () => {
  const { mutate, drain, read } = fixture();
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET title = 'edit' WHERE id IN ('a1', 'a2')");
  const pending = read(0, cursor, "changes", 1);
  expect(pending.paths).toEqual(["slice"]);
  expect(pending.page?.more).toBe(true);
  drain(0);
  mutate("UPDATE pages SET title = 'private', parent_id = 'private-db' WHERE id = 'a4'");
  expect(read(0, pending.page!.cursor)).toMatchObject({ status: 409, data: { reason: "grants_changed" } });
});

it("advances both journal anchors after every empty delta", () => {
  const { db, drain, mutate, read, tick } = fixture();
  const { cursor } = drain(0).page!;
  const journal = databaseDeltaJournal(db.$client);
  const head = db.$client.prepare<[], string>("SELECT delta FROM mobile_database_index_heads").pluck();
  const saved = db.$client.prepare<[], string>("SELECT payload FROM mobile_database_checkpoints").pluck();
  for (let i = 0; i < 30; i++) {
    tick();
    const before = journal.high();
    mutate("UPDATE pages SET props = json_set(props, '$.invisible', ?) WHERE id = 'b1'", i);
    expect(journal.since(before, ["A", "B"])).toHaveLength(1);
    expect(read(0, cursor)).toMatchObject({ page: { changes: [], cursor }, paths: ["slice"] });
    expect(JSON.parse(head.get()!).journal).toBe(journal.high());
    expect(JSON.parse(saved.get()!).journal).toBe(journal.high());
  }
});

it("populates legacy frame and head metadata on the first empty poll", () => {
  const { db, drain, mutate, read, restart } = fixture();
  const { cursor } = drain(0).page!;
  mutate("UPDATE mobile_database_checkpoints SET payload = json_remove(payload, '$.journal')");
  mutate("UPDATE mobile_database_index_heads SET delta = NULL");
  mutate("UPDATE mobile_database_index_frames SET delta = NULL, after_id = NULL");
  restart();
  expect(read(0, cursor)).toMatchObject({ page: { changes: [], cursor }, paths: ["full"] });
  expect(db.$client.prepare("SELECT count(*) FROM mobile_database_index_frames WHERE delta IS NULL").pluck().get()).toBe(0);
  mutate("UPDATE pages SET title = 'edit' WHERE id = 'a1'");
  expect(read(0, cursor).paths).toEqual(["slice"]);
});

it("falls back when one of several reverse readers is missing", () => {
  const { drain, mutate, read } = fixture();
  const { cursor } = drain(0).page!;
  mutate("DELETE FROM mobile_database_delta_links WHERE row_id = 'a9'");
  mutate("UPDATE pages SET props = json_set(props, '$.\"b-n\"', 777) WHERE id = 'b1'");
  const delta = read(0, cursor);
  expect(delta.paths).toEqual(["full"]);
  expect(delta.page?.changes.map((change) => change.key)).toContain('["row","a9"]');
});

it("resets when an indexed related row moves into an unreadable database", () => {
  const { drain, mutate, read } = fixture();
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET parent_id = 'private-db' WHERE id = 'b1'");
  expect(read(0, cursor)).toMatchObject({ status: 409, data: { reason: "grants_changed" }, paths: [] });
});

it("includes other readers of a newly linked target on a 5,000-row source", () => {
  const { drain, mutate, read } = fixture(5_000, 8);
  mutate(
    "UPDATE database_properties SET config = ? WHERE id = 'a-l'",
    JSON.stringify({
      expression: 'if(prop("N") == 2, map(prop("Links"), current.prop("D")), [])',
    }),
  );
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-r\"', json('[\"b1\",\"b2\"]')) WHERE id = 'a1'");
  expect(read(0, cursor).paths).toEqual(["slice"]);
});

it("rejects a slice that becomes unbounded on a related ordering tie", () => {
  const { drain, mutate, read } = fixture();
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-r\"', json('[\"b0\",\"b1\"]')) WHERE id = 'a1'");
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET position = 0 WHERE id = 'b1'");
  expect(read(0, cursor).paths).toEqual(["slice", "full"]);
});

it("rejects a slice with a plugin function in the related database", () => {
  const unregister = registerFormulaFunction("relatedDeltaPlugin", { min: 0, max: 0, help: "", run: () => 1 });
  try {
    const { drain, mutate, read } = fixture();
    mutate("UPDATE database_properties SET config = ? WHERE id = 'b-d'", JSON.stringify({ expression: "relatedDeltaPlugin()" }));
    const { cursor } = drain(0).page!;
    mutate("UPDATE pages SET title = 'edit' WHERE id = 'a1'");
    expect(read(0, cursor).paths).toEqual(["full"]);
  } finally {
    unregister();
  }
});

it("rejects a slice with a people column in the source database", () => {
  const { drain, mutate, read } = fixture();
  mutate("INSERT INTO database_properties (id, database_id, type, name, config, position) VALUES ('people', 'A', 'person', 'People', '{}', 9)");
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET title = 'edit' WHERE id = 'a1'");
  expect(read(0, cursor).paths).toEqual(["full"]);
});

it("keeps a one-row selection on the full path", () => {
  const { mutate, read } = fixture();
  const oneRow = { databaseId: "A", rowId: "a1" };
  const { cursor } = read(0, undefined, "projection", 500, oneRow).page!;
  mutate("UPDATE pages SET title = 'edit' WHERE id = 'a1'");
  expect(read(0, cursor, "changes", 500, oneRow).paths).toEqual(["full"]);
});

it("reconciles on a locale change before slicing", () => {
  const { drain, mutate, read } = fixture();
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET title = 'edit' WHERE id = 'a1'");
  expect(withLocale("fr", () => read(0, cursor)).paths).toEqual(["full"]);
});

it("rejects future journal anchors and rebuilds when a revision has no events", () => {
  const { db, drain, mutate, read } = fixture();
  const journal = databaseDeltaJournal(db.$client);
  expect(journal.since(String(BigInt(journal.high()) + 1n), ["A"])).toBeUndefined();
  const { cursor } = drain(0).page!;
  mutate("UPDATE mobile_database_revisions SET seq = seq + 1 WHERE database_id = 'A'");
  expect(read(0, cursor).paths).toEqual(["full"]);
});

it("rebuilds if a selected frame lost its metadata or no longer resolves to a live row", () => {
  const { drain, mutate, read } = fixture();
  let { cursor } = drain(0).page!;
  mutate("UPDATE mobile_database_index_frames SET delta = NULL WHERE row_id = 'a1'");
  mutate("UPDATE pages SET title = 'edit' WHERE id = 'a1'");
  let delta = read(0, cursor);
  expect(delta.paths).toEqual(["full"]);
  cursor = delta.page!.cursor;
  mutate("UPDATE pages SET deleted_at = 1 WHERE id = 'a1'");
  mutate("UPDATE mobile_database_delta_events SET order_changed = 0 WHERE seq = (SELECT max(seq) FROM mobile_database_delta_events)");
  delta = read(0, cursor);
  expect(delta.paths).toEqual(["slice", "full"]);
});

it("keeps the published related schema when the slice needs fewer fields", () => {
  const { drain, mutate, read, project } = fixture();
  mutate(
    "UPDATE database_properties SET config = ? WHERE id = 'a-l'",
    JSON.stringify({
      expression: 'if(prop("N") == 2, map(prop("Links"), current.prop("D")), [])',
    }),
  );
  const { cursor } = drain(0).page!;
  mutate("UPDATE pages SET title = 'edit' WHERE id = 'a1'");
  expect(read(0, cursor).paths).toEqual(["slice"]);
  const slice = project.mock.results[0]!.value as ReturnType<typeof projection.projectDatabase>;
  expect(slice.frames.find((f) => f.type === "relatedSchema" && f.databaseId === "B")).toMatchObject({
    properties: [expect.objectContaining({ id: "b-n" }), expect.objectContaining({ id: "b-d" })],
  });
});

it("excludes non-live targets from forward links and checks the configured reverse database", () => {
  const { drain, mutate, read, project } = fixture();
  mutate("UPDATE pages SET deleted_at = 1 WHERE id = 'b7'");
  mutate(
    "INSERT INTO database_properties (id, database_id, type, name, config, position) VALUES ('other-rel', 'A', 'relation', 'Other', '{\"databaseId\":\"A\"}', 9)",
  );
  mutate("UPDATE pages SET props = json_set(props, '$.\"other-rel\"', json('[\"b1\"]')) WHERE id = 'a4'");
  let { cursor } = drain(0).page!;
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-r\"', json('[\"b1\",\"b7\"]')) WHERE id = 'a1'");
  let delta = read(0, cursor);
  expect(delta.paths).toEqual(["slice"]);
  cursor = delta.page!.cursor;
  mutate("UPDATE pages SET title = 'edit' WHERE id = 'b1'");
  delta = read(0, cursor);
  expect(delta.paths).toEqual(["slice"]);
  expect(project.mock.calls[0]![6]?.after.has("a4")).toBe(false);
});

it("handles live membership and created-at order changes through the slice", () => {
  const { drain, mutate, read } = fixture();
  mutate("UPDATE pages SET position = 1, created_at = 1 WHERE id = 'a0'");
  let { cursor } = drain(0).page!;
  mutate("UPDATE pages SET created_at = ? WHERE id = 'a0'", +instant + 1);
  let delta = read(0, cursor);
  expect(delta.paths).toEqual(["slice"]);
  cursor = delta.page!.cursor;
  mutate("UPDATE pages SET props = '{}' WHERE id = 'a5'");
  cursor = drain(0, cursor).page!.cursor;
  mutate("UPDATE pages SET deleted_at = 1 WHERE id = 'a5'");
  delta = read(0, cursor);
  expect(delta.paths).toEqual(["slice"]);
});

it("uses full reconciliation on a page replacement", () => {
  const { drain, mutate, read } = fixture();
  mutate("UPDATE pages SET props = '{}' WHERE id = 'a1'");
  const { cursor } = drain(0).page!;
  mutate(
    "INSERT OR REPLACE INTO pages (id, parent_id, workspace_id, title, kind, position, created_at, updated_at) VALUES ('a1', 'A', 's', 'replacement', 'row', 1, ?, ?)",
    +instant,
    +instant,
  );
  expect(read(0, cursor).paths).toEqual(["full"]);
});

it("updates metadata-only frame changes without changing the device cursor", () => {
  const { db, drain, mutate, read } = fixture();
  const { cursor } = drain(1).page!;
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-r\"', json('[\"b1\",\"b1\"]')) WHERE id = 'a1'");
  expect(read(1, cursor)).toMatchObject({ page: { changes: [], cursor }, paths: ["slice"] });
  expect(db.$client.prepare("SELECT delta ->> 'references' FROM mobile_database_index_frames WHERE row_id = 'a1'").pluck().get()).toBe(2);
});

it("avoids updating reverse membership counts for scalar cell edits", () => {
  const { db, mutate } = fixture();
  // Record counter writes directly, including writes that net to zero.
  db.$client.exec(`
    CREATE TEMP TABLE link_count_updates (target_id TEXT);
    CREATE TEMP TRIGGER audit_link_count AFTER UPDATE OF members ON main.mobile_database_delta_link_counts
    BEGIN INSERT INTO link_count_updates VALUES (NEW.target_id); END;
  `);
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-n\"', 17) WHERE id = 'a1'");
  expect(db.$client.prepare("SELECT count(*) FROM link_count_updates").pluck().get()).toBe(0);
  mutate("UPDATE pages SET props = json_set(props, '$.\"a-r\"', json('[\"b2\"]')) WHERE id = 'a1'");
  expect(db.$client.prepare("SELECT count(*) FROM link_count_updates").pluck().get()).toBe(2);
});
