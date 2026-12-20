import type { Replica } from "../../../src/storage";

/**
 * Every column of every table of the replica, virtual tables and their shadow tables included, that holds one of
 * `needles` as text or bytes, as `table.column`. Text is compared as UTF-8 bytes, so a needle found inside a Yjs
 * update or a search index block counts too.
 *
 * The scan reads tables through SQL. It does not see the write-ahead log file (`replica.sqlite-wal`), which keeps
 * earlier versions of the database pages that held a deleted row until a truncating checkpoint (the editor README,
 * "Access ends" under As built).
 */
export async function scanReplica(replica: Replica, needles: readonly (string | Uint8Array)[]): Promise<string[]> {
  const patterns = needles.map((needle) => Buffer.from(needle));
  const tables = await replica.read<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  const found = new Set<string>();
  for (const { name } of tables) {
    let rows: Awaited<ReturnType<typeof replica.read>>;
    try {
      rows = await replica.read(`SELECT * FROM "${name.replaceAll('"', '""')}"`);
    } catch {
      // A virtual table whose module this connection lacks: its shadow tables are scanned instead.
      continue;
    }
    for (const row of rows) {
      for (const [column, value] of Object.entries(row)) {
        const bytes = value instanceof Uint8Array ? Buffer.from(value) : typeof value === "string" ? Buffer.from(value) : undefined;
        if (bytes && patterns.some((pattern) => bytes.includes(pattern))) found.add(`${name}.${column}`);
      }
    }
  }
  return [...found];
}
