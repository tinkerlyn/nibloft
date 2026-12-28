import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { writeInitialContent } from "../src/collab.js";
import { openDb } from "../src/db/index.js";
import { listPageMentions } from "../src/mentions.js";
import { addMobileMigrations } from "./old-migrations.js";

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
const excerptMigration = "0066_mention_excerpt_source";
const journal = JSON.parse(fs.readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as {
  entries: { tag: string }[];
};
const oldEntries = journal.entries.filter(({ tag }) => tag < excerptMigration);
/** This migration and the ones after it. */
const upgrades = journal.entries.length - oldEntries.length;

function migrationFolder(dir: string, entries: typeof oldEntries) {
  fs.mkdirSync(path.join(dir, "meta"), { recursive: true });
  for (const { tag } of entries) fs.copyFileSync(path.join(migrations, tag + ".sql"), path.join(dir, tag + ".sql"));
  fs.writeFileSync(path.join(dir, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  addMobileMigrations(dir, entries);
  return dir;
}

const paragraph = (label: string, mentionId: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [
    { type: "text", text: label },
    { type: "userMention", attrs: { id: mentionId, userId: "reader", name: "Alice" } },
    { type: "text", text: " about " },
    { type: "pageLink", attrs: { pageId: "field", title: "Field itinerary" } },
  ] }],
});
const emptyDoc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Rewritten" }] }] };
const columns = (raw: Database.Database) => raw.prepare("PRAGMA table_info(page_mentions)").all().map((row) => (row as { name: string }).name);
const countMigrations = (raw: Database.Database) => raw.prepare("SELECT count(*) FROM __drizzle_migrations").pluck().get();
const schema = (raw: Database.Database) => raw.prepare("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string; sql: string }[];

it("changes only the page_mentions schema in the excerpt-source migration", () => {
  const dir = makeTestTempDir("mention-excerpt-schema-");
  const raw = new Database(":memory:");
  try {
    const db = drizzle(raw);
    migrate(db, { migrationsFolder: migrationFolder(path.join(dir, "old"), oldEntries) });
    const otherObjects = () => schema(raw).filter(({ name }) => name !== "page_mentions");
    const before = otherObjects();
    expect(columns(raw)).not.toContain("excerpt_source");
    const throughExcerpt = journal.entries.filter(({ tag }) => tag <= excerptMigration);
    migrate(db, { migrationsFolder: migrationFolder(path.join(dir, "through-excerpt"), throughExcerpt) });
    expect(countMigrations(raw)).toBe(oldEntries.length + 1);
    expect(columns(raw)).toContain("excerpt_source");
    expect(otherObjects()).toEqual(before);
  } finally {
    raw.close();
    removeTestTempDirSync(dir);
  }
});

it("upgrades legacy mention rows, persists both verification outcomes, and keeps main's writes compatible", { timeout: 30_000 }, () => {
  const dir = makeTestTempDir("mention-excerpt-migration-");
  const file = path.join(dir, "test.db");
  try {
    vi.stubEnv("MIGRATIONS_DIR", migrationFolder(path.join(dir, "old"), oldEntries));
    const old = openDb(file);
    vi.unstubAllEnvs();
    const raw = old.$client;
    const applied = countMigrations(raw) as number;
    expect(columns(raw)).not.toContain("excerpt_source");
    raw.exec(`
      INSERT INTO users (id, name, email, password_hash) VALUES ('reader', 'Alice', 'reader@example.test', 'unused');
      INSERT INTO workspaces (id, name, kind) VALUES ('team', 'Team', 'shared'), ('private', 'Private', 'personal');
      INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('team', 'reader', 'viewer');
      INSERT INTO pages (id, workspace_id, title) VALUES
        ('guide', 'team', 'Guide'), ('edited', 'team', 'Edited'), ('saved', 'team', 'Saved'), ('field', 'private', 'Field itinerary');
    `);
    const store = raw.prepare("UPDATE pages SET content_json = ? WHERE id = ?");
    store.run(JSON.stringify(paragraph("Ask ", "ask")), "guide");
    store.run(JSON.stringify(paragraph("Tell ", "tell")), "edited");
    store.run(JSON.stringify(paragraph("Ask ", "save")), "saved");
    raw.exec(`
      INSERT INTO page_mentions (id, page_id, mention_id, user_id, excerpt) VALUES
        ('verified', 'guide', 'ask', 'reader', 'Ask @Alice about Field itinerary'),
        ('unverified', 'edited', 'tell', 'reader', 'Ask @Alice about Field itinerary'),
        ('save-first', 'saved', 'save', 'reader', 'Ask @Alice about Field itinerary');
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
      INSERT INTO page_mentions (id, page_id, mention_id, user_id, excerpt, created_at)
      SELECT 'old-' || i, 'edited', 'bulk-' || i, 'reader', 'Old notification', 0 FROM n;
    `);
    raw.close();

    const start = performance.now();
    const upgraded = openDb(file);
    const elapsed = performance.now() - start;
    const sqlite = upgraded.$client;
    try {
      expect(countMigrations(sqlite)).toBe(applied + upgrades);
      expect(sqlite.prepare("SELECT count(*) FROM page_mentions WHERE excerpt_source IS NULL").pluck().get()).toBe(100_003);
      // A save can arrive before the first list since the upgrade.
      upgraded.transaction((tx) => writeInitialContent(tx, "saved", emptyDoc));
      const excerpts = () => Object.fromEntries(listPageMentions(upgraded, "reader", "en").map(({ id, excerpt }) => [id, excerpt]));
      expect(excerpts()).toMatchObject({ verified: "Ask @Alice about", unverified: "", "save-first": "Ask @Alice about" });
      expect(JSON.parse(sqlite.prepare("SELECT excerpt_source FROM page_mentions WHERE id = 'unverified'").pluck().get() as string))
        .toEqual({ type: "text", text: "" });
      upgraded.transaction((tx) => writeInitialContent(tx, "guide", emptyDoc));
      upgraded.transaction((tx) => writeInitialContent(tx, "edited", paragraph("Ask ", "tell")));
      expect(excerpts()).toMatchObject({ verified: "Ask @Alice about", unverified: "", "save-first": "Ask @Alice about" });
      // Main's inserts omit the new column.
      sqlite.exec(`
        INSERT INTO pages (id, workspace_id, title) VALUES ('compat', 'team', 'Compatible');
        UPDATE pages SET parent_id = 'guide', deleted_at = 1 WHERE id = 'compat';
        INSERT INTO page_mentions (id, page_id, mention_id, user_id, excerpt)
        VALUES ('compat', 'compat', 'compat', 'reader', 'Older format');
      `);
      expect(sqlite.prepare("SELECT excerpt_source FROM page_mentions WHERE id = 'compat'").pluck().get()).toBeNull();
      if (process.env.PERSONAL_REFERENCE_COST) console.log({ legacyRows: 100_003, migrationMs: Math.round(elapsed) });
    } finally {
      sqlite.close();
    }
  } finally {
    vi.unstubAllEnvs();
    removeTestTempDirSync(dir);
  }
});

it("rolls back a failed excerpt-source migration and can retry", () => {
  const dir = makeTestTempDir("mention-excerpt-rollback-");
  const raw = new Database(":memory:");
  try {
    const old = migrationFolder(path.join(dir, "old"), oldEntries);
    migrate(drizzle(raw), { migrationsFolder: old });
    const applied = countMigrations(raw) as number;
    const broken = migrationFolder(path.join(dir, "broken"), journal.entries);
    fs.appendFileSync(path.join(broken, excerptMigration + ".sql"), "\n--> statement-breakpoint\nSELECT * FROM missing_fixture_table;");
    expect(() => migrate(drizzle(raw), { migrationsFolder: broken })).toThrow();
    expect(countMigrations(raw)).toBe(applied);
    expect(columns(raw)).not.toContain("excerpt_source");
    migrate(drizzle(raw), { migrationsFolder: migrations });
    expect(countMigrations(raw)).toBe(applied + upgrades);
    expect(columns(raw)).toContain("excerpt_source");
  } finally {
    raw.close();
    removeTestTempDirSync(dir);
  }
});
