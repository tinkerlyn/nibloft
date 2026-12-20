import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { copyFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { constants, DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CaptureQueue } from "../../src/capture/queue";
import { resumeSearchIndex } from "../../src/search/indexing";
import { searchPagesMigration } from "../../src/search/migration";
import { searchReplica } from "../../src/search/query";
import { appendDocumentUpdate } from "../../src/storage";
import { databaseName } from "../../src/storage/layout";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { storageTransaction } from "../../src/storage/transaction";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { body, generation, identity, page, sidebar } from "./fixtures";

// Migration 402 replaces the search index. It must change search tables only: never the outbox, unsent Document
// edits, captures or any other queued work. SQLite's authorizer reports every table a statement writes, however it
// is spelled (quoted, schema-qualified, REPLACE, OR IGNORE), and the writes of the triggers a statement fires.
const search = (name: string) => /^(replica_search|search_)/.test(name);
// The authorizer came with Node 24 (the repository's types and CI's Node 22 predate it). Without it, only the rows and
// the schema are compared.
type Authorizer = (action: number, first: string | null, second: string | null, schema: string | null, trigger: string | null) => number;
const setAuthorizer = (db: DatabaseSync, callback: Authorizer | null) =>
  (db as unknown as { setAuthorizer(callback: Authorizer | null): void }).setAuthorizer(callback);
const hasAuthorizer = typeof (DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }).setAuthorizer === "function";
const code = constants as unknown as Record<string, number>;
const queuedWork = [
  "sync_outbox",
  "sync_detached_updates",
  "document_updates",
  "document_edits",
  "document_heads",
  "document_drafts",
  "page_cover_drafts",
  "file_page_outbox",
  "capture_queue",
  "file_ink_commands",
  "surface_ink_ops",
  "preference_commands",
  "ink_recovery",
];

let root: string;
/** The replica before 402, with a row in every table (a copy: the app would not open it, as some rows break CHECKs). */
let before402: string;

async function databaseIn(dir: string): Promise<string> {
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name === databaseName) return join(entry.parentPath, entry.name);
  }
  throw new Error("no replica database");
}

const columns = (db: DatabaseSync, table: string) =>
  (db.prepare(`PRAGMA table_xinfo("${table}")`).all() as { name: string; type: string; hidden: number }[]).filter(({ hidden }) => hidden === 0);
const tables = (db: DatabaseSync) =>
  (
    db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string; sql: string }[]
  ).filter(({ name, sql }) => !search(name) && !/VIRTUAL TABLE/i.test(sql));

/** One row in every table that has none, of the column types it declares. */
function seedEveryTable(db: DatabaseSync) {
  db.exec("PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON");
  const value = (type: string) => (/INT/i.test(type) ? 1 : /REAL|FLOA|DOUB/i.test(type) ? 1.5 : /BLOB/i.test(type) ? Uint8Array.of(0) : "x");
  for (let pass = 0; pass < 3; pass++) {
    for (const { name } of tables(db)) {
      if (db.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get()) continue;
      const cols = columns(db, name);
      try {
        db.prepare(`INSERT INTO "${name}"(${cols.map((c) => `"${c.name}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(
          ...cols.map(({ type }) => value(type)),
        );
      } catch {
        // A trigger refused this row; another pass may succeed once the rows it looks for exist.
      }
    }
  }
  db.exec("PRAGMA ignore_check_constraints = OFF; PRAGMA foreign_keys = ON");
}

function dump(db: DatabaseSync) {
  const rows: Record<string, string[]> = {};
  for (const { name } of tables(db)) {
    if (name === "replica_migrations") continue;
    rows[name] = (db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[])
      .map((row) => JSON.stringify(row, (_, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v)))
      .sort();
  }
  const schema = (db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all() as { name: string; tbl_name: string }[]).filter(
    ({ name, tbl_name }) => !search(name) && !search(tbl_name),
  );
  return { rows, schema };
}

