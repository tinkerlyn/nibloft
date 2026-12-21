import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Replica } from "../../../src/storage";

/**
 * Every column of every table of the replica, virtual tables and their shadow tables included, that holds one of
 * `needles` as text or bytes, as `table.column`. Text is compared as UTF-8 bytes, so a needle found inside a Yjs
 * update or a search index block counts too.
 *
 * The scan reads tables through SQL, so it does not see the write-ahead log file (`replica.sqlite-wal`), which keeps
 * earlier versions of the database pages that held a deleted row until the log scrub truncates it (`Replica.scrubLog`;
 * the editor README, "Access ends" under As built). `scanFiles` reads the files themselves.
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

/**
 * Every file under `root` whose raw bytes hold one of `needles`, as a path relative to `root`: the database file, its
 * write-ahead log and anything else the replica keeps there. First lets the writes already queued finish, among them the
 * log scrub that a commit which deleted text queues (`oweLogScrub`), with an empty write behind them.
 */
export async function scanFiles(replica: Replica, root: string, needles: readonly (string | Uint8Array)[]): Promise<string[]> {
  await replica.write(function* () {});
  const patterns = needles.map((needle) => Buffer.from(needle));
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        const bytes = await readFile(path);
        if (patterns.some((pattern) => bytes.includes(pattern))) found.push(path.slice(root.length + 1));
      }
    }
  };
  await walk(root);
  return found.sort();
}
