import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { checkBundleGraph } from "./check-bundle-graph.mjs";

const udid = process.env.NIBLOFT_SIMULATOR_UDID;
const agentDevice = process.env.NIBLOFT_IOS_AGENT_DEVICE;
assert(udid && agentDevice, "Set NIBLOFT_SIMULATOR_UDID and NIBLOFT_IOS_AGENT_DEVICE to the same iPad simulator.");
const bundle = "dev.nibloft.ipad.owner-sample-check";
const output = resolve(".ios-build/OwnerSample");
const report = resolve(".ios-build/owner-sample-result.json");
const app = join(output, "Build/Products/Release-iphonesimulator/Nibloft.app");
const pixels = join(output, "pdf-pixels");
const graph = join(output, "metro-graph.json");

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options })?.trim();
}

function simctl(...args) {
  return run("xcrun", ["simctl", ...args]);
}

function device(...args) {
  return run(agentDevice, args);
}

const { devices } = JSON.parse(simctl("list", "devices", "available", "-j"));
const simulator = Object.entries(devices)
  .filter(([runtime]) => /\.iOS-26(?:-|$)/.test(runtime))
  .flatMap(([, entries]) => entries)
  .find((entry) => entry.udid === udid);
assert(simulator?.name.startsWith("iPad") && simulator.state === "Booted", "Open the assigned iPadOS 26 simulator before starting.");
mkdirSync(output, { recursive: true });
rmSync(report, { force: true });
if (process.env.NIBLOFT_OWNER_SAMPLE_REUSE_RELEASE !== "1") {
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
      output,
      "-quiet",
      "CODE_SIGN_IDENTITY=-",
      "CODE_SIGNING_ALLOWED=YES",
      "ONLY_ACTIVE_ARCH=YES",
      `ARCHS=${process.arch}`,
      `PRODUCT_BUNDLE_IDENTIFIER=${bundle}`,
      "build",
    ],
    {
      env: {
        ...process.env,
        FORCE_BUNDLING: "1",
        NIBLOFT_METRO_GRAPH: graph,
        EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME: "true",
        NIBLOFT_IOS_FREE_TEAM_BUILD: "true",
      },
      stdio: "inherit",
    },
  );
}
assert.equal(readFileSync(join(app, "main.jsbundle")).subarray(0, 8).toString("hex"), "c61fbc03c103191f");
const bundleGraph = checkBundleGraph(graph);
assert.equal(run("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleIdentifier", join(app, "Info.plist")]), bundle);
const entitlements = join(output, "Build/Intermediates.noindex/Nibloft.build/Release-iphonesimulator/Nibloft.build/Nibloft.app-Simulated.xcent");
assert(run("/usr/libexec/PlistBuddy", ["-c", "Print :application-identifier", entitlements]).endsWith(bundle));
run("xcrun", ["swiftc", "test/owner-sample/pdf-pixels.swift", "-o", pixels]);

// Start with an empty sandbox for this dedicated check app. The install marker
// in the app reconciles any remaining Keychain items from a previous run.
if (simctl("listapps", udid).includes(bundle)) simctl("uninstall", udid, bundle);
simctl("install", udid, app);
const container = simctl("get_app_container", udid, bundle, "data");
const database = join(container, "Documents", "SQLite", "owner-sample-v1.sqlite");

const label = (value) => `label=${JSON.stringify(value)}`;
const press = (value) => device("press", label(value));
const wait = (value) => device("wait", "text", value, "12000");
const backToSample = () => press("Owner sample");

function reopen() {
  device("open", bundle, "--relaunch");
  wait("Owner sample");
  press("Owner sample");
}

function capturePDF(name) {
  const path = join(output, name + ".png");
  device("screenshot", path);
  const [width, height, blue] = run(pixels, [path]).split(" ").map(Number);
  assert(width > 0 && height > 0);
  return { width, height, blue };
}

function readSample() {
  if (!existsSync(database)) return undefined;
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return db.prepare("SELECT note, ink FROM owner_sample WHERE id = 1").get();
  } finally {
    db.close();
  }
}

function noteText(row) {
  const blocks = row?.note ? JSON.parse(row.note) : [];
  return blocks.map(({ runs }) => runs.map(({ text }) => text).join("")).join("\n");
}

async function persisted(check) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (check(readSample())) return;
    await setTimeout(200);
  }
  assert.fail("The sample edit never reached SQLite.");
}

function pressWhenVisible(value) {
  wait(value);
  press(value);
}

async function approveInBrowser() {
  // The system can show its sharing prompt before opening the consent sheet.
  // Inspect the current surface because a previously approved host can skip it.
  for (let attempt = 0; attempt < 12; attempt++) {
    await setTimeout(500);
    const view = device("snapshot", "-i", "--force-full");
    if (view.includes("Wants to Use") && view.includes("127.0.0.1")) {
      press("Continue");
      break;
    }
    if (view.includes("Approve iPad sample")) break;
  }
  pressWhenVisible("Approve iPad sample");
}

async function checkAccountList(expected, status) {
  for (const { issuer, name } of expected) {
    wait(issuer);
    wait(name);
  }
  for (let attempt = 0; attempt < 12; attempt++) {
    const view = device("snapshot", "--force-full");
    const valid = expected.every(({ issuer, name }) => {
      const end = view.indexOf(`"Sign out ${name} on ${issuer}"`);
      const start = view.lastIndexOf(`"${name}"`, end);
      if (end < 0 || start < 0) return false;
      const row = view.slice(start, end);
      return row.includes(`"${issuer}"`) && row.includes(`"${status}"`);
    });
    if (valid) return;
    await setTimeout(500);
  }
  assert.fail(`Expected each fixture account to be shown as ${status}.`);
}

