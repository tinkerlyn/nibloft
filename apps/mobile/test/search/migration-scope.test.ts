import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { expect, it } from "vitest";
import { CaptureQueue } from "../../src/capture/queue";
import { resumeSearchIndex } from "../../src/search/indexing";
import { searchPagesMigration } from "../../src/search/migration";
import { searchReplica } from "../../src/search/query";
import { appendDocumentUpdate, type Replica } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { storageTransaction } from "../../src/storage/transaction";
import { replicaMigrations } from "../../src/storage/migrations";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { body, generation, identity, page, sidebar } from "./fixtures";

// Migration 402 replaces the search index. It must change search tables only: never the outbox, unsent Document
// edits, captures or any other queued work.
const search = (name: string) => /^(replica_search|search_)/.test(name);

it("writes, creates and drops only search tables, indexes and triggers", () => {
  const targets = new Set<string>();
  const patterns = [
    /\b(?:INSERT(?: OR IGNORE)? INTO|UPDATE(?!\s+(?:OF|ON)\b)|DELETE FROM|DROP TABLE|DROP INDEX|DROP TRIGGER|CREATE TABLE|CREATE VIRTUAL TABLE|CREATE INDEX|CREATE TRIGGER)\s+(\w+)/g,
    /\bCREATE (?:INDEX|TRIGGER)\s+\w+\s+(?:AFTER \w+(?: OF [\w, ]+)? )?ON\s+(\w+)/g,
  ];
  for (const statement of searchPagesMigration.statements) {
    for (const pattern of patterns) for (const [, name] of statement.matchAll(pattern)) targets.add(name!);
  }
  expect([...targets].filter((name) => !search(name))).toEqual([]);
  expect(targets).toContain("search_pages");
});

async function dump(replica: Replica) {
  const tables = (await replica.read<{ name: string; sql: string }>(
    "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'replica_migrations' ORDER BY name",
  )).filter(({ name }) => !search(name));
  const rows: Record<string, string[]> = {};
  for (const { name } of tables) rows[name] = (await replica.read(`SELECT * FROM "${name}"`)).map((row) => JSON.stringify(row)).sort();
  const others = await replica.read<{ name: string; sql: string | null }>(
    "SELECT name, sql FROM sqlite_schema WHERE type IN ('index', 'trigger', 'view') ORDER BY name",
  );
  return { tables, rows, others: others.filter(({ name }) => !search(name) && !/^search|_search/.test(name)) };
}

it("leaves every other table, its rows and queued work unchanged when an install upgrades", async () => {
  const root = makeTestTempDir("nibloft-search-402-");
  const files = nodeFiles(root);
  const before402 = replicaMigrations.findIndex(({ id }) => id === 402);
  expect(before402).toBeGreaterThan(0);
  try {
    const old = await new ReplicaManager(nodeSql, files, replicaMigrations.slice(0, before402)).open(identity);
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
    const before = await dump(old);
    await old.close();

    const upgraded = await new ReplicaManager(nodeSql, files).open(identity);
    try {
      expect(await upgraded.read("SELECT id FROM replica_migrations WHERE id = 402")).toEqual([{ id: 402 }]);
      expect(await dump(upgraded)).toEqual(before);
      expect(before.rows.sync_outbox).toHaveLength(1);
      expect(before.rows.document_updates).toHaveLength(1);
      expect((await new CaptureQueue(upgraded).list()).map(({ id }) => id)).toEqual(["capture"]);
      // Titles are searchable as soon as the app opens; bodies come back with the background rebuild.
      expect((await searchReplica(upgraded, "kept")).map(({ id }) => id)).toEqual(["p"]);
      await resumeSearchIndex(upgraded, () => true);
      expect((await searchReplica(upgraded, "downloaded passage")).map(({ id }) => id)).toEqual(["p"]);
      expect(await dump(upgraded)).toEqual(before);
    } finally {
      await upgraded.close();
    }
  } finally {
    await removeTestTempDir(root);
  }
});
