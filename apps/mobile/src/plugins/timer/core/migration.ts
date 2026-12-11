import type { Migration } from "../../../storage/migrations";

export const timerMigration: Migration = {
  owner: "A02",
  id: 1100,
  statements: [
    `CREATE TABLE timer_snapshot (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      value TEXT NOT NULL
    ) STRICT`,
  ],
};
