/** Run: pnpm --filter @nibloft/server exec tsx bench/mobile-changes.ts [runs] */
import assert from "node:assert/strict";
import { hash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MOBILE_CLIENT_ID,
  MOBILE_CATALOG_FINGERPRINT_VERSION,
  mobileCatalogChangesSchema,
  mobileCatalogFingerprintInput,
  mobileCatalogSnapshotSchema,
  type MobileCatalogChangesInput,
  type MobileCatalogEntry,
  type MobileCatalogWatermark,
} from "@nibloft/shared";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth/tokens.js";
import { loadConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { catalogReorder } from "../src/mobile/catalog/reorder.js";
import { pageId, seedCatalog } from "./mobile-catalog-fixture.js";

const runs = Number(process.argv[2] ?? 5);
assert(Number.isInteger(runs) && runs >= 1 && runs <= 8);
const basePath = "/api/mobile/v1/catalog";
const cases = ["no changes", "one rename", "1,000-sibling reorder", "5,000-page subtree grant loss", "10,000-page group loss"] as const;
type Workload = (typeof cases)[number];

function workload(db: Db, size: number, scenario: Workload) {
  const sqlite = db.$client;
  if (scenario === "no changes") return () => {};
  if (scenario === "one rename") {
    const rename = sqlite.prepare("UPDATE pages SET title = ? WHERE id = ?");
    return (run: number) => rename.run(`Bench rename ${run}`, pageId(0));
  }
  if (scenario === "1,000-sibling reorder") {
    const siblings = sqlite
      .prepare<[], string>(
        `
      SELECT p.id FROM pages p WHERE p.workspace_id = 'team' AND p.parent_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM pages child WHERE child.parent_id = p.id) LIMIT 1000
    `,
      )
      .pluck()
      .all();
    assert.equal(siblings.length, 1000);
    const set = sqlite.prepare("UPDATE pages SET parent_id = ?, position = ? WHERE id = ?");
    sqlite.transaction(() => siblings.forEach((id, i) => set.run(pageId(0), 10_000 + i, id)))();
    return () =>
      catalogReorder(db, () => {
        sqlite.prepare("UPDATE pages SET position = 20999 - position WHERE parent_id = ? AND position >= 10000").run(pageId(0));
      });
  }
  if (scenario === "5,000-page subtree grant loss") {
    const leaves = sqlite
      .prepare<[], string>(
        `
      SELECT p.id FROM pages p WHERE p.parent_id IS NOT NULL AND p.id LIKE '0abc%'
        AND NOT EXISTS (SELECT 1 FROM pages child WHERE child.parent_id = p.id) LIMIT 5000
    `,
      )
      .pluck()
      .all();
    assert.equal(leaves.length, 5000);
    const root = leaves[0]!;
    const place = sqlite.prepare("UPDATE pages SET workspace_id = 'external', parent_id = ?, position = ? WHERE id = ?");
    sqlite.transaction(() => leaves.forEach((id, i) => place.run(i ? root : "shared-root", 10_000 + i, id)))();
    const move = sqlite.prepare("UPDATE pages SET parent_id = ? WHERE id = ?");
    return () => move.run("private-ancestor", root);
  }
  if (size === 50_000) {
    sqlite.exec(`
      INSERT INTO groups (id, name) VALUES ('team-readers', 'Team readers');
      INSERT INTO group_members (group_id, user_id) VALUES ('team-readers', 'reader');
      UPDATE workspace_group_members SET group_id = 'team-readers' WHERE workspace_id = 'team';
    `);
  }
  return () => sqlite.exec("DELETE FROM groups WHERE id = 'readers'");
}

async function measure(size: number, scenario: Workload) {
  const firstMs: number[] = [];
  const totalMs: number[] = [];
  let measurement: Record<string, number | string> = {};
  for (let run = 0; run <= runs; run++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-changes-bench-"));
    const db = openDb(path.join(dir, "nibloft.db"));
    const config = loadConfig({
      APP_SECRET: "bench-secret-0123456789",
      APP_URL: "http://localhost:3000",
      DATA_DIR: dir,
      DEMO_PAGE: "false",
      UPDATE_CHECK: "false",
    });
    const app = await buildApp({ db, config });
    try {
      seedCatalog(db.$client, size);
      const mutate = workload(db, size, scenario);
      const token = "nm_at_" + randomBytes(32).toString("base64url");
      const now = Date.now();
      db.$client
        .prepare(
          `
        INSERT INTO mobile_device_sessions (
          id, user_id, client_id, device_name, created_at, last_used_at, last_ip, last_user_agent, expires_at,
          absolute_expires_at, access_hash, access_expires_at
        ) VALUES ('bench', 'reader', ?, 'Benchmark', ?, ?, '', '', ?, ?, ?, ?)
      `,
        )
        .run(MOBILE_CLIENT_ID, now, now, now + 600_000, now + 600_000, hashToken(token), now + 600_000);
      const headers = { authorization: `Bearer ${token}` };
      const entries: MobileCatalogEntry[] = [];
      let snapshotCursor: string | null = null;
      let watermark: MobileCatalogWatermark;
      do {
        const response = await app.inject({ url: `${basePath}/snapshot${snapshotCursor ? `?cursor=${snapshotCursor}` : ""}`, headers });
        assert.equal(response.statusCode, 200, response.body.slice(0, 200));
        const result = mobileCatalogSnapshotSchema.parse(response.json());
        entries.push(...result.entries);
        watermark = result.watermark;
        snapshotCursor = result.nextCursor;
      } while (snapshotCursor);
      assert.equal(entries.filter((entry) => entry.type === "page").length, size);
      const baseline =
        scenario === "no changes"
          ? undefined
          : Buffer.concat(entries.map((entry) => hash("sha256", mobileCatalogFingerprintInput(entry), "buffer"))).toString("base64url");

      mutate(run);
      let input: MobileCatalogChangesInput = { fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, watermark, baseline, limit: 500 };
      let batches = 0;
      let upserts = 0;
      let removed = 0;
      let bodyBytes = 0;
      let outcome = "delta";
      const start = performance.now();
      for (;;) {
        const response = await app.inject({ method: "POST", url: `${basePath}/changes`, headers, payload: input });
        if (batches++ === 0 && run) firstMs.push(performance.now() - start);
        bodyBytes += Buffer.byteLength(response.body);
        if (response.statusCode === 409) {
          outcome = response.json().reason;
          assert.equal(outcome, "change_too_large", response.body);
          break;
        }
        assert.equal(response.statusCode, 200, response.body.slice(0, 200));
        const result = mobileCatalogChangesSchema.parse(response.json());
        for (const change of result.changes) {
          if (change.type === "upsert") upserts++;
          else {
            const mask = Buffer.from(change.mask, "base64url");
            entries.forEach((_, i) => {
              if (mask[i >> 3]! & (1 << (i & 7))) removed++;
            });
          }
        }
        if (!result.more) break;
        input = { fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, cursor: result.cursor, limit: 500 };
      }
      if (run) totalMs.push(performance.now() - start);
      if (scenario === "no changes") assert.deepEqual([upserts, removed], [0, 0]);
      if (scenario === "one rename") assert.deepEqual([upserts, removed], [1, 1]);
      if (scenario === "1,000-sibling reorder") assert.deepEqual([upserts, removed], [1000, 1000]);
      if (scenario === "5,000-page subtree grant loss") assert.deepEqual([upserts, removed], [0, 5000]);
      if (scenario === "10,000-page group loss" && size === 10_000) assert.equal(removed, 10_001);
      measurement = { outcome, batches, upserts, removed, baselineBytes: baseline?.length ?? 0, bodyBytes };
    } finally {
      await app.close();
      db.$client.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const median = (samples: number[]) => Number(samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)]!.toFixed(2));
  return { size, scenario, firstMs: median(firstMs), totalMs: median(totalMs), ...measurement };
}

console.log(JSON.stringify({ node: process.version, machine: os.cpus()[0]?.model, runs }));
for (const size of [10_000, 50_000]) {
  for (const scenario of cases) console.log(JSON.stringify(await measure(size, scenario)));
}