const writes = new Set([
  code.SQLITE_CREATE_INDEX,
  code.SQLITE_CREATE_TABLE,
  code.SQLITE_CREATE_TEMP_INDEX,
  code.SQLITE_CREATE_TEMP_TABLE,
  code.SQLITE_CREATE_TEMP_TRIGGER,
  code.SQLITE_CREATE_TEMP_VIEW,
  code.SQLITE_CREATE_TRIGGER,
  code.SQLITE_CREATE_VIEW,
  code.SQLITE_DELETE,
  code.SQLITE_DROP_INDEX,
  code.SQLITE_DROP_TABLE,
  code.SQLITE_DROP_TEMP_INDEX,
  code.SQLITE_DROP_TEMP_TABLE,
  code.SQLITE_DROP_TEMP_TRIGGER,
  code.SQLITE_DROP_TEMP_VIEW,
  code.SQLITE_DROP_TRIGGER,
  code.SQLITE_DROP_VIEW,
  code.SQLITE_INSERT,
  code.SQLITE_UPDATE,
  code.SQLITE_ALTER_TABLE,
  code.SQLITE_CREATE_VTABLE,
  code.SQLITE_DROP_VTABLE,
]);
// The table an action changes: index, trigger and ALTER actions name it second.
const indexOrTrigger = new Set([
  code.SQLITE_CREATE_INDEX,
  code.SQLITE_CREATE_TEMP_INDEX,
  code.SQLITE_CREATE_TRIGGER,
  code.SQLITE_CREATE_TEMP_TRIGGER,
  code.SQLITE_DROP_INDEX,
  code.SQLITE_DROP_TEMP_INDEX,
  code.SQLITE_DROP_TRIGGER,
  code.SQLITE_DROP_TEMP_TRIGGER,
  code.SQLITE_ALTER_TABLE,
]);
const elsewhere = new Set([code.SQLITE_ATTACH, code.SQLITE_DETACH, code.SQLITE_ANALYZE]);

type SchemaEntry = { type: string; name: string; tbl_name: string; sql: string };
/** The indexes and triggers a migration can add (automatic indexes come with their table). */
const indexesAndTriggers = (db: DatabaseSync) =>
  db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY name").all() as SchemaEntry[];
