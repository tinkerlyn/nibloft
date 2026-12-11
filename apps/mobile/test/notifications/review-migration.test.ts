import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
// Migration 900 on a replica built without it and holding data.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrationRanges, replicaMigrations, validateMigrations, type Migration } from "../../src/storage/migrations";
import { ReplicaManager } from "../../src/storage/manager";
import { pushStore, deliveryLedger } from "../../src/notifications/store";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const identity = { canonicalOrigin: "https://nibloft.example.test", instanceId: "0123456789abcdef0123456789abcdef", accountId: "owner" };

it("upgrades a main-built replica with data, then refuses a different migration at its position", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "push-migration-"));
  try {
    const position = replicaMigrations.findIndex((migration) => migration.id === 900);
    expect(position).toBeGreaterThan(0);
    const released = replicaMigrations.slice(0, position);
    const old = await new ReplicaManager(nodeSql, nodeFiles(root), released).open(identity);
    await old.write(function* (tx) {
      yield* tx.run({ table: "timer_snapshot" }, "INSERT INTO timer_snapshot(singleton, value) VALUES (1, ?)", ['{"probe":true}']);
    });
    await old.close();
    const upgraded = await new ReplicaManager(nodeSql, nodeFiles(root)).open(identity);
    const store = pushStore(upgraded);
    await store.write({ categories: ["mention"] });
    expect((await store.read()).categories).toEqual(["mention"]);
    expect(await deliveryLedger(upgraded).claim("k", 10, 1)).toBe(true);
    expect(await upgraded.read("SELECT value FROM timer_snapshot WHERE singleton = ?", [1])).toEqual([{ value: '{"probe":true}' }]);
    await upgraded.close();
    // Another migration lands at the position this replica already filled with 900.
    const used = new Set<string>(replicaMigrations.map((m) => m.owner));
    const [owner, id] = (Object.entries(migrationRanges) as [Migration["owner"], number][]).find(([name]) => !used.has(name))!;
    const other: Migration = { owner, id, statements: ["CREATE TABLE other_probe (x INTEGER) STRICT"] };
    const swapped = [...released, other, ...replicaMigrations.slice(position)];
    expect(() => validateMigrations(swapped)).not.toThrow();
    await expect(new ReplicaManager(nodeSql, nodeFiles(root), swapped).open(identity)).rejects.toMatchObject({ code: "migration" });
  } finally {
    await removeTestTempDir(root);
  }
});
