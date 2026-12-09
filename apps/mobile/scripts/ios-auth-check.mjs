import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";

function run(command, args) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

const simctl = (...args) => run("xcrun", ["simctl", ...args]);
const app = resolve(".ios-build/Release/Build/Products/Release-iphonesimulator/Nibloft.app");
assert(existsSync(app), "Run ios:embedded:release or ios:smoke first.");
const requested = process.env.NIBLOFT_SIMULATOR_UDID;
const { devices } = JSON.parse(simctl("list", "devices", "available", "-j"));
const device = Object.entries(devices)
  .filter(([runtime]) => /\.iOS-26(?:-|$)/.test(runtime))
  .flatMap(([, entries]) => entries)
  .find(({ udid, name }) => (requested ? udid === requested : name === "iPad Air 11-inch (M4)"));
assert(device?.name.startsWith("iPad"), "Provide an available iPadOS 26 iPad via NIBLOFT_SIMULATOR_UDID.");

if (device.state === "Shutdown") simctl("boot", device.udid);
simctl("bootstatus", device.udid);
const bundleId = run("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleIdentifier", join(app, "Info.plist")]);
simctl("install", device.udid, app);
const container = simctl("get_app_container", device.udid, bundleId, "data");
const resultPath = join(container, "tmp", "nibloft-auth-check.json");
rmSync(resultPath, { force: true });
const deviceCommand = process.env.NIBLOFT_AGENT_DEVICE;
if (deviceCommand) {
  run(deviceCommand, ["open", bundleId, "--relaunch", "--launch-args=--nibloft-auth-check"]);
} else {
  simctl("launch", "--terminate-running-process", device.udid, bundleId, "--nibloft-auth-check");
}

for (let attempt = 0; attempt < 120 && !existsSync(resultPath); attempt++) await setTimeout(500);
assert(existsSync(resultPath), "Timed out waiting for the browser auth result.");
const result = JSON.parse(readFileSync(resultPath, "utf8"));
console.log(JSON.stringify({ simulator: device.name, ...result }, null, 2));
assert(!result.error, result.message ?? result.error);
assert.equal(result.embeddedRelease, true);
assert.equal(result.hermes, true);
assert.equal(result.secondFlow, "browser_busy");
assert.equal(result.second, "browser_busy");
assert.equal(result.cancelled, "cancelled");
assert.equal(result.disconnected, "cancelled");
assert.equal(result.reloaded, true);
assert.equal(Object.keys(result.matching).length, 33);
for (const [name, passed] of Object.entries(result.matching)) assert.equal(passed, true, name);
console.log("Simulator browser auth checks passed.");