// What 402 creates, all on search tables: search_pages and replica_search_entries.
const created402 = [
  "search_body_delete",
  "search_body_retire",
  "search_entries_source",
  "search_page_delete",
  "search_page_insert",
  "search_page_retire",
  "search_page_title",
  "search_pages_cleared",
  "search_pages_delete",
  "search_pages_insert",
  "search_pages_update",
];
/** The tables a trigger's body writes: after INSERT or REPLACE INTO, UPDATE and DELETE FROM, however quoted. */
const writeTargets = (sql: string) =>
  [...sql.replace(/^[\s\S]*?\bBEGIN\b/i, "").matchAll(/\b(?:INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(?:["`[]?main["`\]]?\.)?["`[]?(\w+)/gi)].map(
    (match) => match[1]!,
  );
/**
 * Without the authorizer (Node 22): the indexes and triggers on tables that are not search's are unchanged, the ones
 * added are exactly 402's, and their bodies write search tables only.
 */
function schemaStrays(before: SchemaEntry[], after: SchemaEntry[]) {
  const key = ({ type, name, tbl_name, sql }: SchemaEntry) => `${type} ${name} ON ${tbl_name}: ${sql}`;
  const was = new Set(before.map(key));
  const now = new Set(after.map(key));
  const strays: string[] = [];
  for (const entry of before) if (!search(entry.tbl_name) && !now.has(key(entry))) strays.push(`dropped or changed ${entry.type} ${entry.name} on ${entry.tbl_name}`);
  for (const entry of after) {
    if (was.has(key(entry))) continue;
    if (!search(entry.tbl_name)) strays.push(`created ${entry.type} ${entry.name} on ${entry.tbl_name}`);
    else if (!created402.includes(entry.name)) strays.push(`created ${entry.type} ${entry.name}, which 402 does not`);
    else if (entry.type === "trigger") for (const table of writeTargets(entry.sql)) if (!search(table)) strays.push(`${entry.name} writes ${table}`);
  }
  return strays;
}

/** Runs the statements on a copy of the seeded replica and lists every write to a table that is not search's. */
async function scope(statements: readonly string[]) {
  const dir = makeTestTempDir("nibloft-search-402-scope-");
  const path = join(dir, databaseName);
  await copyFile(before402, path);
  const db = new DatabaseSync(path);
  try {
    // The generic rows don't satisfy every foreign key; the scope check does not need them to.
    db.exec("PRAGMA foreign_keys = OFF");
    const before = dump(db);
    const schemaBefore = indexesAndTriggers(db);
    const triggersBefore = new Set((db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger'").all() as { name: string }[]).map(({ name }) => name));
    const strays: string[] = [];
    let checking = true;
    if (hasAuthorizer)
      setAuthorizer(db, (action, first, second, _schema, trigger) => {
        if (!checking) return code.SQLITE_OK!;
        const table = indexOrTrigger.has(action) ? second : first;
        const setting = action === code.SQLITE_PRAGMA && second !== null;
        if (elsewhere.has(action) || setting) strays.push(`action ${action} ${first ?? ""}`);
        else if (writes.has(action) && table && !search(table) && table !== "sqlite_master") {
          strays.push(`${trigger ? `trigger ${trigger}: ` : ""}action ${action} on ${table}`);
        }
        return code.SQLITE_OK!;
      });
    db.exec("BEGIN");
    for (const sql of statements) db.exec(sql);
    const schemaAfter = indexesAndTriggers(db);
    // A trigger's statements are checked when a statement that fires it is prepared.
    checking = false;
    const added = (db.prepare("SELECT name, tbl_name FROM sqlite_schema WHERE type = 'trigger'").all() as { name: string; tbl_name: string }[]).filter(
      ({ name }) => !triggersBefore.has(name),
    );
    const fired = [...new Set(added.map(({ tbl_name }) => tbl_name))].map((table) => [table, columns(db, table)] as const);
    checking = true;
    for (const [table, columns] of fired) {
      const cols = columns.map(({ name }) => `"${name}" = "${name}"`);
      db.prepare(`INSERT INTO "${table}" DEFAULT VALUES`);
      db.prepare(`DELETE FROM "${table}" WHERE 0`);
      db.prepare(`UPDATE "${table}" SET ${cols.join(", ")} WHERE 0`);
    }
    if (hasAuthorizer) setAuthorizer(db, null);
    db.exec("COMMIT");
    return { strays, before, after: dump(db), triggers: added.length, schema: schemaStrays(schemaBefore, schemaAfter), schemaBefore, schemaAfter };
  } finally {
    db.close();
    await removeTestTempDir(dir);
  }
}

beforeAll(async () => {
  root = makeTestTempDir("nibloft-search-402-");
  const position = replicaMigrations.findIndex(({ id }) => id === 402);
  expect(position).toBeGreaterThan(0);
  const old = await new ReplicaManager(nodeSql, nodeFiles(root), replicaMigrations.slice(0, position)).open(identity);
  await old.write(function* (tx) {
    yield* tx.run({ table: "sync_frames" }, "INSERT INTO sync_frames VALUES ('sidebar', ?)", [JSON.stringify({ ...sidebar, hidden: [] })]);
    yield* tx.run({ table: "sync_frames" }, "INSERT INTO sync_frames VALUES ('page:p', ?)", [JSON.stringify({ ...page("p"), title: "Kept title" })]);
    yield* tx.run({ table: "sync_catalog" }, "INSERT INTO sync_catalog VALUES (1, ?, NULL, 'session', NULL)", [JSON.stringify({ incarnation: generation })]);
    yield* tx.run({ table: "download_pages" }, "INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES ('p', 'document', ?, '1', ?)", [
      generation,
      body("Downloaded passage"),
    ]);
    // The trigram index's title row, as migration 400 and the catalog left it.
    yield* storageTransaction(tx).runInternal(
      { table: "replica_search_entries", key: "p" },
      "INSERT INTO replica_search_entries(page_id, source, is_title, entry_key, text, original) VALUES ('p', 'catalog', 1, 'catalog:title', 'kept title', 'Kept title')",
    );
    yield* tx.run(
      { table: "sync_outbox" },
      "INSERT INTO sync_outbox(id, command, effect, generation, session, state) VALUES ('queued', '{\"type\":\"rename\"}', '{}', ?, 'session', 'queued')",
      [generation],
    );
    yield* appendDocumentUpdate(tx, { pageId: "p", operationId: "unsent", bytes: Uint8Array.of(0, 0), origin: "local" });
  });
  await new CaptureQueue(old).confirm({ text: "Unsent capture" }, "capture");
  await old.close();
  before402 = join(makeTestTempDir("nibloft-search-402-seeded-"), databaseName);
  await copyFile(await databaseIn(root), before402);
  const db = new DatabaseSync(before402);
  try {
    seedEveryTable(db);
  } finally {
    db.close();
  }
});
afterAll(async () => {
  await removeTestTempDir(root);
  await removeTestTempDir(join(before402, ".."));
});

it("seeds a row in every table that is not search's, queued work included", () => {
  const db = new DatabaseSync(before402, { readOnly: true });
  try {
    const empty = tables(db).filter(({ name }) => !db.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get());
    expect(empty.map(({ name }) => name)).toEqual([]);
    const names = new Set(tables(db).map(({ name }) => name));
    for (const table of queuedWork) expect(names, table).toContain(table);
  } finally {
    db.close();
  }
});

it("writes, creates and drops only search tables, indexes and triggers, and leaves every other row as it was", async () => {
  const result = await scope(searchPagesMigration.statements);
  if (hasAuthorizer) expect(result.strays).toEqual([]);
  expect(result.after).toEqual(result.before);
  expect(result.triggers).toBeGreaterThan(0);
  expect(result.schema).toEqual([]);
  const was = new Set(result.schemaBefore.map(({ name, sql }) => name + sql));
  expect(result.schemaAfter.filter(({ name, sql }) => !was.has(name + sql)).map(({ name }) => name)).toEqual(created402);
});

it.each([
  "CREATE TRIGGER search_stray AFTER DELETE ON search_pages BEGIN INSERT INTO \"sync_detached_updates\" SELECT * FROM sync_detached_updates WHERE 0; END",
  "CREATE TRIGGER search_stray AFTER UPDATE OF reason ON download_pages BEGIN UPDATE search_pages SET body = body; END",
  "CREATE INDEX search_stray ON document_drafts(session)",
  "CREATE INDEX search_stray ON search_pages(title)",
  "DROP TRIGGER release_page_cover_file",
  `DROP TRIGGER search_pages_cleared; CREATE TRIGGER search_pages_cleared AFTER UPDATE OF body ON search_pages BEGIN DELETE FROM [capture_queue]; END`,
  `DROP TRIGGER search_body_retire; CREATE TRIGGER search_body_retire AFTER UPDATE OF source ON replica_search_entries BEGIN UPDATE OR IGNORE "sync_outbox" SET state = state; END`,
])("catches a stray index or trigger on any Node version: %s", async (stray) => {
  expect((await scope([...searchPagesMigration.statements, stray])).schema).not.toEqual([]);
});

describe.runIf(hasAuthorizer)("under the authorizer", () => {
  it.each([
    `DELETE FROM "document_drafts"`,
    "REPLACE INTO file_page_outbox SELECT * FROM file_page_outbox",
    "INSERT OR REPLACE INTO page_cover_drafts SELECT * FROM page_cover_drafts",
    "UPDATE OR IGNORE sync_outbox SET state = state",
    "DELETE FROM main.document_updates",
    "CREATE TRIGGER search_stray AFTER INSERT ON search_pages BEGIN DELETE FROM capture_queue; END",
    "CREATE TRIGGER search_stray AFTER UPDATE OF body ON search_pages BEGIN UPDATE sync_detached_updates SET rowid = rowid; END",
    "ALTER TABLE sync_outbox ADD COLUMN stray TEXT",
    "CREATE INDEX search_stray ON sync_outbox(state)",
    "DROP TRIGGER release_page_cover_file",
    "PRAGMA user_version = 1",
  ])("catches a stray write: %s", async (stray) => {
    expect((await scope([...searchPagesMigration.statements, stray])).strays).not.toEqual([]);
  });
});

it("keeps queued work when an install upgrades, finds titles at once and bodies after the rebuild", async () => {
  const raw = new DatabaseSync(await databaseIn(root), { readOnly: true });
  const before = dump(raw);
  raw.close();
  // Through 402: later migrations (1401, PDF ink) change their own tables, which is not what this checks.
  const through402 = replicaMigrations.slice(0, replicaMigrations.findIndex(({ id }) => id === 402) + 1);
  const upgraded = await new ReplicaManager(nodeSql, nodeFiles(root), through402).open(identity);
  const after = async () => {
    const db = new DatabaseSync(await databaseIn(root), { readOnly: true });
    try {
      return dump(db);
    } finally {
      db.close();
    }
  };
  try {
    expect(await upgraded.read("SELECT id FROM replica_migrations WHERE id = 402")).toEqual([{ id: 402 }]);
    expect(await upgraded.read("SELECT id, state FROM sync_outbox WHERE id = 'queued'")).toEqual([{ id: "queued", state: "queued" }]);
    expect(await upgraded.read("SELECT operation_id FROM document_updates WHERE operation_id = 'unsent'")).toEqual([{ operation_id: "unsent" }]);
    expect((await new CaptureQueue(upgraded).list()).map(({ id }) => id)).toContain("capture");
    expect((await searchReplica(upgraded, "kept")).map(({ id }) => id)).toEqual(["p"]);
    expect(await after()).toEqual(before);
    await resumeSearchIndex(upgraded, () => true);
    expect((await searchReplica(upgraded, "downloaded passage")).map(({ id }) => id)).toEqual(["p"]);
    expect(await after()).toEqual(before);
  } finally {
    await upgraded.close();
  }
});
