import { expoReplicaFiles, expoSql } from "../../src/storage/expo";
import { child } from "../../src/storage/layout";
import { searchParityCorpus } from "../search/parity.corpus";
import { storageCorpus } from "./storage.corpus";

async function expoFixture() {
  const files = expoReplicaFiles;
  const parent = await files.root();
  await files.mkdir(parent, false);
  const root = child(parent, `test-${files.randomId()}`);
  return {
    sql: expoSql,
    files: { ...files, root: async () => root },
    cleanup: () => files.remove(root),
  };
}

export const iosStorageCorpus = [...storageCorpus(expoFixture), ...searchParityCorpus(expoFixture)];
