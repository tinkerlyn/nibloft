import assert from "node:assert/strict";
import { checkAccountScreen } from "../test/connection/account-screen.mjs";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", ...options })?.trim();
}

const simctl = (...args) => run("xcrun", ["simctl", ...args]);
const security = process.argv.includes("--security");
const requested = process.env.NIBLOFT_SIMULATOR_UDID;
const agentDevice = process.env.NIBLOFT_IOS_AGENT_DEVICE;
const { devices } = JSON.parse(simctl("list", "devices", "available", "-j"));
const device = Object.entries(devices)
  .filter(([name]) => /\.iOS-26(?:-|$)/.test(name))
  .sort(([a], [b]) => b.localeCompare(a, undefined, { numeric: true }))
  .flatMap(([runtime, entries]) => entries.map((entry) => ({ ...entry, runtime })))
  .find(({ udid, name }) => (requested ? udid === requested : name === "iPad Air 11-inch (M4)"));
assert(device?.name.startsWith("iPad"), "Provide an iPadOS 26 iPad via NIBLOFT_SIMULATOR_UDID.");
assert(!agentDevice || requested, "Set NIBLOFT_SIMULATOR_UDID to the iPad bound to NIBLOFT_IOS_AGENT_DEVICE.");
assert(!security || agentDevice, "The security screen check needs NIBLOFT_IOS_AGENT_DEVICE.");

const buildDir = resolve(".ios-build");
const derivedData = join(buildDir, security ? "SecurityCheck" : "ConnectionCheck");
const app = join(derivedData, "Build/Products/Release-iphonesimulator/Nibloft.app");
const bundleId = security ? "dev.nibloft.ipad.security-check" : "dev.nibloft.ipad.connection-check";
const report = join(buildDir, security ? "security-result.json" : "connection-result.json");
const fixtureScheme = "nibloft-connection-check://";
rmSync(report, { force: true });

if (!process.argv.includes("--reuse-build")) {
  run(
    "xcodebuild",
    [
      "-workspace",
      "ios/Nibloft.xcworkspace",
      "-scheme",
      "Nibloft",
      "-configuration",
      "Release",
      "-destination",
      "generic/platform=iOS Simulator",
      "-derivedDataPath",
      derivedData,
      "-quiet",
      "CODE_SIGN_IDENTITY=-",
      "CODE_SIGNING_ALLOWED=YES",
      "ONLY_ACTIVE_ARCH=YES",
      `ARCHS=${process.arch}`,
      `PRODUCT_BUNDLE_IDENTIFIER=${bundleId}`,
      `ENTRY_FILE=${resolve("test/connection/ios-entry.tsx")}`,
      "build",
    ],
    {
      env: {
        ...process.env,
        FORCE_BUNDLING: "1",
        ...(security && { EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME: "true", NIBLOFT_IOS_FREE_TEAM_BUILD: "true" }),
      },
      stdio: "inherit",
    },
  );
}
assert.equal(readFileSync(join(app, "main.jsbundle")).subarray(0, 8).toString("hex"), "c61fbc03c103191f", "Expected embedded Hermes bytecode.");
assert.equal(run("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleIdentifier", join(app, "Info.plist")]), bundleId);

// Keychain on Simulator reads the simulated entitlements that Xcode links into the executable.
const simulatedEntitlements = join(derivedData, "Build/Intermediates.noindex/Nibloft.build/Release-iphonesimulator/Nibloft.build/Nibloft.app-Simulated.xcent");
const applicationId = run("/usr/libexec/PlistBuddy", ["-c", "Print :application-identifier", simulatedEntitlements]);
assert(applicationId.endsWith(bundleId), "Expected Xcode's simulated Keychain entitlement.");

// Keep the signed fixture's custom-scheme registration separate from the installed app.
run("/usr/bin/plutil", [
  "-replace",
  "CFBundleURLTypes",
  "-json",
  JSON.stringify([{ CFBundleURLSchemes: security ? [fixtureScheme.slice(0, -3), "nibloft"] : [fixtureScheme.slice(0, -3)] }]),
  join(app, "Info.plist"),
]);
run("/usr/bin/codesign", ["--force", "--sign", "-", "--preserve-metadata=entitlements", app]);
assert.deepEqual(JSON.parse(run("/usr/bin/plutil", ["-extract", "CFBundleURLTypes.0.CFBundleURLSchemes", "json", "-o", "-", join(app, "Info.plist")])), [
  fixtureScheme.slice(0, -3),
  ...(security ? ["nibloft"] : []),
]);

if (device.state === "Shutdown" && !agentDevice) simctl("boot", device.udid);
simctl("bootstatus", device.udid);
if (agentDevice) run(agentDevice, ["install", bundleId, app], { stdio: "inherit" });
else simctl("install", device.udid, app);
const container = simctl("get_app_container", device.udid, bundleId, "data");
const resultFile = join(container, "tmp", "nibloft-smoke.json");
const connectionData = join(container, "Library/Application Support/NibloftConnection");
rmSync(connectionData, { recursive: true, force: true });

