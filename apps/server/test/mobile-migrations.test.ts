import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { build } from "esbuild";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDb } from "../src/db/index.js";
import { migrateMobile, readMobileMigrationJournal } from "../src/db/mobile-migrations.js";

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
let dir: string;
let sqlite: Database.Database;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-mobile-migrations-"));
  sqlite = new Database(":memory:");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const write = (file: string, value: string) => fs.writeFileSync(path.join(dir, file), value);
const writeJournal = (...tags: string[]) => write("journal.json", JSON.stringify(tags));
const sha256 = (sql: string) => createHash("sha256").update(sql).digest("hex");
const writeMigration = (tag: string, sql: string, dependsOn: string[] = []) => {
  write(tag + ".sql", sql);
  write(tag + ".json", JSON.stringify({ sha256: sha256(sql), dependsOn }));
};
const applied = () => sqlite.prepare("SELECT tag FROM _nibloft_mobile_migrations ORDER BY tag").pluck().all();

it("checks allocations, dependencies and release checksums for all shipped mobile migrations", () => {
  const mobileDir = path.join(migrations, "mobile");
  const journal = readMobileMigrationJournal(mobileDir);
  expect(journal[0]).toBe("0001_s01_instance_id");
  expect(journal).toContain("0018_s13_push");
  migrate(drizzle(sqlite), { migrationsFolder: migrations });
  migrateMobile(sqlite, mobileDir, { strict: true });
  expect(applied()).toContain("0001_s01_instance_id");
});

it.each([
  ["0001_s01_first", "0001_s02_duplicate"],
  ["0002_s02_later", "0001_s01_earlier"],
])("rejects primary migration IDs that collide or go backward (%s, %s)", (a, b) => {
  writeJournal(a, b);
  expect(() => readMobileMigrationJournal(dir)).toThrow("Duplicate or out-of-order mobile migration ID");
});

it.each(["0001_s02_conflict", "0001.01_s02_wrong_owner", "0001.00_s01_wrong_sequence", "0001.03_s01_missing_record", "unlisted"])(
  "ignores a stray migration at runtime and rejects it in the strict test (%s)",
  (stray) => {
    writeJournal("0001_s01_first");
    writeMigration("0001_s01_first", "CREATE TABLE first (id INTEGER)");
    write(stray + ".sql", "CREATE TABLE conflict (id INTEGER)");
    const warn = vi.fn();
    migrateMobile(sqlite, dir, { warn });
    expect(warn).toHaveBeenCalledWith("Ignoring unallocated mobile migration: " + stray + ".sql");
    expect(applied()).toEqual(["0001_s01_first"]);
    expect(() => migrateMobile(sqlite, dir, { strict: true })).toThrow("Ignoring unallocated mobile migration");
  },
);

it("enforces unique follow-up slots in the checkout and across releases", () => {
  writeJournal("0001_s01_first");
  writeMigration("0001.01_s01_followup", "CREATE TABLE followup (id INTEGER)");
  writeMigration("0001.01_s01_collision", "CREATE TABLE collision (id INTEGER)");
  expect(() => migrateMobile(sqlite, dir, { strict: true })).toThrow("Duplicate mobile migration slot");

  fs.rmSync(path.join(dir, "0001.01_s01_collision.sql"));
  migrateMobile(sqlite, dir, { strict: true });
  fs.rmSync(path.join(dir, "0001.01_s01_followup.sql"));
  writeMigration("0001.01_s01_collision", "CREATE TABLE collision (id INTEGER)");
  expect(() => migrateMobile(sqlite, dir, { strict: true })).toThrow("Mobile migration slot already used");
});

it("applies a lower ID that ships later and rolls back a failed migration without reapplying earlier work", () => {
  writeJournal("0001_s01_first", "0002_s02_second", "0003_s03_third");
  writeMigration("0002_s02_second", "CREATE TABLE second (id INTEGER)");
  migrateMobile(sqlite, dir);
  expect(applied()).toEqual(["0002_s02_second"]);

  writeMigration("0001_s01_first", "CREATE TABLE first (id INTEGER)");
  writeMigration("0003_s03_third", "CREATE TABLE third (id INTEGER); SELECT id FROM missing;");
  expect(() => migrateMobile(sqlite, dir)).toThrow("no such table: missing");
  expect(applied()).toEqual(["0002_s02_second"]);

  writeMigration("0003_s03_third", "CREATE TABLE third (id INTEGER)");
  migrateMobile(sqlite, dir);
  expect(applied()).toEqual(["0001_s01_first", "0002_s02_second", "0003_s03_third"]);
  expect(() => migrateMobile(sqlite, dir)).not.toThrow();
});

it("runs declared dependencies first even when their slots sort later", () => {
  writeJournal("0001_s01_first", "0002_s02_second");
  writeMigration("0001_s01_first", "CREATE TABLE trace (step TEXT)");
  writeMigration("0001.01_s01_followup", "INSERT INTO trace VALUES ('follow-up')", ["0002_s02_second"]);
  writeMigration("0002_s02_second", "INSERT INTO trace VALUES ('dependency')", ["0001_s01_first"]);
  migrateMobile(sqlite, dir, { strict: true });
  expect(sqlite.prepare("SELECT step FROM trace ORDER BY rowid").pluck().all()).toEqual(["dependency", "follow-up"]);
});

