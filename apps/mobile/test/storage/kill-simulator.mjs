import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const mobile = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const app = join(mobile, ".ios-build/RuntimeTests/Build/Products/Release-iphonesimulator/Nibloft.app");
assert(existsSync(app), "Run the iOS runtime suite first.");
const udid = process.env.NIBLOFT_SIMULATOR_UDID;
assert(udid, "Set NIBLOFT_SIMULATOR_UDID to an assigned, booted simulator.");
const simctl = (...args) => execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8" }).trim();
const bundleId = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleIdentifier", join(app, "Info.plist")], { encoding: "utf8" }).trim();

simctl("install", udid, app);
const container = simctl("get_app_container", udid, bundleId, "data");
const resultPath = join(container, "tmp", "nibloft-smoke.json");

function launch(flag) {
  rmSync(resultPath, { force: true });
  const result = simctl("launch", "--terminate-running-process", udid, bundleId, "--nibloft-smoke", flag);
  const pid = Number(result.match(/:\s+(\d+)$/)?.[1]);
  assert(Number.isSafeInteger(pid) && pid > 0, result);
  return pid;
}

async function waitForResult() {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (existsSync(resultPath)) return JSON.parse(readFileSync(resultPath, "utf8"));
    await setTimeout(250);
  }
  throw new Error("The storage kill fixture did not report a result.");
}

const pid = launch("--nibloft-storage-crash");
const interrupted = await waitForResult();
assert.equal(interrupted.state, "in-transaction", interrupted.error);
assert(interrupted.walBytes >= 1024 * 1024);
process.kill(pid, "SIGKILL");

launch("--nibloft-storage-recover");
const recovered = await waitForResult();
assert.deepEqual(recovered, { state: "recovered", olderAppRefused: true, updates: [{ operation_id: "before" }], cursors: [{ cursor: "1" }] });
const report = { udid, interrupted, recovered };
writeFileSync(join(mobile, ".ios-build/storage-kill-result.json"), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
