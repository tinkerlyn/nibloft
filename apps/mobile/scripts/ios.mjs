import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { checkBundleGraph } from "./check-bundle-graph.mjs";
import { checkReleaseProjectAuth } from "./release-auth.cjs";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", stdio: options.capture ? "pipe" : "inherit", env: options.env });
  if (result.error) throw result.error;
  if (options.allowTestFailures && result.status === 1) return;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status ?? result.signal}${result.stderr ? `\n${result.stderr.trim()}` : ""}`);
  }
  return result.stdout?.trim();
}

function simctl(args, capture = false) {
  return run("xcrun", ["simctl", ...args], { capture });
}

const mode = process.argv[2];
assert(["Debug", "Release", "smoke", "runtime-tests", "document-input"].includes(mode), "Pass Debug, Release, smoke, runtime-tests or document-input.");
const runtimeTests = mode === "runtime-tests";
const documentInput = mode === "document-input";
const launch = mode === "smoke" || runtimeTests || documentInput;
const configuration = mode === "Debug" || documentInput ? "Debug" : "Release";
if (configuration === "Release") checkReleaseProjectAuth(process.cwd());
const buildDir = resolve(".ios-build");
const derivedData = join(buildDir, runtimeTests ? "RuntimeTests" : configuration);
const graphFile = join(derivedData, "metro-graph.json");
const reportMode = documentInput ? "document-input" : runtimeTests ? "runtime" : "smoke";
const resultFile = join(buildDir, `${reportMode}-result.json`);
const nodeResultFile = join(derivedData, "node-results.json");

assert(existsSync("ios/Nibloft.xcworkspace"), "Run pnpm ios:prebuild first.");
mkdirSync(derivedData, { recursive: true });
rmSync(graphFile, { force: true });
if (launch) rmSync(resultFile, { force: true });
if (runtimeTests) {
  rmSync(nodeResultFile, { force: true });
  run("pnpm", ["exec", "vitest", "run", "test/runtime/runtime.test.ts"], {
    env: { ...process.env, NIBLOFT_NODE_RUNTIME_RESULT: nodeResultFile },
    allowTestFailures: true,
  });
  assert(existsSync(nodeResultFile), "Vitest did not write the Node runtime results.");
}

run(
  "xcodebuild",
  [
    "-workspace",
    "ios/Nibloft.xcworkspace",
    "-scheme",
    "Nibloft",
    "-configuration",
    configuration,
    "-destination",
    "generic/platform=iOS Simulator",
    "-derivedDataPath",
    derivedData,
    "-quiet",
    "CODE_SIGNING_ALLOWED=NO",
    "ONLY_ACTIVE_ARCH=YES",
    `ARCHS=${process.arch === "x64" ? "x86_64" : process.arch}`,
    ...(runtimeTests ? [`ENTRY_FILE=${resolve("test/runtime/ios-entry.tsx")}`] : []),
    "build",
  ],
  { env: { ...process.env, FORCE_BUNDLING: "1", NIBLOFT_METRO_GRAPH: graphFile } },
);

const app = join(derivedData, "Build", "Products", `${configuration}-iphonesimulator`, "Nibloft.app");
const bytecode = openSync(join(app, "main.jsbundle"), "r");
try {
  const magic = Buffer.alloc(8);
  assert.equal(readSync(bytecode, magic), magic.length);
  assert.equal(magic.toString("hex"), "c61fbc03c103191f", "Expected embedded Hermes bytecode.");
} finally {
  closeSync(bytecode);
}

const bundleGraph = checkBundleGraph(graphFile, { runtimeTests });
console.log(JSON.stringify({ configuration, app, bundleGraph }, null, 2));

if (launch) {
  const { devices } = JSON.parse(simctl(["list", "devices", "available", "-j"], true));
  const candidates = Object.entries(devices)
    .filter(([runtime]) => /\.iOS-26(?:-|$)/.test(runtime))
    .sort(([a], [b]) => b.localeCompare(a, undefined, { numeric: true }))
    .flatMap(([runtime, entries]) => entries.map((device) => ({ runtime, ...device })));
  const requested = process.env.NIBLOFT_SIMULATOR_UDID;
  const agentDevice = process.env.NIBLOFT_IOS_AGENT_DEVICE;
  const device = candidates.find(({ udid, name }) => (requested ? udid === requested : name === "iPad Air 11-inch (M4)"));
  assert(device?.name.startsWith("iPad"), "Provide an available iPadOS 26 iPad via NIBLOFT_SIMULATOR_UDID.");
  assert(!agentDevice || requested, "Set NIBLOFT_SIMULATOR_UDID to the iPad bound to NIBLOFT_IOS_AGENT_DEVICE.");

  if (device.state === "Shutdown" && !agentDevice) simctl(["boot", device.udid]);
  simctl(["bootstatus", device.udid]);

  const bundleId = run("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleIdentifier", join(app, "Info.plist")], { capture: true });
  simctl(["install", device.udid, app]);
  const container = simctl(["get_app_container", device.udid, bundleId, "data"], true);
  const appResult = join(container, "tmp", documentInput ? "nibloft-document-input.json" : "nibloft-smoke.json");
  const launchArgument = documentInput ? "--nibloft-document-input-check" : "--nibloft-smoke";
  rmSync(appResult, { force: true });
  if (agentDevice) run(agentDevice, ["open", bundleId, "--relaunch", `--launch-args=${launchArgument}`]);
  else simctl(["launch", "--terminate-running-process", device.udid, bundleId, launchArgument]);
  for (let attempt = 0; attempt < 120 && !existsSync(appResult); attempt++) {
    await setTimeout(500);
  }
  assert(existsSync(appResult), `Timed out waiting for ${appResult}`);

  const result = JSON.parse(readFileSync(appResult, "utf8"));
  const { results, ...nativeReport } = result;
  const report = {
    configuration,
    simulator: { name: device.name, runtime: device.runtime, udid: device.udid },
    versions: {
      xcode: run("xcodebuild", ["-version"], { capture: true }).replace("\n", " "),
      sdk: run("xcrun", ["--sdk", "iphonesimulator", "--show-sdk-version"], { capture: true }),
      expo: JSON.parse(readFileSync("node_modules/expo/package.json", "utf8")).version,
      reactNative: bundleGraph["react-native"].version,
      hermes: readFileSync("ios/Podfile.lock", "utf8").match(/^ {2}- hermes-engine \(([^)]+)\)/m)?.[1],
    },
    bundleGraph,
    ...nativeReport,
  };

  if (runtimeTests && !result.error) {
    const node = JSON.parse(readFileSync(nodeResultFile, "utf8"));
    const hermes = new Map(results.map((entry) => [entry.name, entry]));
    report.node = { version: node.version, icu: node.icu };
    report.cases = node.results.map(({ name, compare, value, error }) => {
      const actual = hermes.get(name);
      hermes.delete(name);
      return {
        name,
        status:
          !actual || error || actual.error || compare !== actual.compare || (compare && !isDeepStrictEqual(value, actual.value))
            ? "fail"
            : compare
              ? "pass"
              : "fact",
        node: { value, error },
        hermes: { value: actual?.value, error: actual ? actual.error : "Case missing" },
      };
    });
    for (const [name, entry] of hermes) {
      report.cases.push({ name, status: "fail", node: { error: "Case missing" }, hermes: entry });
    }
    report.summary = Object.fromEntries(["pass", "fail", "fact"].map((status) => [status, report.cases.filter((entry) => entry.status === status).length]));
  }
  writeFileSync(resultFile, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));

  assert(!result.error, result.error);
  assert(report.versions.hermes, "Expected the Hermes pod version.");
  if (documentInput) {
    assert(result.cases.length >= 10, "Expected the TextKit checks to complete.");
    assert(result.latency.paced.count > 0 && result.latency.burst.count > 0, "Expected paced and burst display timing samples.");
    console.log(`Document input simulator checks passed. Report: ${resultFile}`);
    process.exit(0);
  }
  assert.equal(result.checks.hermes, true);
  assert.equal(result.checks.developmentBundle, false);
  if (runtimeTests) {
    assert.equal(result.checks.hermesRuntime?.Build, "Release");
    assert.equal(result.checks.nativeLib0Entropy, true, "Expected lib0 to use Expo Crypto.");
    assert(report.cases.length > 0, "Expected portable runtime cases.");
    assert.equal(report.summary.fail, 0, `Portable runtime differences found. Report: ${resultFile}`);
    console.log(`Simulator runtime tests passed. Report: ${resultFile}`);
  } else {
    assert.equal(result.checks.ping, "pong");
    assert.equal(result.checks.fts5Hits, 1);
    const protection = result.checks.fileProtection;
    assert.equal(protection.requestedClass, "NSFileProtectionCompleteUntilFirstUserAuthentication");
    assert.equal(protection.contentsMatch, true);
    assert.equal(protection.reportedClass, protection.requestedClass, "Expected Foundation to report the requested file protection class.");
    assert.equal(result.checks.shared, "document");
    assert.equal(result.checks.surface, "stroke");
    assert.equal(result.checks.yjs, "Nibloft");
    assert(result.windows.narrow.width > 0 && result.windows.narrow.width < 760);
    assert(result.windows.expanded.width >= 760);
    console.log(`Simulator smoke passed. Report: ${resultFile}`);
  }
}
