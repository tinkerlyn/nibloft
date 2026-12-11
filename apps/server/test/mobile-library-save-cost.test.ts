import { rmSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { libraryMetadataPublisher } from "../src/mobile/library/metadata.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { makeApp, setupAdmin, Client } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
  rmSync(app.config.dataDir, { recursive: true, force: true });
});

it("bounds repeated save work to one queued row per page and preserves the replay journal without an active subscriber", async () => {
  const db = app.db.$client;
  const ws = await admin.personalWorkspace();
  const ids: string[] = [];
  for (let i = 0; i < 50; i++) ids.push(await admin.createPage(ws, `Page ${i}`));
  const save = db.prepare("UPDATE pages SET content_json = ?, updated_at = ?, updated_by = NULL WHERE id = ?");
  const doc = (n: number) => JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `typed ${n}` }] }] });
  const run = (rounds: number) => {
    for (let n = 0; n < rounds; n++) save.run(doc(n), Date.now() + n, ids[n % ids.length]);
  };
  const count = (table: string) => db.prepare<[], number>(`SELECT count(*) FROM ${table}`).pluck().get();
  const events = () => db.prepare<[], number>("SELECT seq FROM mobile_library_metadata_clock WHERE id = 1").pluck().get();
  run(2_000);
  expect(count("mobile_library_link_work")).toBe(ids.length);
  expect(count("mobile_library_page_metadata")).toBe(ids.length);
  const publish = libraryMetadataPublisher(app.db);
  expect(publish(Date.now() + 61_000)).toBe(ids.length);
  expect(events()).toBe(0);
  expect((await admin.patch("/api/auth/me", { name: "Changed without a device" })).statusCode).toBe(200);
  expect(events()).toBe(0);

  const anon = new Client(app);
  const device = await signInDevice(anon, admin);
  const auth = bearer(device.access_token);
  const opted = await anon.request("GET", "/api/mobile/v1/catalog/snapshot?libraryMetadata=1", undefined, auth);
  expect(opted.statusCode, opted.body).toBe(200);
  const metadata = opted.json().entries.find((entry: { id: string }) => entry.id === ids[0]).library;
  expect(metadata.updatedByName).toBe("Changed without a device");
  run(2_000);
  expect(publish(Date.now() + 61_000)).toBe(ids.length);
  expect(events()).toBe(ids.length);
  db.prepare("UPDATE mobile_device_sessions SET revoked_at = ?").run(Date.now());
  run(2_000);
  expect(publish(Date.now() + 61_000)).toBe(ids.length);
  expect(events()).toBe(ids.length);
});

it("keeps ordinary row imports out of the index queue and skips their scope writes without a reader", async () => {
  const db = app.db.$client;
  const workspace = await admin.personalWorkspace();
  const database = (await admin.post("/api/databases", { workspaceId: workspace, title: "Batch rows" })).json().database.id;
  const clock = db.prepare<[], number>("SELECT seq FROM mobile_library_link_access WHERE id = 1").pluck();
  const work = db.prepare<[], number>("SELECT count(*) FROM mobile_library_link_work").pluck();
  const insert = db.prepare("INSERT INTO pages(id, workspace_id, parent_id, title, kind) VALUES (?, ?, ?, '', 'row')");
  const before = clock.get()!;
  const queued = work.get()!;
  for (let i = 0; i < 50; i++) insert.run(`import-row-${i}`, workspace, database);
  expect(clock.get()).toBe(before);
  expect(work.get()).toBe(queued);
  const anon = new Client(app);
  const auth = bearer((await signInDevice(anon, admin)).access_token);
  const first = await anon.post("/api/mobile/v1/library/links", {}, auth);
  expect(first.statusCode, first.body).toBe(200);
  const queuedWithReader = work.get()!;
  insert.run("import-row-50", workspace, database);
  expect(clock.get()).toBeGreaterThan(before);
  expect(work.get()).toBe(queuedWithReader);
});
