import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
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
import { openDb, schema } from "../src/db/index.js";
import { migrateMobile, readMobileMigrationJournal } from "../src/db/mobile-migrations.js";
import { deviceRevocationRecorded, deviceTerminalError } from "../src/mobile/sessions/store.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
const mobileDir = path.join(migrations, "mobile");
const deletionReasonSlot = "0019_a03a_tombstone_reason";
const revocationLookupSlot = "0020_s02d_revocation_lookup";
const timerSlot = "0025_s14_timer_personal";
const sharingReceiptsSlot = "0026_s15_sharing_receipts";
const pushKindsSlot = "0041_s25_push_kinds";
const spaceAdminSlot = "0029_s16_space_admin";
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
  removeTestTempDirSync(dir);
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
  const journal = readMobileMigrationJournal(mobileDir);
  expect(journal[0]).toBe("0001_s01_instance_id");
  expect(journal).toContain("0018_s13_push");
  expect(journal.indexOf(revocationLookupSlot)).toBeGreaterThan(journal.indexOf("0018_s13_push"));
  migrate(drizzle(sqlite), { migrationsFolder: migrations });
  migrateMobile(sqlite, mobileDir, { strict: true });
  expect(applied()).toContain("0001_s01_instance_id");
  expect(applied()).toContain(revocationLookupSlot);
  expect(applied()).toContain("0023_s05a_sidebar");
  expect(applied()).toContain("0023.01_s05a_trash_extras");
  expect(applied()).toContain("0023.02_s05a_projection_probes");
  expect(applied()).toContain(deletionReasonSlot);
});

it("upgrades the main database with existing Timer data and clocks browser and device storage writes", () => {
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: migrations });
  fs.cpSync(mobileDir, dir, { recursive: true, filter: (source) => !path.basename(source).startsWith(timerSlot) });
  writeJournal(...readMobileMigrationJournal(dir).filter((tag) => tag !== timerSlot));
  migrateMobile(sqlite, dir, { strict: true });
  const oldTags = applied();
  expect(oldTags).toContain(sharingReceiptsSlot);
  expect(oldTags).not.toContain(timerSlot);
  db.insert(schema.users).values({ id: "timer-owner", email: "timer@example.test", name: "Timer", passwordHash: "fixture" }).run();
  const storedPrefs = JSON.stringify({ sound: false, durations: { focus: 41, rounds: 6 } });
  const storedState = JSON.stringify({
    rev: 5, status: "paused", mode: "stopwatch", sessionStart: 1000, runningSince: null, pausedAt: 3500,
    phaseElapsed: 2500, focusMs: 2500, phase: "focus", round: 1, durations: { focus: 41, short: 5, long: 15, rounds: 6, countdown: 10 },
    trackerId: null, fields: {}, comment: "", updatedAt: 3500,
  });
  const writeKey = sqlite.prepare(`
    INSERT INTO plugin_user_store (plugin_id, user_id, key, value, updated_at) VALUES ('timer', 'timer-owner', ?, ?, 3500)
    ON CONFLICT (plugin_id, user_id, key) DO UPDATE SET value = excluded.value
  `);
  const values = () => sqlite.prepare("SELECT value FROM plugin_user_store ORDER BY key").pluck().all();
  const clock = () => sqlite.prepare("SELECT seq, replica_seq AS replica FROM mobile_personal_clock WHERE id = 1").get() as { seq: number; replica: number };
  const revision = () => sqlite.prepare("SELECT prefs_rev AS prefs, state_rev AS state FROM mobile_personal_timer_clocks WHERE user_id = 'timer-owner'").get();
  writeKey.run("prefs", storedPrefs);
  writeKey.run("state", storedState);
  const previous = clock();
  migrateMobile(sqlite, mobileDir, { strict: true });
  migrateMobile(sqlite, mobileDir, { strict: true });
  expect(applied()).toEqual([...oldTags, timerSlot].sort());
  expect(values()).toEqual([storedPrefs, storedState]);
  expect(clock()).toEqual(previous);
  expect(revision()).toBeUndefined();

  writeKey.run("prefs", storedPrefs);
  writeKey.run("state", storedState);
  writeKey.run("logged", "[]");
  expect(clock()).toEqual({ seq: previous.seq + 3, replica: previous.replica });
  expect(revision()).toEqual({ prefs: 1, state: 1 });
  sqlite.prepare("DELETE FROM plugin_user_store WHERE key = 'prefs'").run();
  writeKey.run("prefs", storedPrefs);
  expect(clock()).toEqual({ seq: previous.seq + 5, replica: previous.replica });
  expect(revision()).toEqual({ prefs: 3, state: 1 });
  sqlite.prepare("DELETE FROM users WHERE id = 'timer-owner'").run();
  expect(revision()).toBeUndefined();
  expect(values()).toEqual([]);
});

