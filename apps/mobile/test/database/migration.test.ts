import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { replicaMigrations } from "../../src/storage/migrations";
import { ReplicaManager } from "../../src/storage/manager";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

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
      expect(await current.read("SELECT version, id FROM replica_migrations ORDER BY version DESC LIMIT 1")).toEqual([
        { version: viewing + 1, id: 501 },
      ]);
      expect(await current.read("SELECT key, viewed_order FROM database_selections")).toEqual([{ key: "old", viewed_order: 0 }]);
    } finally {
      await current.close();
    }
  } finally {
    await removeTestTempDir(root);
  }
});
