import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { openDb } from "../src/db/index.js";
import { addMobileMigrations } from "./old-migrations.js";

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
const clearFlag = "0068_clear_interrupted_sync_flag";
const journal = JSON.parse(fs.readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };

function migrationFolder(dir: string, entries: typeof journal.entries) {
  fs.mkdirSync(path.join(dir, "meta"), { recursive: true });
  for (const { tag } of entries) fs.copyFileSync(path.join(migrations, tag + ".sql"), path.join(dir, tag + ".sql"));
  fs.writeFileSync(path.join(dir, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  addMobileMigrations(dir, entries);
  return dir;
}

const clocks = (raw: Database.Database) =>
  raw.prepare("SELECT sync_clock AS syncClock, json_extract(field_clock, '$.title') AS titleClock FROM pages WHERE id = 'page'").get() as {
    syncClock: number;
    titleClock: number | null;
  };
const rename = (raw: Database.Database, title: string) => raw.prepare("UPDATE pages SET title = ? WHERE id = 'page'").run(title);
const state = (raw: Database.Database) => raw.prepare("SELECT key, value FROM sync_state ORDER BY key").all();

it("clears the sync flag an interrupted desktop push left set, so the clocks advance again", () => {
  const dir = makeTestTempDir("sync-applying-migration-");
  const file = path.join(dir, "test.db");
  try {
    vi.stubEnv(
      "MIGRATIONS_DIR",
      migrationFolder(
        path.join(dir, "old"),
        journal.entries.filter(({ tag }) => tag < clearFlag),
      ),
    );
    const old = openDb(file);
    vi.unstubAllEnvs();
    const raw = old.$client;
    raw.exec(`
      INSERT INTO workspaces (id, name, kind) VALUES ('team', 'Team', 'shared');
      INSERT INTO pages (id, workspace_id, title) VALUES ('page', 'team', 'Before');
      UPDATE pages SET sync_clock = 1, field_clock = json_object('title', 1) WHERE id = 'page';
      -- What the old desktop sync left after a kill between setting the flag and clearing it, next to keys it must keep.
      INSERT INTO sync_state (key, value) VALUES ('applying', 'desktop-peer'), ('evicting_page', 'kept'), ('upload:abc', 'kept');
    `);
    rename(raw, "While stuck");
    expect(clocks(raw)).toEqual({ syncClock: 1, titleClock: 1 });
    raw.close();

    const upgraded = openDb(file);
    try {
      expect(state(upgraded.$client)).toEqual([
        { key: "applying", value: null },
        { key: "evicting_page", value: "kept" },
        { key: "upload:abc", value: "kept" },
      ]);
      rename(upgraded.$client, "After");
      const after = clocks(upgraded.$client);
      expect(after.syncClock).toBeGreaterThan(1);
      expect(after.titleClock).toBe(after.syncClock);
    } finally {
      upgraded.$client.close();
    }
  } finally {
    vi.unstubAllEnvs();
    removeTestTempDirSync(dir);
  }
});

it("leaves a fresh database without the flag and stamping clocks", () => {
  const db = openDb(":memory:");
  try {
    const raw = db.$client;
    expect(state(raw)).toEqual([]);
    raw.exec(`
      INSERT INTO workspaces (id, name, kind) VALUES ('team', 'Team', 'shared');
      INSERT INTO pages (id, workspace_id, title) VALUES ('page', 'team', 'Before');
    `);
    rename(raw, "After");
    expect(clocks(raw).syncClock).toBeGreaterThan(0);
  } finally {
    db.$client.close();
  }
});
