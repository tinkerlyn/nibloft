import type { Migration } from "../storage";

export const preloadBudgetMigration: Migration = {
  owner: "R03",
  id: 201,
  statements: [
    `CREATE TABLE sidebar_revision_preload (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      session TEXT NOT NULL,
      observations TEXT NOT NULL,
      retry_at INTEGER NOT NULL
    ) STRICT`,
  ],
};
