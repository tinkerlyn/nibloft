import { nibloftCore } from "../../modules/nibloft-core";
import { appendDocumentUpdate } from "../../src/storage/base/documents";
import { putCursor } from "../../src/storage/base/cursors";
import type { SqlDriver } from "../../src/storage/driver";
import { ReplicaError } from "../../src/storage/errors";
import { expoReplicaFiles, expoSql } from "../../src/storage/expo";
import { child } from "../../src/storage/layout";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations, type Migration } from "../../src/storage/migrations";
import { testDirectory, testIdentity } from "./storage.corpus";

export async function crashStorageTest(mode: "crash" | "recover") {
  const parent = await expoReplicaFiles.root();
  await expoReplicaFiles.mkdir(parent, false);
  const root = child(parent, "process-kill-test");
  const files = { ...expoReplicaFiles, root: async () => root };
  let armed = false;
  const driver: SqlDriver = {
    ...expoSql,
    async open(directory) {
      const conn = await expoSql.open(directory);
      await conn.exec("PRAGMA cache_size = 8");
      return {
        ...conn,
        async run(sql, args) {
          const result = await conn.run(sql, args);
          if (armed && sql.startsWith("INSERT INTO replica_cursors")) {
            if (!(await conn.inTransaction())) throw new Error("The fault was reached outside of a SQLite transaction.");
            const wal = child(directory, "replica.sqlite-wal");
            const bytes = (await files.digest(wal)).size;
            if (bytes < 1024 * 1024) throw new Error("The kill fixture did not spill uncommitted pages to the WAL.");
            await nibloftCore.writeSmokeResult(JSON.stringify({ state: "in-transaction", walBytes: bytes }));
            await new Promise<never>(() => {});
          }
          return result;
        },
      };
    },
  };
  const probeMigration: Migration = { owner: "R03", id: 200, statements: ["CREATE TABLE version_probe(id INTEGER PRIMARY KEY)"] };
  if (mode === "crash") {
    await files.remove(root);
  } else {
    const directory = await testDirectory(files);
    const db = child(directory, "replica.sqlite");
    const wal = db + "-wal";
    const before = await Promise.all([files.digest(db), files.digest(wal)]);
    const old = await new ReplicaManager(expoSql, files).open(testIdentity).catch((error: unknown) => error);
    if (!(old instanceof ReplicaError) || old.code !== "update-app") {
      throw new Error(`Older binary did not detect the newer version in the WAL: ${String(old)}`);
    }
    const after = await Promise.all([files.digest(db), files.digest(wal)]);
    if (before.some(({ hash }, i) => after[i]?.hash !== hash)) throw new Error("The older binary changed the DB or WAL.");
  }
  const manager = new ReplicaManager(mode === "crash" ? driver : expoSql, files, [...replicaMigrations, probeMigration]);
  const store = await manager.open(testIdentity);
  if (mode === "crash") {
    await store.write(function* (tx) {
      yield* appendDocumentUpdate(tx, { pageId: "doc", operationId: "before", bytes: Uint8Array.of(1), origin: "local" });
      yield* putCursor(tx, { stream: "document", scope: "doc", cursor: "1", position: 1 });
    });
    armed = true;
    await store.write(function* (tx) {
      yield* appendDocumentUpdate(tx, { pageId: "doc", operationId: "during", bytes: new Uint8Array(2 * 1024 * 1024), origin: "local" });
      yield* putCursor(tx, { stream: "document", scope: "doc", cursor: "2", position: 2 });
    });
    throw new Error("The uncommitted transaction unexpectedly finished.");
  }
  const updates = await store.read("SELECT operation_id FROM document_updates");
  const cursors = await store.read("SELECT cursor FROM replica_cursors");
  await store.close();
  await files.remove(root);
  await nibloftCore.writeSmokeResult(JSON.stringify({ state: "recovered", olderAppRefused: true, updates, cursors }));
}
