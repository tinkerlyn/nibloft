import { readFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { migrateLegacySso } from "../src/sso-migrate.js";

let dir: string;
let file: string;
const alice = { userId: "alice", legacySubject: "old-alice", issuer: "https://provider.example.test/", subject: "Alice-Subject" };
const bob = { userId: "bob", legacySubject: "old-bob", issuer: "https://provider.example.test/", subject: "Bob-Subject" };

function fixture<T>(action: (db: Database.Database) => T): T {
  const db = new Database(file);
  try {
    return action(db);
  } finally {
    db.close();
  }
}

const bindings = () => fixture((db) => db.prepare("SELECT * FROM sso_identities ORDER BY user_id").all());

beforeEach(() => {
  dir = makeTestTempDir("nibloft-sso-migrate-");
  file = path.join(dir, "test.db");
  fixture((db) => {
    db.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, sso_subject TEXT, disabled INTEGER NOT NULL DEFAULT 0, role TEXT);
      INSERT INTO users VALUES ('alice', 'old-alice', 0, 'member'), ('bob', 'old-bob', 0, 'admin'),
        ('disabled', 'old-disabled', 1, 'member'), ('local', NULL, 0, 'member');
    `);
    db.exec(readFileSync(new URL("../migrations/0075_sso_identity_bindings.sql", import.meta.url), "utf8"));
  });
});
afterEach(() => removeTestTempDirSync(dir));

it("defaults to read-only review and applies only the exact reviewed manifest and database", () => {
  const mappings = [alice, bob];
  const before = readFileSync(file);
  const dryRun = migrateLegacySso(file, mappings);
  expect(dryRun).toMatchObject({ count: 2, applied: false });
  expect(readFileSync(file)).toEqual(before);
  expect(bindings()).toEqual([]);
  expect(() => migrateLegacySso(file, [alice], dryRun.digest)).toThrow(/dry-run digest changed/);
  expect(() => migrateLegacySso(file, mappings, "0".repeat(64))).toThrow(/dry-run digest changed/);
  expect(migrateLegacySso(file, mappings, dryRun.digest)).toMatchObject({ count: 2, applied: true });
  expect(bindings()).toEqual(mappings.map(({ userId, issuer, subject }) => ({ user_id: userId, issuer, subject })));
  expect(fixture((db) => db.prepare("SELECT sso_subject, role FROM users WHERE id = 'bob'").get()))
    .toEqual({ sso_subject: "old-bob", role: "admin" });
  expect(() => migrateLegacySso(file, mappings)).toThrow(/confirmed binding/);
});

it("rejects unknown provenance inputs, nonlegacy or disabled accounts, and missing schema", () => {
  for (const bad of [
    { ...alice, issuer: undefined },
    { ...alice, email: "alice@example.test" },
    { ...alice, issuer: "https://provider.example.test/?hint=1" },
    { ...alice, userId: "disabled", legacySubject: "old-disabled" },
    { ...alice, userId: "local" },
    { ...alice, legacySubject: "a-different-subject" },
  ]) expect(() => migrateLegacySso(file, [bad])).toThrow();
  expect(bindings()).toEqual([]);
  fixture((db) => db.exec("DROP TABLE sso_identities"));
  expect(() => migrateLegacySso(file, [alice])).toThrow(/sso_identities/);
});

it("rejects duplicates and existing links without partially applying a batch", () => {
  expect(() => migrateLegacySso(file, [alice, { ...bob, subject: alice.subject }])).toThrow(/repeats/);
  expect(() => migrateLegacySso(file, [alice, { ...alice, issuer: "https://other.example.test" }])).toThrow(/repeats/);
  const reviewed = migrateLegacySso(file, [alice, bob]);
  // An unrelated account acquired this identity since the review, in WAL only.
  fixture((db) => {
    db.pragma("journal_mode = WAL");
    db.prepare("INSERT INTO sso_identities (user_id, issuer, subject) VALUES ('local', ?, ?)").run(bob.issuer, bob.subject);
    expect(() => migrateLegacySso(file, [alice, bob], reviewed.digest)).toThrow(/confirmed binding|dry-run digest changed/);
  });
  expect(bindings()).toEqual([{ user_id: "local", issuer: bob.issuer, subject: bob.subject }]);
});

it("requires the canonical Entra tenant issuer and lowercase object ID", () => {
  const issuer = "https://login.microsoftonline.com/aaaaaaaa-0000-0000-0000-000000000000/v2.0";
  const subject = "bbbbbbbb-1111-1111-1111-111111111111";
  expect(migrateLegacySso(file, [{ ...alice, issuer, subject }]).count).toBe(1);
  expect(() => migrateLegacySso(file, [{ ...alice, issuer, subject: subject.toUpperCase() }])).toThrow(/invalid issuer or subject/);
  expect(() => migrateLegacySso(file, [{ ...alice, issuer: issuer + "/", subject }])).toThrow(/invalid issuer or subject/);
  expect(() => migrateLegacySso(file, [{ ...alice, issuer: "https://login.microsoftonline.com/common/v2.0", subject }])).toThrow(/invalid issuer or subject/);
});
