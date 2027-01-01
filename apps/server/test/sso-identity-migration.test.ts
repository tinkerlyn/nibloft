import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));

it("preserves legacy accounts without assigning their bare subjects to the current provider", () => {
  const dir = makeTestTempDir("sso-identity-migration-");
  const sqlite = new Database(":memory:", { timeout: 5000 });
  try {
    const journal = JSON.parse(fs.readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: { idx: number; tag: string }[] };
    const entries = journal.entries.filter(({ idx }) => idx < 74);
    fs.mkdirSync(path.join(dir, "meta"));
    fs.writeFileSync(path.join(dir, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
    for (const { tag } of entries) fs.symlinkSync(path.join(migrations, tag + ".sql"), path.join(dir, tag + ".sql"));

    sqlite.pragma("foreign_keys = ON");
    const db = drizzle(sqlite);
    migrate(db, { migrationsFolder: dir });
    sqlite.exec(`
      INSERT INTO users (id, name, email, password_hash, sso_subject, role) VALUES
        ('legacy', 'Legacy admin', 'legacy@example.test', 'unused', 'old-subject', 'admin'),
        ('new', 'New member', 'new@example.test', 'unused', NULL, 'member');
      INSERT INTO sso_settings (id, config, updated_at) VALUES
        ('default', '{"issuer":"https://provider.example.test","clientId":"replacement"}', 1);
    `);
    const previousUsers = sqlite.prepare("SELECT * FROM users").all();
    const previousSettings = sqlite.prepare("SELECT * FROM sso_settings").all();
    migrate(db, { migrationsFolder: migrations });
    expect(sqlite.prepare("SELECT * FROM users").all()).toEqual(
      previousUsers.map((user) => ({ ...(user as object), provisioning_state: null, watch_prefs: "{}", feature_notice_prefs: "{}" })),
    );
    expect(sqlite.prepare("SELECT * FROM sso_settings").all()).toEqual(previousSettings);
    expect(sqlite.prepare("SELECT * FROM sso_identities").all()).toEqual([]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);

    const bind = sqlite.prepare("INSERT INTO sso_identities (user_id, issuer, subject) VALUES (?, ?, ?)");
    bind.run("legacy", "https://previous.example.test", "old-subject");
    expect(() => bind.run("new", "https://previous.example.test", "old-subject")).toThrow(/UNIQUE/);
    bind.run("new", "https://provider.example.test", "old-subject");
    sqlite.prepare("DELETE FROM users WHERE id = 'new'").run();
    expect(sqlite.prepare("SELECT user_id FROM sso_identities").pluck().all()).toEqual(["legacy"]);
  } finally {
    sqlite.close();
    removeTestTempDirSync(dir);
  }
});
