import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { buildApp } from "../src/app.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { Client } from "./helpers.js";
import { addMobileMigrations } from "./old-migrations.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
const tag = "0096_item_keys";
const journal = JSON.parse(fs.readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: { tag: string; when: number }[] };

let dir = "";
afterEach(() => {
  vi.unstubAllEnvs();
  if (dir) removeTestTempDirSync(dir);
});

/** The migrations a server had before this one. */
function olderMigrations() {
  const old = path.join(dir, "old");
  const entries = journal.entries.slice(
    0,
    journal.entries.findIndex((entry) => entry.tag === tag),
  );
  fs.mkdirSync(path.join(old, "meta"), { recursive: true });
  for (const entry of entries) fs.copyFileSync(path.join(migrations, `${entry.tag}.sql`), path.join(old, `${entry.tag}.sql`));
  fs.writeFileSync(path.join(old, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  addMobileMigrations(old, entries);
  return old;
}

it("is applied after every earlier migration", () => {
  const index = journal.entries.findIndex((entry) => entry.tag === tag);
  expect(Math.max(...journal.entries.slice(0, index).map(({ when }) => when))).toBeLessThan(journal.entries[index]!.when);
});

it("numbers nothing anew, and counts on after the highest number, the trash included", async () => {
  dir = makeTestTempDir("nibloft-item-keys-migration-");
  const file = path.join(dir, "nibloft.db");
  vi.stubEnv("MIGRATIONS_DIR", olderMigrations());
  const { $client: old } = openDb(file);
  vi.unstubAllEnvs();
  old.exec(`
    INSERT INTO users (id, name, email, password_hash, role) VALUES ('admin', 'Admin', 'admin@example.test', 'unused', 'admin');
    INSERT INTO workspaces (id, name, kind) VALUES ('space', 'Space', 'shared');
    INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('space', 'admin', 'owner');
    INSERT INTO pages (id, workspace_id, kind, title, position, created_by) VALUES ('items', 'space', 'database', 'Items', 0, 'admin'), ('empty', 'space', 'database', 'Empty', 1, 'admin');
    INSERT INTO database_properties (id, database_id, name, type, config, position) VALUES
      ('title', 'items', 'Name', 'title', '{}', 0), ('task', 'items', 'Ref', 'unique_id', '{"prefix":"TASK"}', 1), ('plain', 'items', 'No.', 'unique_id', '{}', 2),
      ('amount', 'items', 'Amount', 'number', '{}', 3), ('title-2', 'empty', 'Name', 'title', '{}', 0), ('first', 'empty', 'ID', 'unique_id', '{}', 1);
    INSERT INTO database_views (id, database_id, name, type, position) VALUES ('view', 'items', 'Table', 'table', 0), ('view-2', 'empty', 'Table', 'table', 0);
  `);
  const insert = old.prepare(
    "INSERT INTO pages (id, workspace_id, parent_id, kind, title, position, created_by, created_at, deleted_at, template, props) VALUES (?, 'space', 'items', 'row', ?, ?, 'admin', ?, ?, ?, ?)",
  );
  const rows: [id: string, props: object | null, state?: "trashed" | "template"][] = [
    ["seven", { task: 7, plain: 1, amount: 5000 }],
    ["two", { task: 2, plain: 2 }],
    // Notion brought a number that a row added here had already.
    ["seven-too", { task: 7, plain: 3 }],
    ["none", null],
    ["trashed", { task: 40, plain: 4 }, "trashed"],
    ["template", { task: 90, amount: 1 }, "template"],
  ];
  rows.forEach(([id, props, state], i) =>
    insert.run(id, id, i, 1000 + i, state === "trashed" ? Date.now() : null, state === "template" ? 1 : 0, props && JSON.stringify(props)),
  );
  const cells = "SELECT id, props, updated_at FROM pages ORDER BY id";
  const before = old.prepare(cells).all();
  old.close();

  const db = openDb(file);
  const app = await buildApp({
    db,
    config: loadConfig({ APP_SECRET: "test-secret-0123456789", APP_URL: "http://localhost:3000", DATA_DIR: dir, DEMO_PAGE: "false", UPDATE_CHECK: "false" }),
    mailSender: async () => undefined,
  });
  try {
    expect(db.$client.prepare(cells).all()).toEqual(before);
    expect(db.$client.prepare("SELECT property_id, prefix, project_id, next FROM id_counters ORDER BY property_id").all()).toEqual([
      { property_id: "first", prefix: "", project_id: null, next: 1 },
      { property_id: "plain", prefix: "", project_id: null, next: 5 },
      { property_id: "task", prefix: "", project_id: null, next: 41 },
    ]);
    expect(db.$client.prepare("SELECT key, number, page_id, current FROM item_keys WHERE property_id = 'task' ORDER BY number").all()).toEqual([
      { key: "2", number: 2, page_id: "two", current: 1 },
      { key: "7", number: 7, page_id: "seven", current: 1 },
      { key: "40", number: 40, page_id: "trashed", current: 1 },
    ]);
    expect(db.$client.pragma("foreign_key_check")).toEqual([]);

    const admin = new Client(app);
    admin.cookie = `${SESSION_COOKIE}=${createSession(db, "admin").token}`;
    const shown = async () =>
      (await admin.get("/api/databases/items/export")).body
        .replace(/^\uFEFF/, "")
        .trim()
        .split(/\r?\n/)
        .map((line) => line.split(",").slice(0, 3).join());
    expect(await shown()).toEqual(["Name,Ref,No.", "seven,TASK-7,1", "two,TASK-2,2", "seven-too,TASK-7,3", "none,,"]);
    // A saved filter on the number finds the same rows.
    const above = await admin.post("/api/databases/items/query", { filters: [{ propertyId: "task", operator: "gt", value: 5 }] });
    expect(above.json().rows.map((row: { id: string }) => row.id)).toEqual(["seven", "seven-too"]);

    const added = await admin.post("/api/databases/items/rows", { title: "new" });
    expect(added.json().row.values).toMatchObject({ task: 41, plain: 5 });
    expect((await admin.post("/api/databases/empty/rows", {})).json().row.values).toMatchObject({ first: 1 });
    expect((await admin.post("/api/pages/trashed/restore")).statusCode).toBe(200);
    // A row from before without a number gets one with its next change.
    expect((await admin.patch("/api/databases/items/rows/none", { values: { amount: 1 } })).statusCode).toBe(200);
    expect(await shown()).toEqual([
      "Name,Ref,No.",
      "seven,TASK-7,1",
      "two,TASK-2,2",
      "seven-too,TASK-7,3",
      "none,TASK-42,6",
      "trashed,TASK-40,4",
      "new,TASK-41,5",
    ]);
  } finally {
    await app.close();
    db.$client.close();
  }
});
