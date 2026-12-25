import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { databaseName } from "../../../src/storage/layout";

/**
 * Changes the stored record of this iPad's rows (`document_updates.written`), of one or of all, in the file itself: as a
 * row looks that an earlier version wrote, or a damaged one. No write of the app leaves this, so the world needs
 * `records: false`.
 */
export function storeRecord(root: string, written: Uint8Array | null, sequence?: number) {
  const file = readdirSync(root, { recursive: true })
    .map(String)
    .find((name) => name.endsWith(databaseName))!;
  const db = new DatabaseSync(join(root, file));
  const { changes } = db
    .prepare("UPDATE document_updates SET written = ? WHERE origin = 'local' AND sequence = ifnull(?, sequence)")
    .run(written, sequence ?? null);
  db.close();
  if (!changes) throw new Error("No such row.");
}