const fixture = spawn(
  process.execPath,
  ["--import", resolve("../server/node_modules/tsx/dist/loader.mjs"), "test/connection/real-server.mjs", ...(security ? ["--security"] : [])],
  {
    stdio: ["ignore", "pipe", "inherit"],
  },
);
const reader = createInterface({ input: fixture.stdout });
const stop = () => fixture.kill();
process.once("exit", stop);

async function runPhase(input) {
  rmSync(resultFile, { force: true });
  const argument = `--nibloft-connection-check=${JSON.stringify(input)}`;
  if (agentDevice) run(agentDevice, ["open", bundleId, "--relaunch", `--launch-args=${argument}`, "--launch-args=--nibloft-smoke"], { stdio: "inherit" });
  else simctl("launch", "--terminate-running-process", device.udid, bundleId, argument, "--nibloft-smoke");
  for (let attempt = 0; attempt < 120 && !existsSync(resultFile); attempt++) await setTimeout(500);
  assert(existsSync(resultFile), `Timed out waiting for the ${input.phase} result.`);
  const result = JSON.parse(readFileSync(resultFile, "utf8"));
  assert(!result.error, result.error);
  return result;
}

try {
  const [line] = await Promise.race([
    once(reader, "line", { signal: AbortSignal.timeout(45_000) }),
    once(fixture, "exit").then(([status]) => {
      throw new Error(`HTTPS fixture exited with ${status}`);
    }),
  ]);
  const { issuers, caPath, refusedOrigin } = JSON.parse(line);
  simctl("keychain", device.udid, "add-root-cert", caPath);
  if (security) {
    const issuer = issuers[0];
    const seeded = await runPhase({ phase: "security-store", issuer });
    assert.equal(seeded.signedIn, true);
    const { checkSecurityScreen } = await import("../test/connection/security-screen.mjs");
    const results = await checkSecurityScreen({
      device: (...args) => run(agentDevice, args),
      issuer,
      caPath,
      buildDir,
      runPhase,
    });
    writeFileSync(report, JSON.stringify(results, null, 2) + "\n");
    console.log(JSON.stringify(results, null, 2));
  } else {
    const store = await runPhase({ phase: "store", issuers, refusedOrigin });
    assert.equal(store.authenticatedOrigins, 2);
    assert.equal(store.keychainItems, 2);
    assert.equal(store.blockedForeignRedirect, true);
    assert.equal(store.cookiesDisabled, true);
    assert.equal(store.upgradeRequired, true);
    assert.equal(store.refreshRotated, true);
    assert.equal(store.limitedFixedAndChunkedResponses, true);
    assert.equal(store.smallAccountAssets, true);
    assert.equal(store.preferenceReplayAcrossTwoInstances, true);
    assert.equal(store.droppedResponseAmbiguous, true);
    assert.equal(store.preconnectFailuresUnsent, true);
    assert.equal(store.sharedNativeRefresh, true);
    assert.equal(store.partitionIdsHashed, true);
    assert.equal(store.wrongAccountSessionRevoked, true);
    const accountScreen = agentDevice
      ? await checkAccountScreen({
          device: (...args) => run(agentDevice, args),
          bundleId,
          issuers,
          caPath,
          buildDir,
          fixtureScheme,
        })
      : undefined;
    const damagedCatalog = "simulated damaged catalog\n";
    writeFileSync(join(connectionData, "catalog.json"), damagedCatalog);
    const { untouchedAccountKey, ...relaunch } = await runPhase({ phase: "relaunch" });
    assert.equal(relaunch.recoveredCatalog, true);
    assert.equal(readFileSync(join(connectionData, "catalog.damaged.json"), "utf8"), damagedCatalog);
    assert.equal(relaunch.credentialsAfterRelaunch, 2);
    assert.equal(relaunch.deletedOnSignOut, true);

    // Simulate the missing sandbox of a reinstall while leaving the Keychain untouched.
    rmSync(connectionData, { recursive: true });
    const stale = await runPhase({ phase: "stale", key: untouchedAccountKey });
    assert.equal(stale.staleCredentialDiscarded, true);
    const results = { simulator: { name: device.name, runtime: device.runtime, udid: device.udid }, store, accountScreen, relaunch, stale };
    writeFileSync(report, JSON.stringify(results, null, 2) + "\n");
    console.log(JSON.stringify(results, null, 2));
  }
} finally {
  reader.close();
  if (fixture.exitCode === null && fixture.signalCode === null) {
    const closed = once(fixture, "exit");
    stop();
    await closed;
  }
  process.removeListener("exit", stop);
}
