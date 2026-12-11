import type { Migration } from "../../../storage/migrations";

export const timerTrackingMigration: Migration = {
  owner: "A02",
  id: 1101,
  statements: [
    `CREATE TABLE timer_tracking_cache (
      key TEXT PRIMARY KEY, session TEXT NOT NULL, generation TEXT NOT NULL, fetched_at INTEGER NOT NULL, data TEXT NOT NULL
    ) STRICT`,
    `CREATE TABLE timer_log_claims (
      generation TEXT NOT NULL, run_key TEXT PRIMARY KEY, command_id TEXT NOT NULL UNIQUE
    ) STRICT`,
  ],
};
