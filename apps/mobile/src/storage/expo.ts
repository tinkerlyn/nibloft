import { CryptoDigestAlgorithm, digestStringAsync, randomUUID } from "expo-crypto";
import { openDatabaseAsync } from "expo-sqlite";
import { nibloftCore } from "../../modules/nibloft-core";
import type { Binding, ReplicaFiles, Row, SqlDriver } from "./driver";
import { databaseName } from "./layout";
import { ReplicaManager } from "./manager";

export const expoSql: SqlDriver = {
  async open(directory) {
    const db = await openDatabaseAsync(databaseName, { useNewConnection: true }, directory);
    return {
      exec: (sql) => db.execAsync(sql),
      async commitGuarded(check) {
        check();
        db.execSync("COMMIT");
      },
      all: <T extends Row>(sql: string, args: readonly Binding[] = []) => db.getAllAsync<T>(sql, [...args]),
      run: (sql, args = []) => db.runAsync(sql, [...args]),
      inTransaction: () => db.isInTransactionAsync(),
      interrupt: () => db.interruptSync(),
      close: () => db.closeAsync(),
    };
  },
  version: (directory) => nibloftCore.replicaVersion(directory),
};

export const expoReplicaFiles: ReplicaFiles = {
  root: () => nibloftCore.replicaRoot(),
  mkdir: (path, excluded) => nibloftCore.replicaMkdir(path, excluded),
  exists: (path) => nibloftCore.replicaExists(path),
  list: (path) => nibloftCore.replicaList(path),
  remove: (path) => nibloftCore.replicaRemove(path),
  copy: (from, to, excluded) => nibloftCore.replicaCopy(from, to, excluded),
  readText: (path) => nibloftCore.replicaReadText(path),
  writeText: (path, value, excluded) => nibloftCore.replicaWriteText(path, value, excluded),
  replace: (from, to) => nibloftCore.replicaReplace(from, to),
  move: (from, to) => nibloftCore.replicaMove(from, to),
  protect: (path, excluded) => nibloftCore.replicaProtect(path, excluded),
  create: (path, excluded) => nibloftCore.replicaCreate(path, excluded),
  size: (path) => nibloftCore.replicaSize(path),
  modifiedAt: async (path) => Number((await nibloftCore.replicaFingerprint(path)).modified.split(":")[0]) * 1000,
  fingerprint: (path) => nibloftCore.replicaFingerprint(path),
  append: (path, bytes) => nibloftCore.replicaAppend(path, bytes),
  digest: (path) => nibloftCore.replicaDigest(path),
  sync: (path) => nibloftCore.replicaSync(path),
  async lease(path) {
    await nibloftCore.replicaLease(path);
    return () => nibloftCore.replicaRelease(path);
  },
  sha256: (value) => digestStringAsync(CryptoDigestAlgorithm.SHA256, value),
  randomId: () => randomUUID().replace(/-/g, ""),
};

export const replicaStorage = new ReplicaManager(expoSql, expoReplicaFiles, undefined, {
  onPublicationCleanupError: (error) => console.warn("Replica publication cleanup deferred", error instanceof Error ? error.name : "unexpected-error"),
});
