/** Run: pnpm --filter @nibloft/server exec tsx bench/mobile-changes-review.ts [runs] */
import assert from "node:assert/strict";
import { hash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MOBILE_CLIENT_ID,
  MOBILE_CATALOG_FINGERPRINT_VERSION,
  mobileCatalogChangesInput,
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
import { catalogBindings, catalogEntries } from "../src/mobile/catalog/projection.js";
import { catalogPages } from "../src/mobile/catalog/rights.js";
import { deviceCredential } from "../src/mobile/sessions/store.js";
import { decodeBaseline } from "../src/mobile/changes/reconcile.js";
import { pageId, seedCatalog } from "./mobile-catalog-fixture.js";

const basePath = "/api/mobile/v1/catalog";
const median = (xs: number[]) => Number([...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!.toFixed(1));
const RUNS = Number(process.argv[2] ?? 3);

type Work = { name: string; apply: (sqlite: Db["$client"], size: number, run: number) => void };
const works: Work[] = [
  { name: "rename one page", apply: (s, _n, run) => s.prepare("UPDATE pages SET title = ? WHERE id = ?").run(`Renamed ${run}`, pageId(5)) },
  {
    name: "new first child of a leaf (pos 0, web nextPosition)",
    apply: (s, n, run) =>
      s
        .prepare("INSERT INTO pages (id, workspace_id, title, parent_id, position) VALUES (?, 'team', 'New', ?, 0)")
        .run(`new-${run}`, pageId(Math.floor(n * 0.5))),
  },
  { name: "trash one leaf (pos 0)", apply: (s, n) => s.prepare("UPDATE pages SET deleted_at = 1 WHERE id = ?").run(pageId(Math.floor(n * 0.5) + 0 * 1)) },
  {
    name: "other user's private page created (invisible)",
    apply: (s, _n, run) =>
      s.prepare("INSERT INTO pages (id, workspace_id, title, parent_id, position) VALUES (?, 'external', 'Private', 'private-ancestor', 0)").run(`priv-${run}`),
  },
];

async function main() {
  console.log(JSON.stringify({ node: process.version, cpu: os.cpus()[0]?.model }));
  for (const size of [1_000, 10_000, 50_000]) {
    for (const work of works) {
      const total: number[] = [];
      const phases: Record<string, number[]> = { httpParse: [], decode: [], stage: [], entriesHash: [], probe: [] };
      let info: Record<string, unknown> = {};
      for (let run = 0; run <= RUNS; run++) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-review-bench-"));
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
          const sqlite = db.$client;
          seedCatalog(sqlite, size);
          const token = "nm_at_" + randomBytes(32).toString("base64url");
          const now = Date.now();
          sqlite
            .prepare(
              `INSERT INTO mobile_device_sessions (id, user_id, client_id, device_name, created_at, last_used_at, last_ip, last_user_agent, expires_at,
               absolute_expires_at, access_hash, access_expires_at) VALUES ('bench', 'reader', ?, 'Benchmark', ?, ?, '', '', ?, ?, ?, ?)`,
            )
            .run(MOBILE_CLIENT_ID, now, now, now + 6e6, now + 6e6, hashToken(token), now + 6e6);
          const headers = { authorization: `Bearer ${token}` };
          const entries: MobileCatalogEntry[] = [];
          let cursor: string | null = null;
          let watermark!: MobileCatalogWatermark;
          do {
            const r = await app.inject({ url: `${basePath}/snapshot${cursor ? `?cursor=${cursor}` : ""}`, headers });
            assert.equal(r.statusCode, 200, r.body.slice(0, 200));
            const b = mobileCatalogSnapshotSchema.parse(r.json());
            entries.push(...b.entries);
            watermark = b.watermark;
            cursor = b.nextCursor;
          } while (cursor);
          const baseline = Buffer.concat(entries.map((e) => hash("sha256", mobileCatalogFingerprintInput(e), "buffer"))).toString("base64url");
          work.apply(sqlite, size, run);

          // Probe without baseline.
          let t = performance.now();
          const probe = await app.inject({
            method: "POST",
            url: `${basePath}/changes`,
            headers,
            payload: { watermark, fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION },
          });
          const probeMs = performance.now() - t;

          // Full request with baseline, all pages.
          t = performance.now();
          let input: MobileCatalogChangesInput = { fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, watermark, baseline, limit: 500 };
          let upserts = 0;
          let outcome = "delta";
          let replies = 0;
          for (;;) {
            const r = await app.inject({ method: "POST", url: `${basePath}/changes`, headers, payload: input });
            replies++;
            if (r.statusCode === 409) {
              outcome = r.json().reason;
              break;
            }
            assert.equal(r.statusCode, 200, r.body.slice(0, 200));
            const b = mobileCatalogChangesSchema.parse(r.json());
            upserts += b.changes.filter((c) => c.type === "upsert").length;
            if (!b.more) break;
            input = { fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, cursor: b.cursor, limit: 500 };
          }
          const totalMs = performance.now() - t;

          // Phase breakdown, outside HTTP.
          const body = JSON.stringify({ fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, watermark, baseline, limit: 500 });
          t = performance.now();
          mobileCatalogChangesInput.parse(JSON.parse(body));
          const httpParse = performance.now() - t;
          t = performance.now();
          const map = decodeBaseline(baseline)!;
          const decode = performance.now() - t;
          const credential = deviceCredential(db, token);
          if (credential.error) throw new Error(credential.error);
          const user = credential.principal.user;
          const bindings = catalogBindings(db, user);
          t = performance.now();
          catalogPages(db)({ ...bindings, snapshotId: "" });
          const stage = performance.now() - t;
          t = performance.now();
          let n = 0;
          for (const payload of sqlite.prepare(`${catalogEntries} SELECT payload FROM entries`).pluck().iterate(bindings) as Iterable<string>) {
            const fp = hash("sha256", mobileCatalogFingerprintInput(JSON.parse(payload)));
            if (map.has(fp)) n++;
          }
          const entriesHash = performance.now() - t;
          sqlite.prepare("DELETE FROM mobile_catalog_projection").run();
          if (run) {
            total.push(totalMs);
            phases.httpParse!.push(httpParse);
            phases.decode!.push(decode);
            phases.stage!.push(stage);
            phases.entriesHash!.push(entriesHash);
            phases.probe!.push(probeMs);
          }
          const isInvisible = work.name.startsWith("other user's");
          assert.equal(probe.statusCode, isInvisible ? 200 : 409);
          assert.equal(upserts, isInvisible || work.name.startsWith("trash") ? 0 : 1);
          assert.equal(outcome, "delta");
          info = {
            probeStatus: probe.statusCode,
            outcome,
            replies,
            upserts,
            matched: n,
            frames: entries.length,
            uploadKiB: Math.round(baseline.length / 1024),
          };
        } finally {
          await app.close();
          db.$client.close();
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
      console.log(
        JSON.stringify({
          size,
          work: work.name,
          totalMs: median(total),
          ...Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, median(v)])),
          ...info,
        }),
      );
    }
  }
}
await main();
