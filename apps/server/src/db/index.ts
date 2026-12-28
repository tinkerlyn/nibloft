import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { migrateMobile } from "./mobile-migrations.js";
import { startMobileGeneration } from "../mobile/changes/generation.js";
import { checkRowScopes } from "./row-scopes.js";
import { installRowChangeRecorder } from "../row-changes.js";
import * as schema from "./schema.js";

export type Db = BetterSQLite3Database<typeof schema> & { $client: Database.Database };
/** A database or an open transaction. */
export type DbLike = BaseSQLiteDatabase<"sync", Database.RunResult, typeof schema>;

function findBundledMigrationsDir(): string | undefined {
  // Works from src/db (dev, tests) and from dist (bundled build).
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [path.join(here, "../../migrations"), path.join(here, "../migrations")]) {
    if (fs.existsSync(path.join(candidate, "meta/_journal.json"))) return candidate;
  }
}

function findMigrationsDirs() {
  const bundled = findBundledMigrationsDir();
  const override = process.env.MIGRATIONS_DIR;
  const drizzle = override ? path.resolve(override) : bundled;
  if (!drizzle) throw new Error("Migrations folder not found. Package the server's migrations directory or set MIGRATIONS_DIR.");
  const mobile = path.join(drizzle, "mobile");
  if (fs.existsSync(path.join(mobile, "journal.json"))) return { drizzle, mobile };

  const bundledMobile = bundled && path.join(bundled, "mobile");
  if (override && !fs.existsSync(mobile) && bundledMobile && fs.existsSync(path.join(bundledMobile, "journal.json"))) {
    console.warn("MIGRATIONS_DIR has no mobile directory. Using the mobile migrations bundled with the server.");
    return { drizzle, mobile: bundledMobile };
  }
  throw new Error(`Mobile migrations are missing at ${mobile}. Copy the complete migrations/mobile directory from this server release.`);
}

/** Opens (or creates) the SQLite database and applies pending migrations. Use ":memory:" in tests. */
export function openDb(file: string): Db {
  const migrations = findMigrationsDirs();
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const sqlite = new Database(file);
  try {
    sqlite.pragma("busy_timeout = 5000");
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("synchronous = FULL");
    sqlite.pragma("foreign_keys = ON");
    // Pages of the database kept in memory: 64 MB, filled as they are read (SQLite's default is 16 MB).
    sqlite.pragma("cache_size = -65536");
    // A large import makes the write log as large as itself; without a limit it keeps that size until the server restarts.
    sqlite.pragma("journal_size_limit = 67108864");
    const db = drizzle(sqlite, { schema }) as Db;
    migrate(db, { migrationsFolder: migrations.drizzle });
    // After an upgrade, move its writes into the database file and empty the WAL: until then, what a migration erased is
    // still in both. The connection is new, so any change so far comes from a migration.
    if (sqlite.prepare("SELECT total_changes()").pluck().get() !== 0) sqlite.pragma("wal_checkpoint(TRUNCATE)");
    migrateMobile(sqlite, migrations.mobile);
    checkRowScopes(sqlite);
    startMobileGeneration(sqlite, sqlite.name);
    installRowChangeRecorder(sqlite);
    return db;
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

export { schema };