it("adds the sharing quota index to a main database while preserving the original command receipts", () => {
  migrate(drizzle(sqlite), { migrationsFolder: migrations });
  fs.cpSync(mobileDir, dir, {
    recursive: true,
    filter: (source) => ![sharingReceiptsSlot, spaceAdminSlot].some((slot) => path.basename(source).startsWith(slot)),
  });
  writeJournal(...readMobileMigrationJournal(dir).filter((tag) => tag !== sharingReceiptsSlot && tag !== spaceAdminSlot));
  migrateMobile(sqlite, dir, { strict: true });

  sqlite.exec(`
    INSERT INTO users (id, name, email, password_hash) VALUES ('owner', 'Owner', 'owner@example.test', 'fixture');
    INSERT INTO mobile_device_sessions (
      id, user_id, client_id, device_name, created_at, last_used_at, last_ip, last_user_agent, expires_at, absolute_expires_at, access_hash, access_expires_at
    ) VALUES ('device', 'owner', 'client', 'iPad', 1, 1, '', '', 100, 100, 'fixture', 100);
    INSERT INTO mobile_command_receipts VALUES ('owner', 'device', 'generation', 'command', 'hash', 1, '{"outcome":"applied"}');
  `);
  const saved = () => sqlite.prepare("SELECT * FROM mobile_command_receipts ORDER BY command_id").all();
  const before = saved();
  const oldTags = applied();
  expect(oldTags).toContain("0021_s11a_comment_commands");
  expect(oldTags).not.toContain(sharingReceiptsSlot);
  migrateMobile(sqlite, mobileDir, { strict: true });
  migrateMobile(sqlite, mobileDir, { strict: true });
  expect(applied()).toEqual([...oldTags, sharingReceiptsSlot, spaceAdminSlot].sort());
  expect(saved()).toEqual(before);
  expect(
    sqlite
      .prepare("EXPLAIN QUERY PLAN SELECT count(*), min(issued_at) FROM mobile_command_receipts WHERE user_id = 'owner' AND command_id GLOB 'sharing:*'")
      .all(),
  ).toEqual([expect.objectContaining({ detail: expect.stringContaining("mobile_command_receipts_sharing_quota") })]);
});

