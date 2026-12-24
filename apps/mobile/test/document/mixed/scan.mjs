import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Y from "yjs";
import { plainText } from "./model.mjs";

/**
 * Where the iPad's replica holds a token, found two ways. Raw: the token's UTF-8 bytes in a column or a file. Decoded:
 * the text a stored Yjs update carries. A raw scan alone can miss a token: keystrokes are separate Yjs items, and an
 * update may store them apart with item headers between them, so a stored token need not be contiguous bytes.
 */

/**
 * The text a Yjs update carries, or undefined when the bytes are no update: the strings of its items in client and
 * clock order (deleted and not yet integrated items included), one string per client, and the document's text once
 * the update is applied.
 */
export function updateTexts(bytes) {
  let decoded;
  try {
    decoded = Y.decodeUpdate(bytes);
  } catch {
    return undefined;
  }
  const byClient = new Map();
  for (const struct of decoded.structs) {
    if (!(struct instanceof Y.Item) || !(struct.content instanceof Y.ContentString)) continue;
    const list = byClient.get(struct.id.client) ?? [];
    list.push(struct);
    byClient.set(struct.id.client, list);
  }
  const texts = [...byClient.values()].map((items) =>
    items
      .sort((a, b) => a.id.clock - b.id.clock)
      .map((item) => item.content.str)
      .join(""),
  );
  const doc = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(doc, bytes);
    texts.push(plainText(doc.getXmlFragment("default")));
  } catch {
    // Bytes that decode but do not apply: the item strings above are what they hold.
  } finally {
    doc.destroy();
  }
  return texts;
}

const quoted = (name) => `"${name.replaceAll('"', '""')}"`;

/** Adds to `found` where the rows of `tables` hold each token; `rows(name)` reads a table, or is undefined. */
function scanRows(rows, tables, tokens, found, prefix = "") {
  const patterns = tokens.map((token) => [token, Buffer.from(token)]);
  for (const name of tables) {
    for (const row of rows(name) ?? []) {
      for (const [column, value] of Object.entries(row)) {
        const bytes = value instanceof Uint8Array ? Buffer.from(value) : typeof value === "string" ? Buffer.from(value) : undefined;
        if (!bytes) continue;
        const texts = value instanceof Uint8Array ? updateTexts(value) : undefined;
        for (const [token, pattern] of patterns) {
          if (bytes.includes(pattern)) found[token].add(`${prefix}${name}.${column}`);
          if (texts?.some((text) => text.includes(token))) found[token].add(`${prefix}${name}.${column} (decoded)`);
        }
      }
    }
  }
}

const empty = (tokens) => Object.fromEntries(tokens.map((token) => [token, new Set()]));
const sorted = (found) => Object.fromEntries(Object.entries(found).map(([token, places]) => [token, [...places].sort()]));

/** For each token, the replica's `table.column` places holding it, raw or decoded (marked so). */
export async function replicaTokens(replica, tokens) {
  const found = empty(tokens);
  const tables = (await replica.read("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map(({ name }) => name);
  const rows = new Map();
  for (const name of tables) {
    try {
      rows.set(name, await replica.read(`SELECT * FROM ${quoted(name)}`));
    } catch {
      // A virtual table whose module this connection lacks: its shadow tables are scanned instead.
    }
  }
  scanRows((name) => rows.get(name), tables, tokens, found);
  return sorted(found);
}

function files(directory) {
  const list = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else list.push(path);
    }
  };
  walk(directory);
  return list;
}

/** For each token, the files under `directory` whose raw bytes hold it, as paths relative to `directory`. */
export function fileTokens(directory, tokens) {
  const found = empty(tokens);
  for (const path of files(directory)) {
    const bytes = readFileSync(path);
    for (const token of tokens) if (bytes.includes(Buffer.from(token))) found[token].add(relative(directory, path));
  }
  return sorted(found);
}

/**
 * For each token, where the committed database states a write-ahead log under `directory` still holds it, decoded. Each
 * `*-wal` file's valid frames are laid over a copy of its database file commit by commit, and every state is read
 * with SQLite and scanned as `replicaTokens` scans the live database: the log keeps the pages of rows deleted since
 * the last checkpoint, and with them their Yjs updates, which a raw scan of the log may not find whole.
 */
export function walTokens(directory, tokens) {
  const found = empty(tokens);
  for (const wal of files(directory).filter((path) => path.endsWith("-wal"))) {
    const log = readFileSync(wal);
    if (log.length < 32) continue;
    const pageSize = log.readUInt32BE(8);
    const salts = [log.readUInt32BE(16), log.readUInt32BE(20)];
    const base = readFileSync(wal.slice(0, -4));
    const scratch = mkdtempSync(join(tmpdir(), "nibloft-mixed-wal-"));
    try {
      const pages = new Map();
      let commit = 0;
      for (let at = 32; at + 24 + pageSize <= log.length; at += 24 + pageSize) {
        if (log.readUInt32BE(at + 8) !== salts[0] || log.readUInt32BE(at + 12) !== salts[1]) break;
        pages.set(log.readUInt32BE(at), log.subarray(at + 24, at + 24 + pageSize));
        const size = log.readUInt32BE(at + 4);
        if (!size) continue;
        commit++;
        const copy = join(scratch, `state-${commit}.sqlite`);
        writeFileSync(copy, base.subarray(0, Math.min(base.length, size * pageSize)));
        const fd = openSync(copy, "r+");
        try {
          for (const [page, data] of pages) if (page <= size) writeSync(fd, data, 0, pageSize, (page - 1) * pageSize);
          // A rollback-journal database, so that SQLite reads this file alone and looks for no log of its own.
          writeSync(fd, Buffer.from([1, 1]), 0, 2, 18);
        } finally {
          closeSync(fd);
        }
        const db = new DatabaseSync(copy, { readOnly: true });
        try {
          const tables = db
            .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
            .all()
            .map(({ name }) => name);
          const read = (name) => {
            try {
              return db.prepare(`SELECT * FROM ${quoted(name)}`).all();
            } catch {
              return undefined;
            }
          };
          scanRows(read, tables, tokens, found, `${relative(directory, wal)}: `);
        } finally {
          db.close();
        }
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  return sorted(found);
}

/**
 * Where the replica keeps each token: its tables, raw and decoded, its files, raw (`file ...`), and the committed states
 * its write-ahead log still holds. First lets the writes already queued finish, among them the log scrub a commit that
 * deleted text queues, with an empty write behind them.
 */
export async function keptAnywhere(ipad, tokens) {
  await ipad.replica.write(function* () {});
  const tables = await replicaTokens(ipad.replica, tokens);
  const files = fileTokens(ipad.directory, tokens);
  const log = walTokens(ipad.directory, tokens);
  return Object.fromEntries(tokens.map((token) => [token, [...tables[token], ...files[token].map((file) => `file ${file}`), ...log[token]]]));
}
