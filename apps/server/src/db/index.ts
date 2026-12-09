import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { migrateMobile } from "./mobile-migrations.js";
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
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("synchronous = FULL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  const db = drizzle(sqlite, { schema }) as Db;
  migrate(db, { migrationsFolder: migrations.drizzle });
  migrateMobile(sqlite, migrations.mobile);
  sqlite
    .transaction(() => {
      sqlite
        .prepare("UPDATE sync_instance SET incarnation = ?, rotated_at = ?, rotate_on_start = 0 WHERE id = 1 AND (rotate_on_start = 1 OR ? = 1)")
        .run(randomBytes(16).toString("hex"), Date.now(), Number(process.env.NIBLOFT_ROTATE_SYNC_INCARNATION === "1"));
    })
    .immediate();
  return db;
}

export { schema };
