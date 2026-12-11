import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { content, fixture, hash } from "./fixtures";

const worker = fileURLToPath(new URL("./crash-worker.ts", import.meta.url));
const loader = fileURLToPath(new URL("../../../../packages/shared/node_modules/tsx/dist/loader.mjs", import.meta.url));
it.each([
  ["before-write", [0, 1024 ** 2, 2 * 1024 ** 2]],
  ["mid-file", [237, 237 + 1024 ** 2]],
  ["before-commit", []],
  ["after-commit", []],
] as const)(
  "SIGKILL %s resumes without duplicating or exposing staged bytes",
  async (point, offsets) => {
    const root = await mkdtemp(join(tmpdir(), "nibloft-r04-kill-"));
    try {
      const child = spawn(process.execPath, ["--import", loader, worker, root, point], { stdio: ["ignore", "ignore", "pipe"] });
      const exited = once(child, "exit");
      onTestFinished(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exited;
      });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      const [status, signal] = await exited;
      expect([status, signal], stderr).toEqual([null, "SIGKILL"]);
      const f = await fixture(root);
      try {
        expect(await f.replica.originalPath(hash(content))).toEqual(point === "after-commit" ? expect.any(String) : null);
        f.queue.wake();
        await f.queue.settled();
        expect(f.queue.getSnapshot().pages.get("file")?.readiness).toEqual({ status: "ready" });
        expect(f.calls.chunks).toEqual(offsets);
        const final = (await f.queue.readAsset("file", "file"))!;
        expect(await f.files.digest(final)).toEqual({ hash: hash(content), size: content.length });
        const [partition] = await readdir(join(root, "accounts"));
        expect(await readdir(join(root, "accounts", partition!, "staging"))).toEqual([]);
        expect(await f.replica.read("SELECT hash FROM replica_blobs")).toHaveLength(1);
      } finally {
        await f.close();
      }
    } finally {
      await removeTestTempDir(root);
    }
  },
  45_000,
);
