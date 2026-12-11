/** Run: pnpm --filter @nibloft/server exec tsx bench/mobile-catalog-positions.ts */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MOBILE_CLIENT_ID, mobileCatalogSnapshotSchema } from "@nibloft/shared";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth/tokens.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { seedCatalog } from "./mobile-catalog-fixture.js";

const dir = mkdtempSync(path.join(os.tmpdir(), "nibloft-reader-positions-"));
const db = openDb(path.join(dir, "nibloft.db"));
const sqlite = db.$client;
const prepare = sqlite.prepare.bind(sqlite);
let stages = 0;
sqlite.prepare = ((sql: string) => {
  const statement = prepare(sql);
  if (sql.includes("INSERT INTO mobile_catalog_projection")) {
    const run = statement.run.bind(statement);
    statement.run = (...args) => {
      stages++;
      return run(...args);
    };
  }
  return statement;
}) as typeof sqlite.prepare;
const app = await buildApp({
  db,
  config: loadConfig({
    APP_SECRET: "benchmark-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: dir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  }),
});
try {
  seedCatalog(sqlite, 5_000);
  sqlite.exec(`
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 94997)
    INSERT INTO pages (id, workspace_id, title, parent_id, position)
    SELECT 'private-' || i, 'external', 'Unreadable page', 'private-ancestor', i + 2 FROM n
  `);
  assert.equal(prepare("SELECT count(*) FROM pages").pluck().get(), 100_000);
  const token = "nm_at_" + randomBytes(32).toString("base64url");
  const now = Date.now();
  prepare(`INSERT INTO mobile_device_sessions (id, user_id, client_id, device_name, created_at, last_used_at, last_ip, last_user_agent, expires_at,
    absolute_expires_at, access_hash, access_expires_at) VALUES ('bench', 'reader', ?, 'Benchmark', ?, ?, '', '', ?, ?, ?, ?)`).run(
    MOBILE_CLIENT_ID,
    now,
    now,
    now + 6e6,
    now + 6e6,
    hashToken(token),
    now + 6e6,
  );
  const headers = { authorization: `Bearer ${token}` };
  const rename = prepare("UPDATE pages SET title = ? WHERE id = ?");
  const move = prepare("UPDATE pages SET parent_id = ? WHERE id = ?");
  const writePrivate = sqlite.transaction((run: number) => {
    for (let i = 0; i < 100; i++) rename.run(`Private title ${run}-${i}`, `private-${i}`);
    for (let i = 0; i < 10; i++) move.run(run % 2 === 0 ? "private-move" : "private-ancestor", `private-${100 + i}`);
  });
  const burst = prepare(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 201000)
    INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, structural) SELECT 'page', 'private-0', 'external', 0 FROM n
  `);
  const percentile = (samples: number[], p: number) => [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1]!.toFixed(2);
  console.log(JSON.stringify({ node: process.version, cpu: os.cpus()[0]?.model, pages: 100_000, visible: 5_000 }));
  for (const metadata of [false, true]) {
    const query = metadata ? { sidebarVersion: "2", libraryMetadata: "1", extendedRevisions: "1" } : {};
    const input = metadata ? { sidebarVersion: 2, libraryMetadata: 1, extendedRevisions: true } : {};
    let cursor: string | null = null;
    let watermark;
    let visible = 0;
    do {
      const page = await app.inject({ url: "/api/mobile/v1/catalog/snapshot", query: { ...query, ...(cursor && { cursor }) }, headers });
      assert.equal(page.statusCode, 200);
      const snapshot = mobileCatalogSnapshotSchema.parse(page.json());
      cursor = snapshot.nextCursor;
      watermark = snapshot.watermark;
      visible += snapshot.entries.filter(({ type }) => type === "page").length;
    } while (cursor);
    assert.equal(visible, 5_000);
    const poll = () => app.inject({ method: "POST", url: "/api/mobile/v1/catalog/changes", headers, payload: { ...input, watermark, fingerprintVersion: 1 } });
    const expected = await poll();
    assert.equal(expected.statusCode, 200);
    const stageStart = stages;
    const cpuStart = process.cpuUsage();
    const samples: number[] = [];
    for (let i = 0; i < 100; i++) {
      writePrivate(i);
      const start = performance.now();
      const reply = await poll();
      samples.push(performance.now() - start);
      assert.equal(reply.body, expected.body);
    }
    const cpu = process.cpuUsage(cpuStart);
    assert.equal(stages, stageStart, "ordinary unrelated polling must not project the 5,000 pages");
    burst.run();
    const start = performance.now();
    assert.equal((await poll()).body, expected.body);
    const gapMs = performance.now() - start;
    assert.equal(stages - stageStart, 1);
    console.log(
      JSON.stringify({
        metadata,
        polls: samples.length,
        privateWritesPerPoll: 110,
        p50Ms: percentile(samples, 0.5),
        p95Ms: percentile(samples, 0.95),
        gapMs: gapMs.toFixed(2),
        gapWrites: 201_000,
        cpuMsIncludingWrites: ((cpu.user + cpu.system) / 1000).toFixed(2),
        ordinaryProjectionStages: 0,
        gapProjectionStages: 1,
      }),
    );
  }
} finally {
  await app.close();
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });
}