async function startBrowserFixture() {
  const fixture = spawn(
    process.execPath,
    ["--import", resolve("../server/node_modules/tsx/dist/loader.mjs"), "test/connection/real-server.mjs", "--browser-consent"],
    {
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const reader = createInterface({ input: fixture.stdout });
  const exited = once(fixture, "exit");
  const close = async () => {
    reader.close();
    fixture.kill();
    await exited;
  };
  try {
    const [line] = await Promise.race([
      once(reader, "line", { signal: AbortSignal.timeout(45_000) }),
      exited.then(([status]) => {
        throw new Error(`The HTTPS fixture exited with status ${status}.`);
      }),
    ]);
    return { ...JSON.parse(line), close };
  } catch (error) {
    await close();
    throw error;
  }
}

const results = { simulator: { name: simulator.name, udid }, configuration: "Release", bundleGraph, steps: {} };
let servers;
try {
  reopen();
  wait("No accounts on this iPad yet.");
  pressWhenVisible("Sample note");
  const marker = "OwnerSampleC06";
  const editor = label("Document body");
  device("press", editor);
  device("type", marker);
  await persisted((row) => noteText(row).includes(marker));
  reopen();
  pressWhenVisible("Sample note");
  assert(device("get", "attrs", editor, "--json").includes(marker), "The restored TextKit text must include the typed marker.");
  results.steps.textKitEditAfterProcessRelaunch = true;
  console.log("TextKit edit restored after process relaunch.");

  backToSample();
  pressWhenVisible("Sample PDF");
  const baseline = capturePDF("pdf-before");
  device(
    "gesture",
    "pan",
    String(Math.round(baseline.width * 0.39)),
    String(Math.round(baseline.height * 0.5)),
    String(Math.round(baseline.width * 0.22)),
    "24",
    "650",
  );
  await persisted((row) => row?.ink && JSON.parse(row.ink).length === 1);
  const drawn = capturePDF("pdf-drawn");
  assert(drawn.blue > baseline.blue + 30, "The PencilKit drag must add visible blue ink over the PDF.");
  reopen();
  pressWhenVisible("Sample PDF");
  const restored = capturePDF("pdf-restored");
  assert(restored.blue > baseline.blue + 30 && Math.abs(restored.blue - drawn.blue) <= 10, "The PDF must reproject the same visible ink after relaunch.");
  results.steps.pdfFingerStrokeAfterProcessRelaunch = { baseline: baseline.blue, drawn: drawn.blue, restored: restored.blue };
  console.log("PencilKit finger stroke restored after process relaunch.");

  servers = await startBrowserFixture();
  simctl("keychain", udid, "add-root-cert", servers.caPath);
  const accounts = servers.issuers.map((issuer, index) => ({ issuer, name: `Admin ${index}` }));
  backToSample();
  for (const { issuer, name } of accounts) {
    pressWhenVisible("Add a server");
    wait("Continue with Nibloft");
    pressWhenVisible("Another server");
    device("fill", `${label("Server address")} editable=true`, issuer);
    pressWhenVisible("Continue");
    wait(`Continue to ${issuer} to sign in.`);
    press("Continue");
    await approveInBrowser();
    wait(`Signed in to ${issuer}`);
    pressWhenVisible("Back");
    wait(name);
    console.log(`System-browser sign-in verified for ${name}.`);
  }
  reopen();
  await checkAccountList(accounts, "Signed in");
  results.steps.localBrowserSignInsAfterProcessRelaunch = accounts.length;

  // Shut down both issuers to prove offline account restoration without
  // changing the host's network or relying on a cosmetic simulator Wi-Fi flag.
  await servers.close();
  servers = undefined;
  reopen();
  await checkAccountList(accounts, "Offline");
  results.steps.offlineAccountsAfterProcessRelaunch = accounts.length;

  pressWhenVisible("Reset sample note and PDF");
  wait("Restore the original note and erase the drawing on the sample PDF?");
  press("Reset");
  await persisted((row) => row && row.note === null && row.ink === null);
  await checkAccountList(accounts, "Offline");
  pressWhenVisible("Sample note");
  const resetNote = device("get", "attrs", editor, "--json");
  assert(resetNote.includes("The river was quiet this morning.") && !resetNote.includes(marker));
  backToSample();
  pressWhenVisible("Sample PDF");
  assert(Math.abs(capturePDF("pdf-reset").blue - baseline.blue) <= 10);
  results.steps.resetLeavesAccounts = true;

  backToSample();
  press(`Sign out ${accounts[0].name} on ${accounts[0].issuer}`);
  device("wait", "absent", label(accounts[0].name), "12000");
  wait(accounts[1].name);
  reopen();
  wait(accounts[1].name);
  device("is", "absent", label(accounts[0].name));
  results.steps.signOutOfOneAccountAfterProcessRelaunch = true;
} catch (error) {
  results.error = error instanceof Error ? error.message : String(error);
  try {
    results.lastScreen = device("snapshot", "--force-full");
  } catch {
    // The failed operation may have closed the device session.
  }
  throw error;
} finally {
  await servers?.close();
  writeFileSync(report, JSON.stringify(results, null, 2) + "\n");
  console.log(JSON.stringify(results, null, 2));
}
