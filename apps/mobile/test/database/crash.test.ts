import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { spawnSync } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { ReplicaManager } from "../../src/storage/manager";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

const runner = fileURLToPath(new URL("crash-runner.ts", import.meta.url));
const tsx = fileURLToPath(new URL("../../../server/node_modules/tsx/dist/cli.mjs", import.meta.url));

it.each([
  ["snapshot", 1],
  ["snapshot", 2],
  ["delta", 1],
  ["delta", 2],
  ["delta", 3],
] as const)(
  "recovers the committed %s after SIGKILL at mutation %s",
  async (mode, step) => {
    const root = await mkdtemp(join(tmpdir(), "nibloft-database-crash-"));
    try {
      const result = spawnSync(process.execPath, [tsx, runner, root, mode, String(step)], { timeout: 15_000, encoding: "utf8" });
      expect(result.stderr).toBeDefined();
      // The tsx CLI forks a Node child and forwards signal exit as 128 + SIGKILL.
      expect(result.signal === "SIGKILL" || result.status === 137, result.stderr).toBe(true);
      const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open(testIdentity);
      try {
        expect(await replica.read("SELECT subject FROM database_frames WHERE kind = 'row' ORDER BY subject")).toEqual(
          mode === "snapshot" ? [] : ["row-0", "row-1", "row-2"].map((subject) => ({ subject })),
        );
        const [selection] = await replica.read("SELECT position FROM database_selections");
        if (mode === "snapshot") expect(selection?.position).toBeNull();
        else expect(selection?.position).toMatch(/^projection:/);
      } finally {
        await replica.close();
      }
    } finally {
      await removeTestTempDir(root);
    }
  },
  20_000,
);
