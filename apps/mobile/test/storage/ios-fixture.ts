import { expoReplicaFiles, expoSql } from "../../src/storage/expo";
import { child } from "../../src/storage/layout";
import { storageCorpus } from "./storage.corpus";

export const iosStorageCorpus = storageCorpus(async () => {
  const files = expoReplicaFiles;
  const parent = await files.root();
  await files.mkdir(parent, false);
  const root = child(parent, `test-${files.randomId()}`);
  return {
    sql: expoSql,
    files: { ...files, root: async () => root },
    cleanup: () => files.remove(root),
  };
});
