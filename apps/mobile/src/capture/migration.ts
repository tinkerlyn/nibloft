import type { Migration } from "../storage/migrations";

export const captureMigration: Migration = {
  owner: "R05",
  id: 401,
  statements: [
    `CREATE TABLE capture_queue (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      client_id TEXT NOT NULL UNIQUE,
      destination_id TEXT,
      destination_kind TEXT NOT NULL CHECK (destination_kind IN ('inbox', 'target')),
      text TEXT NOT NULL,
      title TEXT,
      url TEXT,
      local_time TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'dispatching', 'refused')),
      reason TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0
    ) STRICT`,
  ],
};