it("carries what waits to be pushed over to the outbox with more kinds", () => {
  migrate(drizzle(sqlite), { migrationsFolder: migrations });
  fs.cpSync(mobileDir, dir, { recursive: true, filter: (source) => !path.basename(source).startsWith(pushKindsSlot) });
  writeJournal(...readMobileMigrationJournal(dir).filter((tag) => tag !== pushKindsSlot));
  migrateMobile(sqlite, dir, { strict: true });
  sqlite.exec(`
    INSERT INTO users (id, name, email, password_hash) VALUES ('owner', 'Owner', 'owner@example.test', 'fixture');
    INSERT INTO mobile_push_installations (installation_id, user_id, binding, state, categories) VALUES ('install', 'owner', 'binding', 'stale', 7);
    INSERT INTO mobile_push_events (id, installation_id, user_id, source_id, source_version, kind, is_page_mention, created_at, expires_at, retry_at, event_handle) VALUES
      (3, 'install', 'owner', 'r', 5, 'reminder_due', 0, 1, 301, 1, NULL),
      (4, 'install', 'owner', 'c', 0, 'mention', 0, 1, 301, NULL, 'handle'),
      (9, 'install', 'owner', 'p', 0, 'mention', 1, 1, 301, 1, NULL),
      (20, 'install', 'owner', 'gone', 0, 'mention', 1, 1, 301, NULL, NULL);
    DELETE FROM mobile_push_events WHERE id = 20;
  `);
  const counts = () => sqlite.prepare("SELECT * FROM mobile_push_lane_counts ORDER BY lane").all();
  const before = counts();
  migrateMobile(sqlite, mobileDir, { strict: true });
  expect(sqlite.prepare("SELECT id, source, source_id, kind, again, retry_at, event_handle FROM mobile_push_events ORDER BY id").raw().all()).toEqual([
    [3, "reminder", "r", "reminder_due", 0, 1, null],
    [4, "comment", "c", "mention", 0, null, "handle"],
    [9, "page_mention", "p", "mention", 0, 1, null],
  ]);
  expect(counts()).toEqual(before);
  expect(sqlite.prepare("SELECT categories FROM mobile_push_installations").pluck().get()).toBe(7);
  // The numbers go on from there, and what is taken away is counted.
  sqlite.exec(`INSERT INTO mobile_push_events (installation_id, user_id, source, source_id, source_version, kind, created_at, expires_at, retry_at)
    VALUES ('install', 'owner', 'notice', 'n', 0, 'assigned', 2, 302, 2)`);
  expect(sqlite.prepare("SELECT max(id) FROM mobile_push_events").pluck().get()).toBe(21);
  sqlite.exec("DELETE FROM mobile_push_events");
  expect(counts()).toEqual([
    { lane: 0, unsent: 0, settled: 0 },
    { lane: 1, unsent: 0, settled: 0 },
  ]);
});

it("keeps an existing instance closed after the last restored account is removed", () => {
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: migrations });
  fs.cpSync(mobileDir, dir, { recursive: true, filter: (source) => !path.basename(source).startsWith(spaceAdminSlot) });
  writeJournal(...readMobileMigrationJournal(dir).filter((tag) => tag !== spaceAdminSlot));
  migrateMobile(sqlite, dir, { strict: true });
  sqlite.exec("INSERT INTO users (id, name, email, password_hash) VALUES ('owner', 'Owner', 'owner@example.test', 'fixture')");
  const schemaBefore = sqlite.prepare("SELECT sql FROM sqlite_schema WHERE name IN ('users', 'workspaces', 'workspace_members') ORDER BY name").all();

  migrateMobile(sqlite, mobileDir, { strict: true });
  sqlite.exec("DELETE FROM users");
  expect(sqlite.prepare("SELECT receipt_id FROM mobile_first_run WHERE id = 1").get()).toEqual({ receipt_id: null });
  expect(sqlite.prepare("SELECT sql FROM sqlite_schema WHERE name IN ('users', 'workspaces', 'workspace_members') ORDER BY name").all()).toEqual(schemaBefore);
});

it("backfills the device setup latch from a legacy setup audit on an empty instance", () => {
  migrate(drizzle(sqlite), { migrationsFolder: migrations });
  fs.cpSync(mobileDir, dir, { recursive: true, filter: (source) => !path.basename(source).startsWith(spaceAdminSlot) });
  writeJournal(...readMobileMigrationJournal(dir).filter((tag) => tag !== spaceAdminSlot));
  migrateMobile(sqlite, dir, { strict: true });
  sqlite.prepare("INSERT INTO audit_events (id, action, details) VALUES (?, ?, ?)")
    .run("legacy-first-admin", "account.created", JSON.stringify({ via: "setup", role: "admin" }));
  expect(sqlite.prepare("SELECT count(*) FROM users").pluck().get()).toBe(0);
  migrateMobile(sqlite, mobileDir, { strict: true });
  expect(sqlite.prepare("SELECT id, outcome FROM mobile_first_run").get()).toEqual({ id: 1, outcome: null });
});

