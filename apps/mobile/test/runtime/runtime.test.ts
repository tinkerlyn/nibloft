import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { searchParityCorpus } from "../search/parity.corpus";
import { storageCorpus } from "../storage/storage.corpus";
import { corpora } from "./corpora";
import { runCase, type RuntimeResult } from "./suite";

const results: RuntimeResult[] = [];
const nodeFixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "nibloft-storage-"));
  return { files: nodeFiles(root), sql: nodeSql, cleanup: () => removeTestTempDir(root) };
};
const storage = [...storageCorpus(nodeFixture), ...searchParityCorpus(nodeFixture)];
for (const runtimeCase of [...corpora, ...storage]) {
  // Long limits: these cases are known to stop at shorter ones when several test suites run on the machine at once.
  // The upgrade case opens a separate replica for each released migration prefix.
  const timeout = runtimeCase.name === "storage / all earlier migration versions upgrade in release order" ? 300_000 : 120_000;
  test(
    runtimeCase.name,
    async () => {
      const result = await runCase(runtimeCase);
      results.push(result);
      expect(result.error).toBeUndefined();
    },
    timeout,
  );
}

afterAll(() => {
  const output = process.env.NIBLOFT_NODE_RUNTIME_RESULT;
  if (output) writeFileSync(output, JSON.stringify({ version: process.version, icu: process.versions.icu, results }));
});
