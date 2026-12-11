import type { Migration } from "../storage/migrations";

export const pushMigration: Migration = {
  owner: "Push",
  id: 900,
  statements: [
    "CREATE TABLE push_preferences (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), state TEXT NOT NULL) STRICT",
    "CREATE TABLE push_deliveries (event_key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT",
  ],
};
