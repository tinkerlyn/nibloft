import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { replicaMigrations } from "../../src/storage/migrations";
import { ReplicaManager } from "../../src/storage/manager";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

it("upgrades the released history without losing a queued row edit", async () => {
  const root = await mkdtemp(join(tmpdir(), "nibloft-database-upgrade-"));
  const files = nodeFiles(root);
  const position = replicaMigrations.findIndex((migration) => migration.id === 500);
  expect(position).toBeGreaterThan(0);
  const shipped = replicaMigrations.slice(0, position);
  const command = JSON.stringify({ id: "c1", type: "row.setCells", payload: { id: "r", databaseId: "d", values: { x: 1 } }, base: {}, dependsOn: [] });
  try {
    const previous = await new ReplicaManager(nodeSql, files, shipped).open(testIdentity);
    try {
      await previous.write(function* (tx) {
        yield* tx.run(
          { table: "sync_outbox" },
          "INSERT INTO sync_outbox(sequence,id,command,effect,generation,session,state,base_values) VALUES (NULL,'c1',?,'{}','g','s','queued','{}')",
          [command],
        );
      });
    } finally {
      await previous.close();
    }
    const current = await new ReplicaManager(nodeSql, files).open(testIdentity);
    try {
      expect(await current.read("SELECT id, state, command FROM sync_outbox")).toEqual([{ id: "c1", state: "queued", command }]);
      expect(await current.read("SELECT version, id FROM replica_migrations WHERE id = 500")).toEqual([{ version: position + 1, id: 500 }]);
      expect(await current.read("SELECT key FROM database_selections")).toEqual([]);
    } finally {
      await current.close();
    }
  } finally {
    await removeTestTempDir(root);
  }
});

it("adds viewing recency without losing a queued row edit", async () => {
  const root = await mkdtemp(join(tmpdir(), "nibloft-database-upgrade-"));
  const files = nodeFiles(root);
  const viewing = replicaMigrations.findIndex(({ id }) => id === 501);
  expect(viewing).toBeGreaterThan(0);
  const shipped = replicaMigrations.slice(0, viewing);
  const command = JSON.stringify({ id: "c1", type: "row.setCells", payload: { id: "r", databaseId: "d", values: { x: 1 } }, base: {}, dependsOn: [] });
  try {
    const previous = await new ReplicaManager(nodeSql, files, shipped).open(testIdentity);
    try {
      await previous.write(function* (tx) {
        yield* tx.run({ table: "database_selections" }, "INSERT INTO database_selections(key, database_id) VALUES ('old', 'd')");
        yield* tx.run(
          { table: "sync_outbox" },
          "INSERT INTO sync_outbox(sequence,id,command,effect,generation,session,state,base_values) VALUES (NULL,'c1',?,'{}','g','s','queued','{}')",
          [command],
        );
      });
    } finally {
      await previous.close();
    }
    const current = await new ReplicaManager(nodeSql, files, replicaMigrations.slice(0, viewing + 1)).open(testIdentity);
    try {
      expect(await current.read("SELECT id, state, command FROM sync_outbox")).toEqual([{ id: "c1", state: "queued", command }]);
      expect(await current.read("SELECT version, id FROM replica_migrations ORDER BY version DESC LIMIT 1")).toEqual([{ version: viewing + 1, id: 501 }]);
      expect(await current.read("SELECT key, viewed_order FROM database_selections")).toEqual([{ key: "old", viewed_order: 0 }]);
    } finally {
      await current.close();
    }
  } finally {
    await removeTestTempDir(root);
  }
});

