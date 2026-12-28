import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { CaptureQueue } from "../../../src/capture/queue";
import { resumeSearchIndex } from "../../../src/search/indexing";
import { searchReplica } from "../../../src/search/query";
import type { SqlDriver } from "../../../src/storage/driver";
import { databaseName } from "../../../src/storage/layout";
import { ReplicaManager } from "../../../src/storage/manager";
import { replicaMigrations } from "../../../src/storage/migrations";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { identity } from "../fixtures";

// A replica written by the app's code at an older commit (README.md), upgraded by this one.
const search = (name: string) => /^(replica_search|search_)/.test(name);
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTestTempDir(root);
});

async function unpack() {
  const root = makeTestTempDir("nibloft-old-replica-");
  roots.push(root);
  for (const name of await readdir(import.meta.dirname)) {
    if (!name.endsWith(".gz")) continue;
    const path = join(root, ...name.slice(0, -3).split("__"));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, gunzipSync(await readFile(join(import.meta.dirname, name))));
  }
  const [account] = await readdir(join(root, "accounts"));
  return { root, database: join(root, "accounts", account!, databaseName) };
}

/** Every table that is not search's, row by row, and the schema of everything that is not search's. */
function dump(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = (
      db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {
        name: string;
        sql: string;
      }[]
    ).filter(({ name, sql }) => !search(name) && !/VIRTUAL TABLE/i.test(sql) && name !== "replica_migrations");
    const rows: Record<string, string[]> = {};
    for (const { name } of tables) {
      rows[name] = (db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[])
        .map((row) => JSON.stringify(row, (_, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v)))
        .sort();
    }
    const schema = (db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all() as { name: string; tbl_name: string }[]).filter(
      ({ name, tbl_name }) => !search(name) && !search(tbl_name),
    );
    return { rows, schema };
  } finally {
    db.close();
  }
}

/** The node driver, keeping the statements it runs. */
function recording(statements: string[]): SqlDriver {
  return {
    ...nodeSql,
    async open(directory) {
      const connection = await nodeSql.open(directory);
      return {
        ...connection,
        exec: (sql) => (statements.push(sql), connection.exec(sql)),
        run: (sql, args) => (statements.push(sql), connection.run(sql, args)),
      };
    },
  };
}

const ids = (hits: { id: string }[]) => hits.map(({ id }) => id).sort();

it("upgrades through 402 and the rebuild without changing anything but search, and finds titles at once and bodies after", async () => {
  const { root, database } = await unpack();
  // The migrations between the fixture's commit and 402 first: they may change their own tables.
  const position = replicaMigrations.findIndex(({ id }) => id === 402);
  await (await new ReplicaManager(nodeSql, nodeFiles(root), replicaMigrations.slice(0, position)).open(identity)).close();
  const before = dump(database);
  // The queued work the fixture holds, so that comparing the rows compares it too.
  expect(before.rows.sync_outbox).toHaveLength(1);
  expect(before.rows.document_updates).toHaveLength(1);
  expect(before.rows.document_edits).toHaveLength(1);
  expect(before.rows.document_heads).toHaveLength(1);
  expect(before.rows.capture_queue).toHaveLength(1);
  expect(before.rows.discovery_links).toEqual([JSON.stringify({ page_id: "pg20", target_id: "target" })]);
  // Then 402 only: migrations added after it may change their own tables too.
  const through402 = replicaMigrations.slice(0, position + 1);
  const statements: string[] = [];
  const replica = await new ReplicaManager(recording(statements), nodeFiles(root), through402).open(identity);
  try {
    expect(await replica.read("SELECT id FROM replica_migrations WHERE id = 402")).toEqual([{ id: 402 }]);
    expect(dump(database)).toEqual(before);
    // Titles straight after opening, accents and case folded as the server folds them.
    expect(await searchReplica(replica, "strasse")).toEqual([]);
    expect(ids(await searchReplica(replica, "straße cafe", { limit: 50 }))).toHaveLength(24);
    expect(ids(await searchReplica(replica, "legacy title 7"))).toEqual(["pg07"]);
    expect(await searchReplica(replica, "kaffeehauser")).toEqual([]);
    statements.length = 0;
    await resumeSearchIndex(replica, () => true);
    expect(dump(database)).toEqual(before);
    // The rebuild leaves the links it would write again as they are.
    expect(statements.filter((sql) => /INSERT INTO search_pages|UPDATE search_pages/.test(sql)).length).toBeGreaterThan(0);
    expect(statements.filter((sql) => /discovery_links/.test(sql) && !/^\s*SELECT/.test(sql))).toEqual([]);
    expect(ids(await searchReplica(replica, "kaffeehauser", { limit: 50 }))).toHaveLength(16);
    expect(await searchReplica(replica, "body pg03")).toMatchObject([{ id: "pg03", match: "content", locator: { pageId: "pg03", block: "block-0" } }]);
    // A link counts with the title its page has here, never with one that was saved with it.
    expect(ids(await searchReplica(replica, "visible target"))).toEqual(["pg20", "target"]);
    expect(await searchReplica(replica, "saved target name")).toEqual([]);
    expect(await searchReplica(replica, "hidden target name")).toEqual([]);
  } finally {
    await replica.close();
  }
});

it("opens with every migration of this version and keeps the queued work", async () => {
  const { root } = await unpack();
  const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open(identity);
  try {
    expect(await replica.read("SELECT id, state FROM sync_outbox")).toEqual([{ id: "queued", state: "queued" }]);
    expect(await replica.read("SELECT page_id, operation_id FROM document_updates")).toEqual([{ page_id: "pg01", operation_id: "unsent" }]);
    expect(await replica.read("SELECT page_id, operation_id, dispatched FROM document_edits")).toEqual([
      { page_id: "pg01", operation_id: "unsent", dispatched: 0 },
    ]);
    expect(await replica.read("SELECT page_id, blocked FROM document_heads")).toEqual([{ page_id: "pg02", blocked: "locked" }]);
    expect((await new CaptureQueue(replica).list()).map(({ id }) => id)).toEqual(["capture"]);
    expect(ids(await searchReplica(replica, "legacy title 7"))).toEqual(["pg07"]);
    await resumeSearchIndex(replica, () => true);
    expect(ids(await searchReplica(replica, "kaffeehauser", { limit: 50 }))).toHaveLength(16);
  } finally {
    await replica.close();
  }
});
