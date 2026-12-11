import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { cleanOrphanFiles, insertAttachment } from "../src/attachments.js";
import { fileStore } from "../src/files.js";
import { expireCoverDrafts } from "../src/mobile/assets/covers.js";
import { makeApp, setupAdmin } from "./helpers.js";
import { catalogSpace } from "./fixtures/mobile-catalog.js";

let app: FastifyInstance;

afterEach(async () => {
  vi.restoreAllMocks();
  if (!app) return;
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

async function fixture() {
  app = await makeApp();
  const admin = await setupAdmin(app);
  const space = await catalogSpace(admin, "Covers");
  const body = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x".repeat(20_000) }] }] });
  const sql = app.db.$client;
  const insert = sql.prepare("INSERT INTO pages(id, workspace_id, title, created_at, updated_at, content_json) VALUES (?, ?, 'p', 1, 1, ?)");
  sql.transaction(() => {
    for (let i = 0; i < 128; i++) insert.run(randomUUID(), space, body);
  })();
  const pageId = await admin.createPage(space, "Attachment owner");
  const store = fileStore(app.config.dataDir);
  const scans: boolean[] = [];
  const prepare = sql.prepare.bind(sql);
  vi.spyOn(sql, "prepare").mockImplementation((query) => {
    if (/\b(content_json|page_snapshots)\b/.test(query)) scans.push(sql.inTransaction);
    return prepare(query);
  });
  return { admin, pageId, sql, store, scans };
}

it("sweeps orphaned blobs without scanning page bodies or history", async () => {
  const { store, scans } = await fixture();
  const ids = await Promise.all(
    Array.from({ length: 10 }, async () => {
      const id = randomUUID();
      await store.putBuffer(id, Buffer.from("orphan"));
      return id;
    }),
  );
  expect(await cleanOrphanFiles(app.db, app.config.dataDir)).toBe(ids.length);
  expect(await Promise.all(ids.map((id) => store.size(id)))).toEqual(ids.map(() => null));
  expect(scans).toEqual([]);
});

it("scans draft references once before opening the write transaction", async () => {
  const { pageId, sql, store, scans } = await fixture();
  const insert = sql.prepare("INSERT INTO mobile_cover_drafts(attachment_id, session_id, expires_at) VALUES (?, 'session', 1)");
  const ids = await Promise.all(
    Array.from({ length: 10 }, async () => {
      const id = randomUUID();
      await store.putBuffer(id, Buffer.from("draft"));
      insertAttachment(app.db, { id, pageId, filename: "image", mimeType: "image/png", size: 5 });
      insert.run(id);
      return id;
    }),
  );
  await expireCoverDrafts(app, 2);
  expect(scans).toEqual([false]);
  expect(await Promise.all(ids.map((id) => store.size(id)))).toEqual(ids.map(() => null));
  expect(sql.prepare("SELECT count(*) FROM mobile_cover_drafts").pluck().get()).toBe(0);
});
