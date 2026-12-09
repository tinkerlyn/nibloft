import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";

function run(command, args) {
  return execFileSync(command, args, { encoding: "utf8" }).trim();
}

const simctl = (...args) => run("xcrun", ["simctl", ...args]);
const fixture = JSON.parse(readFileSync(new URL("../src/about/fixture.json", import.meta.url), "utf8"));
const buildDir = resolve(".ios-build");
const app = join(buildDir, "Release/Build/Products/Release-iphonesimulator/Nibloft.app");
const resultFile = join(buildDir, "about-result.json");
const { devices } = JSON.parse(simctl("list", "devices", "available", "-j"));
const candidates = Object.entries(devices)
  .filter(([runtime]) => /\.iOS-26(?:-|$)/.test(runtime))
  .sort(([a], [b]) => b.localeCompare(a, undefined, { numeric: true }))
  .flatMap(([runtime, entries]) => entries.map((device) => ({ runtime, ...device })));
const requested = process.env.NIBLOFT_SIMULATOR_UDID;
const device = candidates.find(({ udid, name }) => (requested ? udid === requested : name === "iPad Air 11-inch (M4)"));
assert(device?.name.startsWith("iPad"), "Provide an available iPadOS 26 iPad via NIBLOFT_SIMULATOR_UDID.");

rmSync(resultFile, { force: true });
execFileSync(process.execPath, ["scripts/ios.mjs", "Release"], {
  stdio: "inherit",
  env: {
    ...process.env,
    NIBLOFT_APP_SOURCE_ARCHIVE_URL: fixture.build.sourceArchiveUrl,
    NIBLOFT_APP_SOURCE_SHA: fixture.build.commit,
  },
});

if (device.state === "Shutdown") simctl("boot", device.udid);
console.log(simctl("bootstatus", device.udid));
const bundleId = run("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleIdentifier", join(app, "Info.plist")]);
simctl("install", device.udid, app);
const container = simctl("get_app_container", device.udid, bundleId, "data");
const appResult = join(container, "tmp", "nibloft-about.json");
rmSync(appResult, { force: true });
simctl("launch", "--terminate-running-process", device.udid, bundleId, "--nibloft-about-check");
for (let attempt = 0; attempt < 120 && !existsSync(appResult); attempt++) await setTimeout(500);
assert(existsSync(appResult), `Timed out waiting for ${appResult}`);

const result = JSON.parse(readFileSync(appResult, "utf8"));
assert(!result.error, result.error);
assert.equal(result.developmentBundle, false);
assert.equal(result.app, fixture.build.sourceArchiveUrl);
assert.equal(result.appCommit, fixture.build.commit);
assert.equal(result.bundledSource, fixture.build.sourceArchiveUrl);
assert.deepEqual(result.server, { address: fixture.instance.issuer, url: fixture.instance.sourceCodeUrl });
assert.notEqual(result.app, result.server.url);

const licence = Buffer.from(result.licence);
const repositoryLicence = readFileSync(new URL("../../../LICENSE", import.meta.url));
assert(licence.equals(repositoryLicence), "The offline licence must match the complete repository licence");
assert.equal(result.projectNotice, readFileSync(new URL("../../../NOTICE.md", import.meta.url), "utf8"));
assert.equal(result.plainNoticesPresent, true);
const notices = JSON.parse(readFileSync(join(app, "NibloftLegal", "notices.json"), "utf8"));
assert.equal(result.components, notices.components.length);
assert(result.components > 0);

const report = {
  configuration: "Release",
  simulator: { name: device.name, runtime: device.runtime, udid: device.udid },
  developmentBundle: result.developmentBundle,
  appSource: result.app,
  appCommit: result.appCommit,
  serverSource: result.server,
  offline: {
    components: result.components,
    licenceSha256: createHash("sha256").update(licence).digest("hex"),
    projectNoticeMatches: true,
    bundledTextNotices: true,
  },
};
writeFileSync(resultFile, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
console.log(`Simulator About check passed. Report: ${resultFile}`);
