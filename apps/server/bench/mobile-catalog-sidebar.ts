/** pnpm --filter @nibloft/server exec tsx bench/mobile-catalog-sidebar.ts [runs] [sidebar] */
import assert from "node:assert/strict";
import { hash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MOBILE_CLIENT_ID, mobileCatalogFingerprintInput, type MobileCatalogEntry, type MobileCatalogSnapshot } from "@nibloft/shared";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth/tokens.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { pageId, seedCatalog } from "./mobile-catalog-fixture.js";

const runs = Number(process.argv[2] ?? 3);
const sidebar = process.argv[3] === "sidebar";
const base = "/api/mobile/v1/catalog";
const median = (values: number[]) => Number(values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!.toFixed(2));
console.log(JSON.stringify({ node: process.version, machine: os.cpus()[0]?.model, cpus: os.cpus().length, loads: os.loadavg(), runs, sidebar }));
for (const size of [5_000, 50_000]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-sidebar-bench-"));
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
    // Use accounts that can edit so the benchmark includes signing all three fields.
    if (sidebar)
      db.$client.exec(
        "UPDATE workspace_group_members SET role = 'owner' WHERE group_id = 'readers'; UPDATE page_group_permissions SET role = 'full' WHERE group_id = 'readers'",
      );
    const snapshotStart: number[] = [];
    const snapshotCpu: number[] = [];
    const snapshotTotal: number[] = [];
    const inlineSign: number[] = [];
    const deltaTime: number[] = [];
    const bulkTime: number[] = [];
    let measurement = {};
    for (let run = 0; run <= runs; run++) {
      const userId = `bench-reader-${run}`;
      db.$client.prepare("INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, 'Reader', 'bench')").run(userId, `${userId}@example.test`);
      db.$client.prepare("INSERT INTO group_members (group_id, user_id) VALUES ('readers', ?)").run(userId);
      const now = Date.now();
      const token = `nm_at_${randomBytes(32).toString("base64url")}`;
      db.$client
        .prepare(
          `INSERT INTO mobile_device_sessions (id, user_id, client_id, device_name, created_at, last_used_at, last_ip, last_user_agent,
        expires_at, absolute_expires_at, access_hash, access_expires_at) VALUES (?, ?, ?, 'Benchmark', ?, ?, '', '', ?, ?, ?, ?)`,
        )
        .run(`bench-${run}`, userId, MOBILE_CLIENT_ID, now, now, now + 600_000, now + 600_000, hashToken(token), now + 600_000);
      const headers = { authorization: `Bearer ${token}` };
      let snapshotBytes = 0;
      let bulkBytes = 0;
      let proofBytes = 0;
      let inlineBytes = 0;
      let cursor: string | null = null;
      let watermark: MobileCatalogSnapshot["watermark"];
      const entries: MobileCatalogEntry[] = [];
      const started = performance.now();
      const startedCpu = process.cpuUsage();
      do {
        const response = await app.inject({ url: `${base}/snapshot?${sidebar ? "sidebarVersion=1&" : ""}${cursor ? `cursor=${cursor}` : ""}`, headers });
        if (run && !cursor) {
          snapshotStart.push(performance.now() - started);
          const { user, system } = process.cpuUsage(startedCpu);
          snapshotCpu.push((user + system) / 1000);
        }
        assert.equal(response.statusCode, 200, response.body.slice(0, 280));
        const body: MobileCatalogSnapshot = response.json();
        snapshotBytes += Buffer.byteLength(response.body);
        cursor = body.nextCursor;
        watermark = body.watermark;
        entries.push(...body.entries);
      } while (cursor);
      if (run) snapshotTotal.push(performance.now() - started);
      const pages = entries.flatMap((entry) => (entry.type === "page" ? [entry.id] : []));
      assert.equal(pages.length, size);
      if (sidebar) {
        const { catalogRevisionReader } = await import("../src/mobile/catalog/revisions.js");
        const read = catalogRevisionReader(db, config.appSecret).forDelta({
          userId,
          sessionId: `bench-${run}`,
          incarnation: watermark.incarnation,
        });
        const startedSigning = performance.now();
        db.transaction(() => {
          for (const entry of entries) if (entry.type === "page") read(entry);
        });
        if (run) inlineSign.push(performance.now() - startedSigning);
        for (let i = 0; i < pages.length; i += 500) {
          const ids = pages.slice(i, i + 500);
          const start = performance.now();
          const response = await app.inject({ method: "POST", url: `${base}/revisions`, payload: { ids }, headers });
          if (run) bulkTime.push(performance.now() - start);
          assert.equal(response.statusCode, 200, response.body.slice(0, 280));
          const body = response.json();
          assert.equal(body.pages.length, ids.length);
          bulkBytes += Buffer.byteLength(response.body);
          for (const { fields } of body.pages) {
            proofBytes += Object.values(fields).reduce<number>((bytes, field) => bytes + (field as { revision: string }).revision.length, 0);
            inlineBytes += Buffer.byteLength(
              `,"revisions":${JSON.stringify(Object.fromEntries(Object.entries(fields).map(([field, observation]) => [field, (observation as { revision: string }).revision])))}`,
            );
          }
        }
      }
      db.$client.prepare("UPDATE pages SET title = ? WHERE id = ?").run(`Benchmark rename ${run}`, pageId(0));
      const baseline = Buffer.concat(entries.map((entry) => hash("sha256", mobileCatalogFingerprintInput(entry), "buffer"))).toString("base64url");
      const deltaStart = performance.now();
      const response = await app.inject({
        method: "POST",
        url: `${base}/changes`,
        payload: { fingerprintVersion: 1, watermark, baseline, ...(sidebar && { sidebarVersion: 1 }) },
        headers,
      });
      if (run) deltaTime.push(performance.now() - deltaStart);
      assert.equal(response.statusCode, 200, response.body.slice(0, 280));
      assert.equal(response.json().changes.length, 2);
      measurement = { size, snapshotBytes, deltaBytes: Buffer.byteLength(response.body), bulkBytes, proofBytes, inlineBytes };
      db.$client.exec("DELETE FROM temp.mobile_catalog_snapshots");
    }
    console.log(
      JSON.stringify({
        ...measurement,
        snapshotStartMs: median(snapshotStart),
        snapshotCpuMs: median(snapshotCpu),
        inlineSignMs: inlineSign.length ? median(inlineSign) : null,
        snapshotTotalMs: median(snapshotTotal),
        deltaMs: median(deltaTime),
        bulkPageMs: bulkTime.length ? median(bulkTime) : null,
      }),
    );
  } finally {
    await app.close();
    db.$client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
