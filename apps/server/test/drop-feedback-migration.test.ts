import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { buildApp } from "../src/app.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { Client } from "./helpers.js";

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
const drop = "0094_drop_feedback";
const journal = JSON.parse(fs.readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: { tag: string; when: number }[] };
const env = { APP_SECRET: "test-secret-0123456789", APP_URL: "http://localhost:3000", DEMO_PAGE: "false", UPDATE_CHECK: "false" };

function migrationFolder(dir: string, entries: typeof journal.entries) {
  fs.mkdirSync(path.join(dir, "meta"), { recursive: true });
  for (const { tag } of entries) fs.copyFileSync(path.join(migrations, tag + ".sql"), path.join(dir, tag + ".sql"));
  fs.writeFileSync(path.join(dir, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  fs.symlinkSync(path.join(migrations, "mobile"), path.join(dir, "mobile"), "dir");
  return dir;
}

/** Tables, indexes, triggers and views of the feature. */
const leftovers = (raw: Database.Database) =>
  raw.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'feedback%' OR tbl_name LIKE 'feedback%' OR sql LIKE '%feedback\\_%' ESCAPE '\\' ORDER BY name").pluck().all()
    // The delivery feedback of push notifications, on the iPad's own tables.
    .filter((name) => !String(name).startsWith("mobile_push_"));
const accounts = (raw: Database.Database) => raw.prepare("SELECT id, email, password_hash FROM users ORDER BY id").all();

it("is applied after every earlier migration", () => {
  const index = journal.entries.findIndex(({ tag }) => tag === drop);
  expect(Math.max(...journal.entries.slice(0, index).map(({ when }) => when))).toBeLessThan(journal.entries[index]!.when);
});

it("leaves nothing of the feature in a fresh database", () => {
  const db = openDb(":memory:");
  try {
    expect(leftovers(db.$client)).toEqual([]);
  } finally {
    db.$client.close();
  }
});

it("drops the tables with their rows on upgrade, keeps the accounts, and accounts can still be deleted", { timeout: 30_000 }, async () => {
  const dir = makeTestTempDir("drop-feedback-migration-");
  const file = path.join(dir, "nibloft.db");
  try {
    vi.stubEnv("MIGRATIONS_DIR", migrationFolder(path.join(dir, "old"), journal.entries.filter(({ tag }) => tag < drop)));
    const { $client: raw } = openDb(file);
    vi.unstubAllEnvs();
    expect(raw.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'feedback%'").pluck().all()).toHaveLength(7);
    for (const [index, user] of ["admin", "member"].entries()) {
      raw.prepare("INSERT INTO users (id, name, email, password_hash, role) VALUES (?, ?, ?, 'unused', ?)").run(user, user, `${user}@example.test`, user);
      raw.prepare("INSERT INTO feedback_submissions VALUES (?, ?, 'bug', 'Title', 'Body', NULL, '2026-12-21')").run(`report-${index}`, user);
      raw.prepare("INSERT INTO feedback_attachments VALUES (?, ?, ?, 'screen.png', ?, '2026-12-21')").run(`file-${index}`, user, `report-${index}`, Buffer.alloc(5000, 1));
      raw.prepare("INSERT INTO feedback_operations VALUES (?, 'op', 'hash', ?, NULL, '2026-12-21')").run(user, `report-${index}`);
      raw.prepare("INSERT INTO feedback_follows VALUES (?, 'post', '2026-12-21')").run(user);
      raw.prepare("INSERT INTO feedback_preferences VALUES (?, 1, 0)").run(user);
      raw.prepare("INSERT INTO feedback_webhook_events VALUES (?, '2026-12-21')").run(`event-${index}`);
      raw.prepare("INSERT INTO feedback_notifications VALUES (?, ?, ?, 'post', NULL, 'status', 0, '2026-12-21')").run(`notice-${index}`, user, `event-${index}`);
    }
    const before = accounts(raw);
    raw.close();

    const db = openDb(file);
    const app = await buildApp({ db, config: loadConfig({ ...env, DATA_DIR: dir }), mailSender: async () => undefined });
    try {
      expect(leftovers(db.$client)).toEqual([]);
      expect(db.$client.pragma("foreign_key_check")).toEqual([]);
      expect(db.$client.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
      expect(accounts(db.$client)).toEqual(before);
      const admin = new Client(app);
      admin.cookie = `${SESSION_COOKIE}=${createSession(db, "admin").token}`;
      const removed = await admin.request("DELETE", "/api/admin/users/member", { email: "member@example.test" });
      expect(removed.statusCode, removed.body).toBe(200);
      expect(db.$client.prepare("SELECT count(*) FROM users WHERE id = 'member'").pluck().get()).toBe(0);
    } finally {
      await app.close();
      db.$client.close();
    }
  } finally {
    vi.unstubAllEnvs();
    removeTestTempDirSync(dir);
  }
});
