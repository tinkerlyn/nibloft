import { replicaMigrations, type Migration } from "../../src/storage/migrations";

/** The replica migrations, which include the person directory table (D02 504). */
export function withPersonDirectories(): readonly Migration[] {
  return replicaMigrations;
}