it("rejects missing and cyclic dependencies without committing earlier work", () => {
  writeJournal("0001_s01_first", "0002_s02_second", "0003_s03_third");
  writeMigration("0001_s01_first", "CREATE TABLE first (id INTEGER)");
  writeMigration("0002_s02_second", "CREATE TABLE second (id INTEGER)", ["0003_s03_third"]);
  expect(() => migrateMobile(sqlite, dir)).toThrow("0002_s02_second needs 0003_s03_third");
  expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'first'").get()).toBeUndefined();

  writeMigration("0003_s03_third", "CREATE TABLE third (id INTEGER)", ["0002_s02_second"]);
  expect(() => migrateMobile(sqlite, dir)).toThrow("Missing or cyclic mobile migration dependencies");
  expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'first'").get()).toBeUndefined();
});

it("records the applied checksum, warns at boot about edits and rejects them in the strict test", () => {
  const tag = "0001_s01_first";
  const sql = "CREATE TABLE first (id INTEGER)";
  const warn = vi.fn();
  const checksum = () => sqlite.prepare("SELECT checksum FROM _nibloft_mobile_migrations WHERE tag = ?").pluck().get(tag);
  writeJournal(tag);
  writeMigration(tag, sql);
  migrateMobile(sqlite, dir);
  expect(checksum()).toBe(sha256(sql));

  write(tag + ".sql", "DROP TABLE first");
  migrateMobile(sqlite, dir, { warn });
  expect(warn).toHaveBeenCalledWith("Mobile migration " + tag + " differs from its checked-in checksum.");
  expect(() => migrateMobile(sqlite, dir, { strict: true })).toThrow("differs from its checked-in checksum");

  writeMigration(tag, "DROP TABLE first");
  expect(() => migrateMobile(sqlite, dir, { strict: true })).toThrow("has a different checksum in this database");
  expect(checksum()).toBe(sha256(sql));
  expect(sqlite.prepare("SELECT count(*) FROM first").pluck().get()).toBe(0);
});

it("backfills the checksum for the previous tag-only ledger without rerunning the migration", () => {
  writeJournal("0001_s01_first");
  const sql = "CREATE TABLE first (id INTEGER)";
  writeMigration("0001_s01_first", sql);
  sqlite.exec(sql);
  sqlite.exec("CREATE TABLE _nibloft_mobile_migrations (tag TEXT PRIMARY KEY NOT NULL)");
  sqlite.exec("INSERT INTO _nibloft_mobile_migrations VALUES ('0001_s01_first'), ('0099_s99_future')");
  migrateMobile(sqlite, dir, { strict: true });
  expect(sqlite.prepare("SELECT tag, checksum FROM _nibloft_mobile_migrations ORDER BY tag").all()).toEqual([
    { tag: "0001_s01_first", checksum: sha256(sql) },
    { tag: "0099_s99_future", checksum: null },
  ]);
});

it("falls back to the bundled mobile files when the Drizzle override has no mobile directory", () => {
  fs.cpSync(migrations, dir, { recursive: true, filter: (source) => source !== path.join(migrations, "mobile") });
  vi.stubEnv("MIGRATIONS_DIR", dir);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const db = openDb(":memory:");
  try {
    expect(db.$client.prepare("SELECT instance_id FROM mobile_instance").pluck().get()).toMatch(/^[a-f0-9]{32}$/);
    expect(warn).toHaveBeenCalledWith("MIGRATIONS_DIR has no mobile directory. Using the mobile migrations bundled with the server.");
  } finally {
    db.$client.close();
  }
});

it("reports how to repair an incomplete mobile migration directory override", () => {
  fs.mkdirSync(path.join(dir, "mobile"));
  vi.stubEnv("MIGRATIONS_DIR", dir);
  expect(() => openDb(":memory:")).toThrow("Copy the complete migrations/mobile directory from this server release.");
});

it("finds packaged migrations from a bundled dist entry point", async () => {
  const nodeModules = fileURLToPath(new URL("../node_modules", import.meta.url));
  fs.symlinkSync(nodeModules, path.join(dir, "node_modules"), "junction");
  fs.cpSync(migrations, path.join(dir, "migrations"), { recursive: true });
  const entryPoint = new URL("../src/db/index.ts", import.meta.url);
  await build({
    entryPoints: [fileURLToPath(entryPoint)],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    packages: "external",
    outfile: path.join(dir, "dist/index.mjs"),
  });
  const output = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { openDb } from "./dist/index.mjs";
const { $client } = openDb(":memory:");
console.log($client.prepare("SELECT instance_id FROM mobile_instance").pluck().get());
$client.close();`,
    ],
    { cwd: dir, encoding: "utf8", env: { ...process.env, MIGRATIONS_DIR: "" } },
  );
  expect(output.trim()).toMatch(/^[a-f0-9]{32}$/);
});
