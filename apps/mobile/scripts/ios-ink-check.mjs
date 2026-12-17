import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";

function run(command, args) {
  return execFileSync(command, args, { encoding: "utf8" }).trim();
}

const simctl = (...args) => run("xcrun", ["simctl", ...args]);
const buildDir = resolve(".ios-build");
const app = join(buildDir, "Release/Build/Products/Release-iphonesimulator/Nibloft.app");
const report = join(buildDir, "ink-result.json");
const { devices } = JSON.parse(simctl("list", "devices", "available", "-j"));
const candidates = Object.entries(devices)
  .filter(([runtime]) => /\.iOS-26(?:-|$)/.test(runtime))
  .sort(([a], [b]) => b.localeCompare(a, undefined, { numeric: true }))
  .flatMap(([runtime, entries]) => entries.map((device) => ({ runtime, ...device })));
const requested = process.env.NIBLOFT_SIMULATOR_UDID;
const device = candidates.find(({ udid, name }) => (requested ? udid === requested : name === "iPad Air 11-inch (M4)"));
assert(device?.name.startsWith("iPad"), "Provide an available iPadOS 26 iPad via NIBLOFT_SIMULATOR_UDID.");

if (process.env.NIBLOFT_INK_REUSE_RELEASE !== "1") {
  execFileSync(process.execPath, ["scripts/ios.mjs", "Release"], { stdio: "inherit" });
}
assert(existsSync(app), "Run ios:embedded:release or ios:smoke before reusing a build.");
if (device.state === "Shutdown") simctl("boot", device.udid);
simctl("bootstatus", device.udid);
const bundleId = run("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleIdentifier", join(app, "Info.plist")]);
simctl("install", device.udid, app);
const container = simctl("get_app_container", device.udid, bundleId, "data");
const result = join(container, "tmp", "nibloft-ink-check.json");
mkdirSync(buildDir, { recursive: true });
rmSync(result, { force: true });
rmSync(report, { force: true });
simctl("launch", "--terminate-running-process", device.udid, bundleId, "--nibloft-ink-check");
for (let attempt = 0; attempt < 400 && !existsSync(result); attempt++) await setTimeout(500);
assert(existsSync(result), `Timed out waiting for ${result}`);
const output = JSON.parse(readFileSync(result, "utf8"));
const details = { simulator: { name: device.name, runtime: device.runtime, udid: device.udid }, ...output };
writeFileSync(report, JSON.stringify(details, null, 2) + "\n");
console.log(JSON.stringify(details, null, 2));
assert(!output.error, output.error);
assert.equal(output.native.codecs.golden, 7);
assert.deepEqual(output.native.pdf.rotations, [0, 90, 180, 270]);
assert.equal(output.native.erasure.partialFragments, 2);
assert.equal(output.native.band.runs, 2, "A File highlighter's band is clipped at the page edge as its saved stroke");
assert(output.native.band.maxCentreLineDistance <= 0.5, `Band and saved stroke apart by ${output.native.band.maxCentreLineDistance} pt`);
// Live PencilKit ink and the committed outline (the web's shape) must paint the same thickness.
const fidelity = output.native.fidelity;
assert(fidelity.liveVersusCommitted.length >= 100, "Expected the live-versus-committed grid");
assert(fidelity.worstRatioError <= 0.12, `Committed ink differs from live ink by up to ${Math.round(fidelity.worstRatioError * 100)} %`);
for (const kind of ["pdf", "sheet", "board"]) {
  const sample = output.timings[kind];
  assert.equal(sample.count, 24);
  assert(sample.js.p50 >= 0 && sample.js.p95 >= sample.js.p50);
  assert(sample.persistence.p50 >= sample.js.p50 && sample.persistence.p95 >= sample.js.p95);
  assert(sample.persistence.p95 < 50, `${kind} p95 gesture-to-persistence was ${sample.persistence.p95} ms`);
}
console.log(`Simulator ink checks passed. Report ${report}`);
