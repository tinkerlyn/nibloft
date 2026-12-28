import { randomUUID } from "node:crypto";
import type { MobileDatabaseFrame } from "@nibloft/shared";
import { expect, it } from "vitest";
import { MAX_BYTES } from "../src/mobile/database/limits.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { collect, deviceDatabase, twiceOver } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { makeTracker, type TrackerDatabase } from "./tracker.js";

/** Makes a tracker `times` as large: each copy of the items is linked among itself, and to the same projects and sprints. */
function multiply(sqlite: Awaited<ReturnType<typeof makeApp>>["db"]["$client"], items: TrackerDatabase, others: TrackerDatabase[], times: number) {
  const stored = sqlite.prepare("SELECT * FROM pages WHERE parent_id = ? ORDER BY position").all(items.id) as Record<string, unknown>[];
  const columns = Object.keys(stored[0]!).filter(
    (name) => (sqlite.prepare("SELECT hidden FROM pragma_table_xinfo('pages') WHERE name = ?").pluck().get(name) as number) === 0,
  );
  const insert = sqlite.prepare(`INSERT INTO pages (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
  sqlite.transaction(() => {
    const added = new Map<string, string[]>();
    for (let copy = 1; copy < times; copy++) {
      const ids = new Map(stored.map(({ id }) => [id as string, randomUUID()]));
      for (const [at, row] of stored.entries()) {
        const props = String(row.props).replace(/[0-9a-f-]{36}/g, (id) => ids.get(id) ?? id);
        const next: Record<string, unknown> = { ...row, id: ids.get(row.id as string), props, position: copy * stored.length + at };
        insert.run(columns.map((name) => next[name]));
        for (const [column, value] of Object.entries(JSON.parse(props) as Record<string, unknown>))
          for (const id of Array.isArray(value) ? (value as string[]) : [])
            if ((column === items.columns.Project || column === items.columns.Sprint) && typeof id === "string")
              added.set(id, [...(added.get(id) ?? []), next.id as string]);
      }
    }
    const link = sqlite.prepare("UPDATE pages SET props = json_set(props, '$.\"' || ? || '\"', json(?)) WHERE id = ?");
    for (const { columns, rows } of others) {
      const column = columns["Work items"]!;
      for (const id of rows) {
        const props = JSON.parse(sqlite.prepare("SELECT props FROM pages WHERE id = ?").pluck().get(id) as string) as Record<string, string[] | null>;
        link.run(column, JSON.stringify([...(props[column] ?? []), ...(added.get(id) ?? [])]), id);
      }
    }
  })();
}

it("sends 3,000 items with five links each in at least a fifth less than with everything twice", { timeout: 120_000 }, async () => {
  const app = await makeApp();
  try {
    const admin = await setupAdmin(app);
    const { items, projects, sprints } = await makeTracker(admin, { items: 500, linked: 0.75 });
    multiply(app.db.$client, items, [projects, sprints], 6);
    const session = await signInDevice(new Client(app), admin);
    const { frames } = await collect(deviceDatabase(app, bearer(session.access_token)), { databaseId: items.id });
    const schema = frames.get("schema");
    if (schema?.type !== "schema") throw new Error("no schema");
    const sent = { rows: 0, links: 0, now: 0, before: 0 };
    const size = (key: string, frame: MobileDatabaseFrame) => Buffer.byteLength(JSON.stringify({ op: "upsert", key, frame })) + 1;
    for (const [key, frame] of frames) {
      sent.now += size(key, frame);
      sent.before += size(key, frame.type === "row" ? twiceOver(frame, schema.properties) : frame);
      if (frame.type !== "row") continue;
      sent.rows++;
      for (const { id, type } of schema.properties) if (type === "relation") sent.links += ((frame.row.values[id] as string[] | undefined) ?? []).length;
    }
    expect([sent.rows, sent.links]).toEqual([3_000, 15_000]);
    expect(sent.now).toBeLessThanOrEqual(sent.before * 0.8);
    // What the same tracker was measured to take before (7.17 MB), so that the comparison is with what was really sent.
    expect(sent.before).toBeGreaterThan(7_100_000);
    expect(sent.now).toBeLessThan(MAX_BYTES * 0.7);
  } finally {
    await app.close();
  }
});