it("retains a settled cell's signed revision when migrating a queued dependent edit", async () => {
  const root = await mkdtemp(join(tmpdir(), "nibloft-row-proof-upgrade-"));
  const files = nodeFiles(root);
  const shipped = replicaMigrations.slice(
    0,
    replicaMigrations.findIndex(({ id }) => id === 103),
  );
  const field = "p:amount";
  const revision = "100.50." + "a".repeat(64) + "." + "b".repeat(64);
  try {
    const previous = await new ReplicaManager(nodeSql, files, shipped).open(testIdentity);
    try {
      await previous.write(function* (tx) {
        const payload = { id: "row", databaseId: "db", values: { amount: 1 } };
        const first = { id: "first", type: "row.setCells", payload, base: { [field]: revision }, dependsOn: [] };
        const second = {
          id: "second",
          type: "row.setCells",
          payload: { ...payload, values: { amount: 2 } },
          base: { [field]: { commandId: "first" } },
          dependsOn: ["first"],
        };
        const receipt = { id: "first", outcome: "applied", target: { id: "row", revision, fields: { [field]: { revision, value: 1 } } } };
        yield* tx.run(
          { table: "sync_outbox" },
          "INSERT INTO sync_outbox(id, command, effect, generation, session, state, receipt) VALUES ('first', ?, '{}', 'g', 's', 'applied', ?), ('second', ?, '{}', 'g', 's', 'queued', NULL)",
          [JSON.stringify(first), JSON.stringify(receipt), JSON.stringify(second)],
        );
        yield* tx.run({ table: "sync_command_proofs" }, "INSERT INTO sync_command_proofs VALUES ('first', 'first', 'g', 's', 'row', 'db', NULL, 100000)");
        for (const [id, generation, session, state, type, outcome] of [
          ["different-session", "g", "old", "applied", "row.setCells", "applied"],
          ["different-generation", "old", "s", "applied", "row.setCells", "applied"],
          ["held", "g", "s", "not_sent", "row.setCells", "applied"],
          ["other-command", "g", "s", "applied", "page.rename", "applied"],
          ["refused", "g", "s", "applied", "row.setCells", "refused"],
        ]) {
          yield* tx.run(
            { table: "sync_outbox" },
            "INSERT INTO sync_outbox(id, command, effect, generation, session, state, receipt) VALUES (?, ?, '{}', ?, ?, ?, ?)",
            [id!, JSON.stringify({ ...first, id, type }), generation!, session!, state!, JSON.stringify({ ...receipt, id, outcome })],
          );
          yield* tx.run({ table: "sync_command_proofs" }, "INSERT INTO sync_command_proofs VALUES (?, ?, 'g', 's', 'row', 'db', NULL, 100000)", [id!, id!]);
        }
      });
    } finally {
      await previous.close();
    }
    const current = await new ReplicaManager(nodeSql, files).open(testIdentity);
    try {
      const [proof] = await current.read<{ row_revisions: string }>("SELECT row_revisions FROM sync_command_proofs WHERE id = 'first'");
      expect(JSON.parse(proof!.row_revisions)).toEqual({ [field]: revision });
      expect(await current.read("SELECT id, row_revisions FROM sync_command_proofs WHERE id <> 'first' ORDER BY id")).toEqual(
        ["different-generation", "different-session", "held", "other-command", "refused"].map((id) => ({ id, row_revisions: null })),
      );
      expect(await current.read("SELECT id FROM sync_outbox WHERE state = 'queued'")).toEqual([{ id: "second" }]);
    } finally {
      await current.close();
    }
  } finally {
    await removeTestTempDir(root);
  }
});

it("adds the folded sections to a replica in use, and keeps its databases, choices and queued edits", async () => {
  const root = await mkdtemp(join(tmpdir(), "nibloft-folds-upgrade-"));
  const files = nodeFiles(root);
  const position = replicaMigrations.findIndex(({ id }) => id === 508);
  const tables = ["database_selections", "database_row_properties", "sync_outbox"];
  try {
    const previous = await new ReplicaManager(nodeSql, files, replicaMigrations.slice(0, position)).open(testIdentity);
    const kept = async (replica: typeof previous) => Promise.all(tables.map((table) => replica.read(`SELECT * FROM ${table}`)));
    let before;
    try {
      await previous.write(function* (tx) {
        yield* tx.run({ table: "database_selections" }, "INSERT INTO database_selections(key, database_id) VALUES ('old', 'd')");
        yield* tx.run({ table: "database_row_properties" }, "INSERT INTO database_row_properties VALUES ('d', 'w', 'filled')");
        yield* tx.run(
          { table: "sync_outbox" },
          "INSERT INTO sync_outbox(sequence,id,command,effect,generation,session,state,base_values) VALUES (NULL,'c1','{\"id\":\"c1\",\"type\":\"row.setCells\"}','{}','g','s','queued','{}')",
        );
      });
      before = await kept(previous);
    } finally {
      await previous.close();
    }
    const current = await new ReplicaManager(nodeSql, files).open(testIdentity);
    try {
      expect(await kept(current)).toEqual(before);
      expect(before.map((rows) => rows.length)).toEqual([1, 1, 1]);
      expect(await current.read("SELECT * FROM database_section_folds")).toEqual([]);
      expect(await current.read("SELECT * FROM database_related_groups")).toEqual([]);
      expect(await current.read("SELECT * FROM database_last_tab")).toEqual([]);
      expect(await current.read("SELECT * FROM database_row_activity")).toEqual([]);
      expect(await current.read("SELECT * FROM database_section_views")).toEqual([]);
      expect(await current.read("SELECT * FROM database_page_files")).toEqual([]);
      expect(await current.read("SELECT * FROM database_file_changes")).toEqual([]);
    } finally {
      await current.close();
    }
  } finally {
    await removeTestTempDir(root);
  }
});
