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
import { addMobileMigrations } from "./old-migrations.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
const drop = "0094_drop_feedback";
const journal = JSON.parse(fs.readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: { tag: string; when: number }[] };
const env = { APP_SECRET: "test-secret-0123456789", APP_URL: "http://localhost:3000", DEMO_PAGE: "false", UPDATE_CHECK: "false" };

function migrationFolder(dir: string, entries: typeof journal.entries) {
  fs.mkdirSync(path.join(dir, "meta"), { recursive: true });
  for (const { tag } of entries) fs.copyFileSync(path.join(migrations, tag + ".sql"), path.join(dir, tag + ".sql"));
  fs.writeFileSync(path.join(dir, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  addMobileMigrations(dir, entries);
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

it("drops the tables with their rows on upgrade, keeps the accounts, and accounts can still be deleted", { timeout: 60_000 }, async () => {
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

// With one, the upgrade writes too little for SQLite to checkpoint by itself.
it.each([1, 20])("erases the text and screenshots of %i report(s) from the database file and its WAL", (reports) => {
  const dir = makeTestTempDir("erase-feedback-migration-");
  const file = path.join(dir, "nibloft.db");
  // Each stretch of 32 bytes carries a mark, so that a leftover of any page shows.
  const marked = (mark: string, length: number) => Array.from({ length }, (_, i) => `${mark}-${i}`.padEnd(32, ".")).join("");
  const marks = ["report-title-mark", "report-body-mark", "screenshot-mark", "screenshot-name-mark"];
  /** The marks that can be read in the files as they are on disk. */
  const readable = () => {
    const bytes = Buffer.concat([file, `${file}-wal`].filter((name) => fs.existsSync(name)).map((name) => fs.readFileSync(name)));
    return marks.filter((mark) => bytes.includes(mark));
  };
  try {
    vi.stubEnv("MIGRATIONS_DIR", migrationFolder(path.join(dir, "old"), journal.entries.filter(({ tag }) => tag < drop)));
    const { $client: raw } = openDb(file);
    vi.unstubAllEnvs();
    raw.exec("INSERT INTO users (id, name, email, password_hash) VALUES ('member', 'Member', 'member@example.test', 'unused')");
    for (let i = 1; i <= reports; i++) {
      // Reports within a page and over several, and screenshots of 32 to 640 kB.
      raw.prepare("INSERT INTO feedback_submissions VALUES (?, 'member', 'bug', ?, ?, NULL, '2026-12-21')").run(`report-${i}`, `report-title-mark-${i}`, marked("report-body-mark", i * 40));
      raw
        .prepare("INSERT INTO feedback_attachments VALUES (?, 'member', ?, ?, ?, '2026-12-21')")
        .run(`file-${i}`, `report-${i}`, `screenshot-name-mark-${i}.png`, Buffer.from(marked("screenshot-mark", i * 1000)));
    }
    raw.close();
    expect(readable()).toEqual(marks);

    const { $client: upgraded } = openDb(file);
    try {
      // The server is still running: nothing waits for it to stop.
      expect(readable()).toEqual([]);
      expect(upgraded.pragma("secure_delete", { simple: true })).toBe(0);
      expect(upgraded.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
      expect(upgraded.prepare("SELECT name FROM users").pluck().all()).toEqual(["Member"]);
    } finally {
      upgraded.close();
    }
    expect(readable()).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    removeTestTempDirSync(dir);
  }
});
