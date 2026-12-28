import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { openDb } from "../src/db/index.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * Drizzle applies a migration only when its `when` is later than that of the last one a database has, and says nothing
 * about the others. Migrations written on a branch must therefore come after every one that may be deployed first.
 */
const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
const journal = JSON.parse(fs.readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: { tag: string; when: number }[] };
const published = "0070_public_link_views";

afterEach(() => void vi.unstubAllEnvs());

it("lists migrations in the order Drizzle applies them", () => {
  for (const [i, entry] of journal.entries.entries()) {
    const before = journal.entries[i - 1];
    if (!before) continue;
    expect(entry.when, `${entry.tag} is later than ${before.tag}`).toBeGreaterThan(before.when);
    expect(entry.tag > before.tag, `${entry.tag} is numbered after ${before.tag}`).toBe(true);
  }
});

/** The migrations of a server released with 0070 as its last one, whose last one for the iPad was 0035. */
function releasedMigrations(dir: string) {
  const last = journal.entries.findIndex(({ tag }) => tag === published);
  expect(last).toBeGreaterThan(0);
  const entries = journal.entries.slice(0, last + 1);
  fs.mkdirSync(path.join(dir, "meta"), { recursive: true });
  fs.writeFileSync(path.join(dir, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  for (const { tag } of entries) fs.copyFileSync(path.join(migrations, `${tag}.sql`), path.join(dir, `${tag}.sql`));
  fs.cpSync(path.join(migrations, "mobile"), path.join(dir, "mobile"), { recursive: true });
  const mobile = JSON.parse(fs.readFileSync(path.join(dir, "mobile/journal.json"), "utf8")) as string[];
  const lastMobile = mobile.indexOf("0035_s05b_catalog_reader_positions");
  expect(lastMobile).toBeGreaterThan(0);
  for (const tag of mobile.splice(lastMobile + 1)) for (const type of ["sql", "json"]) fs.rmSync(path.join(dir, `mobile/${tag}.${type}`));
  fs.writeFileSync(path.join(dir, "mobile/journal.json"), JSON.stringify(mobile));
  return { dir, count: entries.length };
}

const schemaOf = (db: Database.Database) => db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all();
const applied = (db: Database.Database) => db.prepare("SELECT created_at FROM __drizzle_migrations ORDER BY id").pluck().all();

it("brings a database that already has the published views of public links up to date, with its rows", () => {
  const dir = makeTestTempDir("public-link-views-migration-");
  const file = path.join(dir, "database.sqlite");
  try {
    const released = releasedMigrations(path.join(dir, "released"));
    vi.stubEnv("MIGRATIONS_DIR", released.dir);
    const { $client: old } = openDb(file);
    vi.unstubAllEnvs();
    old.exec(`
      INSERT INTO users (id, name, email, password_hash) VALUES ('owner', 'Owner', 'owner@example.test', 'fixture');
      INSERT INTO workspaces (id, name, kind, created_by) VALUES ('space', 'Space', 'shared', 'owner');
      INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('space', 'owner', 'owner');
      INSERT INTO pages (id, workspace_id, title, kind, parent_id, created_by) VALUES
        ('page', 'space', 'Page', 'page', NULL, 'owner'), ('db', 'space', 'Tasks', 'database', 'page', 'owner'),
        ('row', 'space', 'Task', 'row', 'db', 'owner'), ('open', 'space', 'Ideas', 'database', NULL, 'owner'), ('old', 'space', 'Old', 'page', NULL, 'owner');
      INSERT INTO database_views (id, database_id, name, type) VALUES ('board', 'db', 'Board', 'board'), ('internal', 'db', 'Internal', 'table'), ('list', 'open', 'List', 'table');
      INSERT INTO public_links (page_id, token, include_subpages, views, whole_databases, password_hash, expires_at, created_by) VALUES
        ('page', 'chosen', 1, '{"db":["board"]}', 0, 'hash', 1900000000000, 'owner'),
        ('open', 'whole', 0, '{"open":[]}', 1, NULL, NULL, 'owner');
      INSERT INTO public_links (page_id, token, created_by) VALUES ('old', 'untouched', 'owner');
    `);
    const tables = ["users", "workspaces", "workspace_members", "pages", "database_views", "public_links"].map((table) => ({
      table,
      columns: (old.pragma(`table_info(${table})`) as { name: string }[]).map(({ name }) => `"${name}"`).join(", "),
    }));
    const rows = (db: Database.Database) => Object.fromEntries(tables.map(({ table, columns }) => [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY rowid`).all()]));
    const before = rows(old);
    expect(before.public_links).toHaveLength(3);
    expect(applied(old)).toHaveLength(released.count);
    old.close();

    const { $client: db } = openDb(file);
    const { $client: fresh } = openDb(":memory:");
    try {
      expect(applied(db)).toEqual(journal.entries.map(({ when }) => when));
      expect(rows(db)).toEqual(before);
      expect(schemaOf(db)).toEqual(schemaOf(fresh));
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
      fresh.close();
    }
  } finally {
    removeTestTempDirSync(dir);
  }
});