it("keeps other plugins' preference and state inserts and updates out of the Timer clocks", () => {
  migrate(drizzle(sqlite), { migrationsFolder: migrations });
  migrateMobile(sqlite, mobileDir, { strict: true });
  sqlite.prepare("INSERT INTO users (id, email, name, password_hash) VALUES ('owner', 'owner@example.test', 'Owner', 'fixture')").run();
  const write = sqlite.prepare(`
    INSERT INTO plugin_user_store (plugin_id, user_id, key, value, updated_at) VALUES (?, 'owner', ?, '{}', 1)
    ON CONFLICT (plugin_id, user_id, key) DO UPDATE SET value = excluded.value
  `);
  const revision = () => sqlite.prepare("SELECT prefs_rev AS prefs, state_rev AS state FROM mobile_personal_timer_clocks WHERE user_id = 'owner'").get();
  write.run("other", "prefs");
  write.run("other", "state");
  expect(revision()).toBeUndefined();
  write.run("timer", "prefs");
  write.run("timer", "state");
  expect(revision()).toEqual({ prefs: 1, state: 1 });
  write.run("other", "prefs");
  write.run("other", "state");
  expect(revision()).toEqual({ prefs: 1, state: 1 });
});

it("preserves the generic terminal outcome of a tombstone written before the deletion-reason migration", () => {
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: migrations });
  fs.cpSync(mobileDir, dir, { recursive: true, filter: (source) => !path.basename(source).startsWith(deletionReasonSlot) });
  migrateMobile(sqlite, dir, { strict: true });
  sqlite.prepare("INSERT INTO mobile_device_token_tombstones (token_hash, error, retain_until) VALUES (?, ?, ?)").run("old-token", "session_revoked", 2000);
  migrateMobile(sqlite, mobileDir, { strict: true });
  expect(deviceTerminalError(db, "old-token", 1000)).toEqual({ error: "session_revoked", reason: null });
});

it("indexes revocations already present when the migration runs", () => {
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: migrations });
  fs.cpSync(mobileDir, dir, { recursive: true, filter: (source) => !path.basename(source).startsWith(revocationLookupSlot) });
  migrateMobile(sqlite, dir, { strict: true });
  expect(applied()).not.toContain(revocationLookupSlot);

  sqlite.exec(`
    INSERT INTO audit_events (id, action, target_type, target_id, details) VALUES
      ('1', 'account.device_session_revoked', 'session', 'revoked', '{"userId":"owner"}'),
      ('2', 'account.device_refresh_reused', 'session', 'reused', '{"userId":"owner"}'),
      ('3', 'account.device_session_created', 'session', 'only-created', '{"userId":"owner"}'),
      ('4', 'account.device_session_revoked', 'user', 'wrong-target-type', '{"userId":"owner"}');
  `);

  migrateMobile(sqlite, mobileDir, { strict: true });
  migrateMobile(sqlite, mobileDir, { strict: true });
  expect(deviceRevocationRecorded(db, "owner", "revoked")).toBe(true);
  expect(deviceRevocationRecorded(db, "owner", "reused")).toBe(true);
  expect(deviceRevocationRecorded(db, "someone-else", "revoked")).toBe(false);
  expect(deviceRevocationRecorded(db, "owner", "only-created")).toBe(false);
  expect(deviceRevocationRecorded(db, "owner", "wrong-target-type")).toBe(false);
});

