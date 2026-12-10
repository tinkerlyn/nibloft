/** Run: pnpm --filter @nibloft/server exec tsx bench/mobile-catalog.ts [runs] */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MOBILE_CLIENT_ID, type MobileCatalogSnapshot } from "@nibloft/shared";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth/tokens.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { pageId, seedCatalog } from "./mobile-catalog-fixture.js";

const runs = Number(process.argv[2] ?? 5);
assert(Number.isInteger(runs) && runs >= 1 && runs <= 9);
const pathToSnapshot = "/api/mobile/v1/catalog/snapshot";
const ms = (value: number) => Number(value.toFixed(2));
const percentile = (samples: number[], p: number) => ms([...samples].sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1]!);

async function measure(pageCount: number, rowCount = 0) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-catalog-bench-"));
  const db = openDb(path.join(dataDir, "nibloft.db"));
  const config = loadConfig({
    APP_SECRET: "bench-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: dataDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  const app = await buildApp({ db, config });
  try {
    const sqlite = db.$client;
    const token = "nm_at_" + randomBytes(32).toString("base64url");
    const now = Date.now();
    seedCatalog(sqlite, pageCount, rowCount);
    const credentials: string[] = [];
    sqlite.transaction(() => {
      const session = sqlite.prepare(`
        INSERT INTO mobile_device_sessions (
          id, user_id, client_id, device_name, created_at, last_used_at, last_ip, last_user_agent, expires_at,
          absolute_expires_at, access_hash, access_expires_at
        ) VALUES (?, 'reader', ?, 'Benchmark', ?, ?, '', '', ?, ?, ?, ?)
      `);
      for (let i = 0; i <= runs; i++) {
        const access = i === 0 ? token : "nm_at_" + randomBytes(32).toString("base64url");
        session.run(`bench-${i}`, MOBILE_CLIENT_ID, now, now, now + 600_000, now + 600_000, hashToken(access), now + 600_000);
        credentials.push(access);
      }
    })();

    const starts: number[] = [];
    const continuations: number[] = [];
    const totals: number[] = [];
    const hierarchyChecks: number[] = [];
    const unrelatedChecks: number[] = [];
    let bytes = 0;
    let tempBytes = 0;
    let activeTempBytes = 0;
    for (let run = 0; run <= runs; run++) {
      const visited = new Set<string>();
      const start = performance.now();
      let cursor: string | null = null;
      let firstPage = true;
      do {
        const time = performance.now();
        const response = await app.inject({
          url: `${pathToSnapshot}?${cursor ? "cursor=" + cursor : ""}`,
          headers: { authorization: `Bearer ${credentials[run]}` },
        });
        const elapsed = performance.now() - time;
        assert.equal(response.statusCode, 200, response.body.slice(0, 200));
        if (run > 0) (firstPage ? starts : continuations).push(elapsed);
        bytes = Math.max(bytes, Buffer.byteLength(response.body));
        const result: MobileCatalogSnapshot = response.json();
        if (firstPage && result.nextCursor && run > 0) {
          const size = sqlite.pragma("temp.page_size", { simple: true }) as number;
          const allocated = sqlite.pragma("temp.page_count", { simple: true }) as number;
          const free = sqlite.pragma("temp.freelist_count", { simple: true }) as number;
          tempBytes = Math.max(tempBytes, allocated * size);
          activeTempBytes = Math.max(activeTempBytes, (allocated - free) * size);
          const timeContinuation = async (samples: number[]) => {
            const start = performance.now();
            const checked = await app.inject({
              url: `${pathToSnapshot}?cursor=${result.nextCursor}`,
              headers: { authorization: `Bearer ${credentials[run]}` },
            });
            samples.push(performance.now() - start);
            assert.equal(checked.statusCode, 200, checked.body.slice(0, 200));
          };
          sqlite.prepare("UPDATE pages SET parent_id = ? WHERE id = 'private-move'").run(run % 2 ? null : "private-ancestor");
          await timeContinuation(unrelatedChecks);
          // Move a member page between two visible positions without cutting off access.
          sqlite.prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(run % 2 ? pageId(0) : null, pageId(1));
          await timeContinuation(hierarchyChecks);
        }
        for (const entry of result.entries) {
          if (entry.type !== "page") continue;
          assert(!visited.has(entry.id), "duplicate page");
          visited.add(entry.id);
        }
        cursor = result.nextCursor;
        firstPage = false;
      } while (cursor);
      if (run > 0) totals.push(performance.now() - start);
      assert.equal(visited.size, pageCount + (rowCount ? 4 : 0));
      assert(!visited.has("private-ancestor"));
      assert(!visited.has("private-move"));
      assert.deepEqual([...visited].filter((id) => id.startsWith("row-")).sort(), rowCount ? ["row-0", "row-1", "row-2"] : []);
      // Future runs only need this run's measured rows during pagination.
      sqlite.exec("DELETE FROM temp.mobile_catalog_snapshots");
    }
    const queryPlan = sqlite
      .prepare(
        `
      EXPLAIN QUERY PLAN SELECT ordinal, payload FROM temp.mobile_catalog_entries
      WHERE snapshot_id = ? AND ordinal > ? ORDER BY ordinal LIMIT ?
    `,
      )
      .all("probe", 1, 501);
    return {
      visiblePages: pageCount + (rowCount ? 4 : 0),
      rowsInDatabase: rowCount,
      firstPageMedianMs: percentile(starts, 0.5),
      continuationMedianMs: percentile(continuations, 0.5),
      continuationP95Ms: percentile(continuations, 0.95),
      continuationAfterMoveMedianMs: percentile(hierarchyChecks, 0.5),
      continuationAfterUnrelatedMoveMedianMs: percentile(unrelatedChecks, 0.5),
      completeIncludingMoveCheckMedianMs: percentile(totals, 0.5),
      largestBodyKiB: ms(bytes / 1024),
      liveTempMiB: ms(activeTempBytes / 1048576),
      allocatedTempMiB: ms(tempBytes / 1048576),
      queryPlan,
    };
  } finally {
    await app.close();
    db.$client.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

console.log(JSON.stringify({ node: process.version, machine: os.cpus()[0]?.model, runs }));
for (const size of [1_000, 10_000, 50_000]) {
  console.log(JSON.stringify(await measure(size)));
}

console.log(JSON.stringify(await measure(1_000, 100_000)));
