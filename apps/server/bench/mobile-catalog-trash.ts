/** pnpm --filter @nibloft/server exec tsx bench/mobile-catalog-trash.ts */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MOBILE_CLIENT_ID, mobileCatalogSnapshotSchema, mobileCatalogTrashPage } from "@nibloft/shared";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth/tokens.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { pageId, seedCatalog } from "./mobile-catalog-fixture.js";

console.log(JSON.stringify({ node: process.version, machine: os.cpus()[0]?.model, cpus: os.cpus().length, loads: os.loadavg() }));
for (const size of [5_000, 50_000]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-trash-bench-"));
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
    sqlite.exec(`INSERT INTO workspaces(id, name, kind) VALUES ('trash', 'Trash fixture', 'shared');
      INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ('trash', 'reader', 'owner')`);
    const now = Date.now();
    const token = `nm_at_${randomBytes(32).toString("base64url")}`;
    sqlite
      .prepare(
        `INSERT INTO mobile_device_sessions (id, user_id, client_id, device_name, created_at, last_used_at, last_ip, last_user_agent,
      expires_at, absolute_expires_at, access_hash, access_expires_at) VALUES ('bench', 'reader', ?, 'Benchmark', ?, ?, '', '', ?, ?, ?, ?)`,
      )
      .run(MOBILE_CLIENT_ID, now, now, now + 600_000, now + 600_000, hashToken(token), now + 600_000);
    const headers = { authorization: `Bearer ${token}` };
    const url = "/api/mobile/v1/catalog/snapshot?sidebarVersion=2";
    const before = await app.inject({ url, headers });
    assert.equal(before.statusCode, 200, before.body.slice(0, 280));
    const allTrash = sqlite.transaction(() => {
      const insert = sqlite.prepare("INSERT INTO pages (id, workspace_id, title, deleted_at) VALUES (?, 'trash', ?, ?)");
      return Array.from({ length: size }, (_, i) => {
        const id = pageId(size + i);
        const title = `Trashed page ${i} in the benchmark tree`;
        insert.run(id, title, now - i);
        return { id, workspaceId: "trash", title, pageType: "document", icon: null, deletedAt: new Date(now - i).toISOString() };
      });
    })();
    const onlineStart = performance.now();
    const online = await app.inject({ url: "/api/mobile/v1/catalog/trash", headers });
    const onlineMs = performance.now() - onlineStart;
    assert.equal(online.statusCode, 200, online.body.slice(0, 280));
    const first = mobileCatalogTrashPage.parse(online.json());
    assert.deepEqual(first.pages, allTrash.slice(0, 50));
    const after = await app.inject({ url, headers });
    assert.equal(after.statusCode, 200, after.body.slice(0, 280));
    const sidebar = mobileCatalogSnapshotSchema.parse(after.json()).entries.find((entry) => entry.type === "sidebar");
    assert.deepEqual(sidebar?.trash, { pages: first.pages, more: true });
    console.log(
      JSON.stringify({
        size,
        snapshotExtraBytes: Buffer.byteLength(after.body) - Buffer.byteLength(before.body),
        onlineBytes: Buffer.byteLength(online.body),
        allTrashBytes: Buffer.byteLength(JSON.stringify({ pages: allTrash, more: false })),
        onlineMs: Number(onlineMs.toFixed(2)),
      }),
    );
  } finally {
    await app.close();
    db.$client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
