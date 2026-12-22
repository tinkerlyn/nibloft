import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { MARKER, sweepLeftovers } from "./global-setup.mts";

/** The process ID of a process that has exited. */
async function endedPid() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => child.on("exit", resolve));
  return child.pid;
}

it("removes only the folders of this harness's runs that ended, never another suite's or a running one's", async () => {
  const parent = makeTestTempDir("nibloft-sweep-");
  try {
    const folder = (name, owner) => {
      const dir = join(parent, name);
      mkdirSync(dir);
      if (owner) writeFileSync(join(dir, MARKER), JSON.stringify(owner));
      return dir;
    };
    const ended = await endedPid();
    const gone = [
      folder("nibloft-test-run-ended", { harness: "nibloft-mixed", pid: ended }),
      folder("nibloft-mixed-web-ended", { harness: "nibloft-mixed", pid: ended }),
    ];
    const kept = [
      // A run still going (this process), another suite's run root (no marker), another prefix, another harness.
      folder("nibloft-test-run-running", { harness: "nibloft-mixed", pid: process.pid }),
      folder("nibloft-test-run-unmarked"),
      folder("nibloft-other-ended", { harness: "nibloft-mixed", pid: ended }),
      folder("nibloft-test-run-other", { harness: "another", pid: ended }),
    ];
    expect(sweepLeftovers(parent).sort()).toEqual(gone.sort());
    for (const dir of gone) expect(existsSync(dir), dir).toBe(false);
    for (const dir of kept) expect(existsSync(dir), dir).toBe(true);
  } finally {
    await removeTestTempDir(parent);
  }
});
