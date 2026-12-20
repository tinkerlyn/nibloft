import { personDirectoryMigration } from "../../src/people/store";
import { replicaMigrations, type Migration } from "../../src/storage/migrations";

/**
 * The replica migrations with the person directory table. Until the migration is registered (proposed D02 504, after
 * D02 503), tests append it at the next D02 position; once registered, the app's own list is used unchanged.
 */
export function withPersonDirectories(): readonly Migration[] {
  if (replicaMigrations.some((migration) => migration.statements[0] === personDirectoryMigration.statements[0])) return replicaMigrations;
  const next = Math.max(...replicaMigrations.filter(({ owner }) => owner === "D02").map(({ id }) => id)) + 1;
  return [...replicaMigrations, { ...personDirectoryMigration, id: next }];
}
