import type { Migration } from "../../storage";

export const preferencesMigration: Migration = {
  owner: "A03",
  id: 1000,
  statements: [
    `CREATE TABLE account_preferences (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      observed TEXT, theme TEXT NOT NULL DEFAULT 'system',
      reader TEXT NOT NULL DEFAULT '{}', notice TEXT
    ) STRICT`,
    "INSERT INTO account_preferences(singleton) VALUES (1)",
    `CREATE TABLE preference_commands (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      field TEXT NOT NULL,
      lineage TEXT NOT NULL,
      incarnation TEXT NOT NULL,
      command TEXT NOT NULL
    ) STRICT`,
  ],
};

export const preferenceRecoveryMigration: Migration = {
  owner: "A03",
  id: 1001,
  statements: [
    "ALTER TABLE account_preferences ADD COLUMN field_notices TEXT NOT NULL DEFAULT '{}'",
    "ALTER TABLE preference_commands ADD COLUMN parked_version TEXT",
    "CREATE INDEX preference_commands_field ON preference_commands(field, sequence)",
  ],
};

export const shortcutOrderMigration: Migration = {
  owner: "A03",
  id: 1002,
  statements: ["ALTER TABLE account_preferences ADD COLUMN shortcut_order TEXT NOT NULL DEFAULT '[]'"],
};