it("seeks by session ID even with 50,000 unrelated revocations", () => {
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: migrations });
  migrateMobile(sqlite, mobileDir, { strict: true });
  const insert = sqlite.prepare(`
    INSERT INTO audit_events (id, action, target_type, target_id, details)
    VALUES (?, ?, 'session', ?, '{"userId":"owner"}')
  `);
  const seed = sqlite.transaction((from: number, to: number) => {
    for (let i = from; i < to; i++) {
      insert.run(`event-${i}`, i % 2 ? "account.device_session_revoked" : "account.device_refresh_reused", `session-${i}`);
    }
  });
  insert.run("wanted-event", "account.device_session_revoked", "wanted");
  seed(0, 10);

  function lookupBatchMs() {
    const start = performance.now();
    for (let i = 0; i < 1_000; i++) deviceRevocationRecorded(db, "owner", i % 2 ? "wanted" : "missing");
    return performance.now() - start;
  }
  function sample() {
    lookupBatchMs(); // Warm up the lookup before measuring.
    return Array.from({ length: 5 }, lookupBatchMs).sort((a, b) => a - b)[2]!;
  }
  const small = sample();
  seed(10, 50_000);

  const prepare = vi.spyOn(sqlite, "prepare");
  expect(deviceRevocationRecorded(db, "owner", "wanted")).toBe(true);
  const [statement] = prepare.mock.calls[0]!;
  prepare.mockRestore();
  const plan = sqlite
    .prepare<unknown[], { detail: string }>("EXPLAIN QUERY PLAN " + statement)
    .all("wanted", "owner")
    .map(({ detail }) => detail);
  expect(plan).toEqual(["SEARCH audit_events USING INDEX mobile_device_revocation_session_idx (target_id=?)"]);

  const large = sample();
  expect(large, `Median lookup batch at 10 and 50,000 rows: ${small.toFixed(2)} ms and ${large.toFixed(2)} ms`).toBeLessThanOrEqual(3 * small);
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

it("applies the operator migration on the current journal and on older installations with S16 arriving later", () => {
  const operatorSlot = "0030_s17_operator_admission";
  const journal = readMobileMigrationJournal(mobileDir);
  const operatorIndex = journal.indexOf(operatorSlot);
  expect(journal.slice(operatorIndex - 1, operatorIndex + 1)).toEqual([spaceAdminSlot, operatorSlot]);
  const laterSlots = journal.slice(operatorIndex + 1);
  const stage = (name: string, excluded: string[]) => {
    const target = path.join(dir, name);
    // A follow-up such as 0032.01 belongs to its primary slot and leaves with it.
    const leaves = (name: string) => excluded.some((slot) => name.startsWith(slot) || name.startsWith(`${slot.slice(0, 4)}.`));
    fs.cpSync(mobileDir, target, { recursive: true, filter: (source) => !leaves(path.basename(source)) });
    fs.writeFileSync(path.join(target, "journal.json"), JSON.stringify(journal.filter((tag) => !excluded.includes(tag))));
    return target;
  };
  const columns = (db: Database.Database, table: string) => (db.pragma(`table_info(${table})`) as { name: string }[]).map(({ name }) => name);
  const old = stage("before-operator", [spaceAdminSlot, operatorSlot, ...laterSlots]);
  const preview = stage("operator-preview", [spaceAdminSlot, ...laterSlots]);
  migrate(drizzle(sqlite), { migrationsFolder: migrations });
  migrateMobile(sqlite, old, { strict: true });
  expect(columns(sqlite, "mobile_step_up_grants")).not.toContain("request_digest");
  migrateMobile(sqlite, preview, { strict: true });
  expect(columns(sqlite, "mobile_step_up_grants")).toEqual(expect.arrayContaining(["request_route", "request_digest"]));
  migrateMobile(sqlite, mobileDir, { strict: true });
  migrateMobile(sqlite, mobileDir, { strict: true });
  const sequence = (db: Database.Database) =>
    db.prepare("SELECT tag FROM _nibloft_mobile_migrations WHERE tag IN (?, ?) ORDER BY rowid").pluck().all(spaceAdminSlot, operatorSlot);
  expect(sequence(sqlite)).toEqual([operatorSlot, spaceAdminSlot]);

  const fresh = new Database(":memory:");
  try {
    migrate(drizzle(fresh), { migrationsFolder: migrations });
    migrateMobile(fresh, mobileDir, { strict: true });
    expect(sequence(fresh)).toEqual([spaceAdminSlot, operatorSlot]);
    expect(columns(fresh, "mobile_step_up_flows")).toEqual(expect.arrayContaining(["request_route", "request_digest", "request_effect"]));
  } finally {
    fresh.close();
  }
});
