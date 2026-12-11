import assert from "node:assert/strict";
import os from "node:os";
import { MOBILE_CLIENT_ID, type MobileDatabasePage } from "@nibloft/shared";
import { openDb } from "../src/db/index.js";
import { users } from "../src/db/schema.js";
import { createDatabaseStore } from "../src/mobile/database/store.js";
import { deviceSessions } from "../src/mobile/sessions/schema.js";
import { seedDatabaseCost } from "./mobile-database-fixture.js";

const runs = Number(process.argv[2] ?? 3);
const db = openDb(":memory:");
const instant = new Date("2026-03-08T06:30:01Z");
const user = db.insert(users).values({ id: "owner", name: "Owner", email: "bench@example.test", passwordHash: "unused" }).returning().get();
seedDatabaseCost(db, user.id, instant, 5_000, 5_000, 4, {
  targetIndex(row, link) {
    if (row < 1_000 && link === 0) return 0;
    const target = (row * 4 + link) % 5_000;
    return target || 1;
  },
});
const principals = Array.from({ length: 20 }, (_, i) => {
  const sessionId = `device-${i}`;
  db.insert(deviceSessions)
    .values({
      id: sessionId,
      userId: user.id,
      clientId: MOBILE_CLIENT_ID,
      deviceName: sessionId,
      platform: "ipad",
      appVersion: "1",
      createdAt: +instant,
      lastUsedAt: +instant,
      lastIp: "",
      lastUserAgent: "",
      expiresAt: Number.MAX_SAFE_INTEGER,
      absoluteExpiresAt: Number.MAX_SAFE_INTEGER,
      accessHash: sessionId,
      accessExpiresAt: Number.MAX_SAFE_INTEGER,
    })
    .run();
  return { kind: "mobile" as const, user, sessionId, clientId: MOBILE_CLIENT_ID };
});

const selector = { databaseId: "A" };
const edit = db.$client.prepare("UPDATE pages SET props = json_set(props, ?, ?) WHERE id = ?");
console.log({ machine: os.cpus()[0]?.model, cores: os.cpus().length, node: process.version, load: os.loadavg() });

// Time just the synchronous store transactions. Drain all pages and count only wire changes.
function read(store: ReturnType<typeof createDatabaseStore>, i: number, mode: "projection" | "changes", from?: MobileDatabasePage["cursor"]) {
  const start = performance.now();
  let page = store.read(() => principals[i]!, selector, mode, 500, from);
  let changes = page.changes.length;
  while (page.more) {
    page = store.read(() => principals[i]!, selector, mode, 500, page.cursor);
    changes += page.changes.length;
  }
  return { cursor: page.cursor, ms: performance.now() - start, changes };
}

const results = [];
for (let run = 0; run < runs; run++) {
  const store = createDatabaseStore(db, "benchmark-secret");
  if (process.argv.includes("--invisible")) {
    let { cursor } = read(store, 0, "projection");
    let edits = 0;
    for (const count of [1, 100, 1_000, 2_000, 5_000]) {
      db.$client.transaction(() => {
        for (; edits < count; edits++) edit.run("$.invisible", run * 10_000 + edits, `b${1 + (edits % 4_999)}`);
      })();
      const poll = read(store, 0, "changes", cursor);
      assert.equal(poll.changes, 0);
      edit.run("$.invisible", -1 - count, "b7");
      const next = read(store, 0, "changes", poll.cursor);
      assert.equal(next.changes, 0);
      cursor = next.cursor;
      console.log(JSON.stringify({ edits: count, pollMs: poll.ms, nextMs: next.ms, load: os.loadavg() }));
    }
    continue;
  }
  const snapshots = principals.map((_, i) => read(store, i, "projection"));
  assert.equal(snapshots[0]!.changes, 10_003);
  edit.run('$."a-n"', -1 - run, "a1");
  const polls = snapshots.map(({ cursor }, i) => read(store, i, "changes", cursor));
  assert(polls.every((response) => response.changes === 1));
  edit.run('$."b-n"', -1 - run, "b0");
  const fanOut = read(store, 1, "changes", polls[1]!.cursor);
  assert.equal(fanOut.changes, 1_001);
  results.push({
    snapshot: snapshots[0]!.ms,
    single: polls[0]!.ms,
    fanOut: fanOut.ms,
    twenty: polls.reduce((sum, poll) => sum + poll.ms, 0),
    load: os.loadavg(),
  });
  console.log(results.at(-1));
}
db.$client.close();
