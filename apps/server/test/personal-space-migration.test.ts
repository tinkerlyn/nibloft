import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { openDb } from "../src/db/index.js";
import { addMobileMigrations } from "./old-migrations.js";

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
const ordinarySpaces = "0067_ordinary_personal_spaces";
const journal = JSON.parse(fs.readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };

function migrationFolder(dir: string, entries: typeof journal.entries) {
  fs.mkdirSync(path.join(dir, "meta"), { recursive: true });
  for (const { tag } of entries) fs.copyFileSync(path.join(migrations, tag + ".sql"), path.join(dir, tag + ".sql"));
  fs.writeFileSync(path.join(dir, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  addMobileMigrations(dir, entries);
  return dir;
}

it("turns personal spaces into ordinary ones named in their owner's language, keeps sidebars in order, and tells the iPad catalog", () => {
  const dir = makeTestTempDir("personal-space-migration-");
  const file = path.join(dir, "test.db");
  try {
    vi.stubEnv(
      "MIGRATIONS_DIR",
      migrationFolder(
        path.join(dir, "old"),
        journal.entries.filter(({ tag }) => tag < ordinarySpaces),
      ),
    );
    const old = openDb(file);
    vi.unstubAllEnvs();
    // Personal spaces were named in the language of whoever was signing up, and shown in each reader's.
    old.$client.exec(`
      INSERT INTO users (id, name, email, password_hash, locale, space_order) VALUES
        ('alice', 'Alice', 'alice@example.test', 'x', 'en', '[]'),
        ('boris', 'Boris', 'boris@example.test', 'x', 'fr', '["team"]'),
        ('dora', 'Dora', 'dora@example.test', 'x', 'de', '["dora-own","team"]');
      INSERT INTO workspaces (id, name, kind, created_by, created_at) VALUES
        ('team', 'Team', 'shared', 'alice', 1000),
        ('alice-own', 'Espace personnel', 'personal', 'alice', 2000),
        ('boris-own', 'Personal space', 'personal', 'boris', 3000),
        ('dora-own', 'Personal space', 'personal', NULL, 4000);
      INSERT INTO workspace_members (workspace_id, user_id, role) VALUES
        ('alice-own', 'alice', 'owner'), ('boris-own', 'boris', 'owner'), ('dora-own', 'dora', 'owner'),
        ('team', 'alice', 'owner'), ('team', 'boris', 'editor');
    `);
    const changes = () => old.$client.prepare("SELECT count(*) FROM mobile_catalog_changes WHERE entity = 'space'").pluck().get() as number;
    const before = changes();
    old.$client.close();

    const upgraded = openDb(file);
    try {
      const spaces = upgraded.$client.prepare("SELECT id, name, kind FROM workspaces ORDER BY id").all();
      expect(spaces).toEqual([
        { id: "alice-own", name: "Personal space", kind: "shared" },
        { id: "boris-own", name: "Espace personnel", kind: "shared" },
        { id: "dora-own", name: "Persönlicher Bereich", kind: "shared" },
        { id: "team", name: "Team", kind: "shared" },
      ]);
      // A personal space came first among those a user never placed, even before older ones: now it is placed there.
      const orders = upgraded.$client.prepare("SELECT id, space_order AS spaceOrder FROM users ORDER BY id").all();
      expect(orders).toEqual([
        { id: "alice", spaceOrder: '["alice-own"]' },
        { id: "boris", spaceOrder: '["team","boris-own"]' },
        { id: "dora", spaceOrder: '["dora-own","team"]' },
      ]);
      // The iPad catalog hears of each space that changed, not of the others.
      const after = upgraded.$client.prepare("SELECT count(*) FROM mobile_catalog_changes WHERE entity = 'space'").pluck().get() as number;
      expect(after - before).toBe(3);
    } finally {
      upgraded.$client.close();
    }
  } finally {
    vi.unstubAllEnvs();
    removeTestTempDirSync(dir);
  }
});
