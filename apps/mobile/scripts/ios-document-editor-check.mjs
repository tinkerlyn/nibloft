import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { makeTestTempDir, removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { fileTokens, replicaTokens, walTokens } from "../test/document/mixed/scan.mjs";
import { checkBundleGraph } from "./check-bundle-graph.mjs";

/**
 * The Document editor's simulator check: an editor check build (Release, `NIBLOFT_IOS_DOCUMENT_EDITOR_CHECK=true`, with
 * the input's timing samples compiled in) signed in to a throwaway Nibloft on loopback (`test/document/edit/ios-server.mjs`).
 * It types into a real Document and reads the result back through the server's API, opens a card's sheet, sees a
 * server-side change, shows two read-only banners, ends access and scans the app's files for the page's text, kills the
 * app with unsent typing while the server is unreachable, and times typing in the long Document.
 *
 * Prebuild with the same switches first:
 *   NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE=true NIBLOFT_IOS_DOCUMENT_EDITOR_CHECK=true \
 *   NIBLOFT_IOS_BUNDLE_ID=dev.nibloft.ipad.editor-check pnpm --filter @nibloft/mobile ios:prebuild
 * Set NIBLOFT_SIMULATOR_UDID and NIBLOFT_IOS_AGENT_DEVICE to the same iPad simulator; NIBLOFT_EDITOR_CHECK_SHOTS names a
 * folder for screenshots. The result goes to `.ios-build/document-editor-result.json`. The check expects an English UI.
 */

const udid = process.env.NIBLOFT_SIMULATOR_UDID;
const agentDevice = process.env.NIBLOFT_IOS_AGENT_DEVICE;
assert(udid && agentDevice, "Set NIBLOFT_SIMULATOR_UDID and NIBLOFT_IOS_AGENT_DEVICE to the same iPad simulator.");
const bundle = "dev.nibloft.ipad.editor-check";
const output = resolve(".ios-build/DocumentEditorCheck");
const report = resolve(".ios-build/document-editor-result.json");
const app = join(output, "Build/Products/Release-iphonesimulator/Nibloft.app");
const graph = join(output, "metro-graph.json");
const shots = process.env.NIBLOFT_EDITOR_CHECK_SHOTS ? resolve(process.env.NIBLOFT_EDITOR_CHECK_SHOTS) : join(output, "shots");
const loader = fileURLToPath(new URL("../../server/node_modules/tsx/dist/loader.mjs", import.meta.url));
const switches = {
  NIBLOFT_IOS_BUNDLE_ID: bundle,
  NIBLOFT_IOS_DOCUMENT_EDITOR_CHECK: "true",
  NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE: "true",
  EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME: "true",
  NIBLOFT_IOS_FREE_TEAM_BUILD: "true",
};

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options })?.trim();
}
const simctl = (...args) => run("xcrun", ["simctl", ...args]);
/** agent-device, run in the screenshots' folder: an image it falls back to writing lands there, never in the tree. */
const agent = (args, options = {}) => run(agentDevice, args, { cwd: shots, ...options });
const device = (...args) => agent(args);

const { devices } = JSON.parse(simctl("list", "devices", "available", "-j"));
const simulator = Object.entries(devices)
  .filter(([runtime]) => /\.iOS-26(?:-|$)/.test(runtime))
  .flatMap(([, entries]) => entries)
  .find((entry) => entry.udid === udid);
assert(simulator?.name.startsWith("iPad") && simulator.state === "Booted", "Open the assigned iPadOS 26 simulator before starting.");
const xcconfig = "ios/Pods/Target Support Files/DocumentInput/DocumentInput.release.xcconfig";
assert(
  existsSync(xcconfig) && readFileSync(xcconfig, "utf8").includes("NIBLOFT_DOCUMENT_INPUT_PROTOTYPE"),
  "Prebuild with NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE=true so that the input's timing samples are compiled in.",
);
mkdirSync(output, { recursive: true });
mkdirSync(shots, { recursive: true });
rmSync(report, { force: true });

if (process.env.NIBLOFT_EDITOR_CHECK_REUSE_RELEASE !== "1") {
  const xcodebuild = spawn(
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
    { env: { ...process.env, ...switches, FORCE_BUNDLING: "1", NIBLOFT_METRO_GRAPH: graph }, stdio: "inherit" },
  );
  console.log(`xcodebuild started, process ${xcodebuild.pid}`);
  const [status] = await once(xcodebuild, "exit");
  assert.equal(status, 0, "The Release build failed.");
}
assert.equal(readFileSync(join(app, "main.jsbundle")).subarray(0, 8).toString("hex"), "c61fbc03c103191f");
const bundleGraph = existsSync(graph) ? checkBundleGraph(graph) : undefined;
assert.equal(run("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleIdentifier", join(app, "Info.plist")]), bundle);
const embedded = JSON.parse(readFileSync(join(app, "EXConstants.bundle", "app.config"), "utf8"));
assert.equal(embedded.extra?.documentEditorCheck, true, "The build must be an editor check build.");
assert.equal(embedded.extra?.documentInputPrototype, true, "The build must record the input's timing samples.");

// --- The server ------------------------------------------------------------------------------------------------
const serverTemp = makeTestTempDir("nibloft-editor-check-");
const server = spawn(process.execPath, ["--import", loader, "test/document/edit/ios-server.mjs"], {
  env: { ...process.env, TMPDIR: serverTemp },
  stdio: ["pipe", "pipe", "inherit"],
});
console.log(`Fixture server started, process ${server.pid}`);
const serverLines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
async function nextLine() {
  const { value, done } = await Promise.race([
    serverLines.next(),
    setTimeout(60_000).then(() => {
      throw new Error("The fixture server did not answer.");
    }),
  ]);
  assert(!done, "The fixture server stopped.");
  return JSON.parse(value);
}
async function ask(command) {
  server.stdin.write(JSON.stringify(command) + "\n");
  const reply = await nextLine();
  if (reply.error) throw new Error(`${command.op}: ${reply.error}`);
  return reply;
}
async function stopServer() {
  if (server.exitCode !== null || server.signalCode !== null) return;
  server.stdin.write(JSON.stringify({ op: "quit" }) + "\n");
  const timer = globalThis.setTimeout(() => server.kill("SIGKILL"), 10_000);
  await once(server, "exit");
  clearTimeout(timer);
  await removeTestTempDir(serverTemp);
}

// --- The app ---------------------------------------------------------------------------------------------------
const label = (value) => `label=${JSON.stringify(value)}`;
/** Presses a control; a refusal that dispatched nothing (the screen still moving) is tried again. */
function press(value) {
  for (let attempt = 1; ; attempt++) {
    try {
      return agent(["press", label(value)], { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      if (attempt === 6 || !String(error.stderr).includes("Not dispatched")) {
        process.stderr.write(String(error.stderr ?? ""));
        throw error;
      }
      execFileSync("sleep", ["1"]);
    }
  }
}
const wait = (value, ms = 20_000) => device("wait", "text", value, String(ms));
const editor = `${label("Document body")} editable=true`;
const shot = (name) => {
  const path = join(shots, `${name}.png`);
  device("screenshot", path, "--pixel-density", "2");
  return path;
};

function pressWhenVisible(value) {
  wait(value);
  press(value);
}

async function until(what, check, { timeout = 60_000, interval = 1_000 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeout) assert.fail(`Timed out waiting for ${what}.`);
    await setTimeout(interval);
  }
}

/** The editor's text as the accessibility tree reports it. */
function editorText() {
  try {
    return device("get", "attrs", editor, "--json");
  } catch {
    return "";
  }
}

/** The frame of an element, in points. */
function frame(selector) {
  const rect = JSON.parse(device("get", "attrs", selector, "--json")).data?.node?.rect;
  assert(rect, `No frame for ${selector}`);
  return rect;
}

/** Runs an agent-device command quietly; whether it succeeded. */
function attempt(...args) {
  try {
    agent(args, { stdio: ["ignore", "pipe", "pipe"] });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the software keyboard is up, which it is only while the text view has focus. After its Hide key, iPadOS can
 * keep it down to the floating shortcut bar for the next focus: its Keyboard button, then Show Keyboard, brings it back.
 */
function keyboardUp() {
  if (attempt("wait", label("Hide keyboard"), "3000")) return true;
  if (!attempt("press", label("Keyboard"))) return false;
  if (!attempt("wait", label("Show Keyboard"), "3000")) return false;
  // The menu is still moving when its items first show: a press then can dispatch nothing.
  for (let tries = 0; tries < 3; tries++) {
    execFileSync("sleep", ["1"]);
    attempt("press", label("Show Keyboard"));
    if (attempt("wait", label("Hide keyboard"), "4000")) return true;
  }
  return false;
}

/**
 * Puts the caret at the end of the Document: a tap below its last line, again until the keyboard is up. agent-device's
 * `type` taps the element it takes for focused when nothing is, and that tap can land on a to-do's checkbox.
 */
function caretAtEnd() {
  for (let attempt = 0; attempt < 4; attempt++) {
    const rect = frame(editor);
    device("press", String(Math.round(rect.x + rect.width / 2)), String(Math.round(rect.y + rect.height - 40)));
    if (keyboardUp()) return;
  }
  assert.fail("The text view did not take focus.");
}

/** Types at the end of the Document and waits until the editor shows it. */
async function typeAtEnd(text) {
  caretAtEnd();
  device("type", text, "--delay-ms", "40");
  await until(`"${text.trim()}" in the editor`, () => editorText().includes(text.trim()), { timeout: 20_000 });
}

/** Puts the caret at the end of a to-do's line: a tap at the right end of the row its checkbox (labelled with its text) is on. */
function caretAtLineEnd(todo) {
  const text = frame(editor);
  const box = frame(label(todo));
  device("press", String(Math.round(text.x + text.width - 24)), String(Math.round(box.y + box.height / 2)));
}

/** Puts the caret at the end of the Document's first line: a tap at the right end of the text view's top line. */
function caretAtFirstLineEnd() {
  const text = frame(editor);
  device("press", String(Math.round(text.x + text.width - 24)), String(Math.round(text.y + 16)));
}

/**
 * Types into the focused text view. With the software keyboard hidden, agent-device's read-back of the typed text can
 * disagree although the keys arrived (`TEXT_ENTRY_MISMATCH`): the server's copy, read back after, is what counts.
 */
function typeKeys(text) {
  try {
    agent(["type", text, "--delay-ms", "40"], { stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    if (!String(error.stderr).includes("TEXT_ENTRY_MISMATCH")) {
      process.stderr.write(String(error.stderr ?? ""));
      throw error;
    }
  }
}

/** Focuses the text view with a tap in the middle of it. */
function focusEditor() {
  const text = frame(editor);
  device("press", String(Math.round(text.x + text.width / 2)), String(Math.round(text.y + text.height / 2)));
}

/** Hides the software keyboard with its own key, so that screenshots show the page. */
function hideKeyboard() {
  // Nothing to do when no software keyboard is on screen.
  attempt("press", label("Hide keyboard"));
}

/** Opens a page from the sidebar. */
function openPage(title) {
  press("Open the menu");
  pressWhenVisible(`${title}, Document`);
}

async function serverText(id) {
  return ask({ op: "text", id });
}
const count = (text, token) => text.split(token).length - 1;

/** Waits until the server's copy of the page holds the token, then checks that it holds it once. */
async function sentOnce(id, token, timeout = 90_000) {
  const markdown = await until(
    `${token} on the server`,
    async () => {
      const { markdown } = await serverText(id);
      return markdown.includes(token) && markdown;
    },
    { timeout, interval: 2_000 },
  );
  assert.equal(count(markdown, token), 1, `${token} must reach the server once`);
}

async function approveInBrowser() {
  for (let attempt = 0; attempt < 20; attempt++) {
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

/** Every place under the app's data container holding a token: raw bytes, SQLite rows decoded, and write-ahead logs. */
async function containerTokens(container, tokens) {
  const copy = makeTestTempDir("nibloft-editor-scan-");
  try {
    const files = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else files.push(path);
      }
    };
    walk(container);
    for (const path of files) {
      const target = join(copy, relative(container, path));
      mkdirSync(join(target, ".."), { recursive: true });
      copyFileSync(path, target);
    }
    const raw = fileTokens(copy, tokens);
    const logs = walTokens(copy, tokens);
    const rows = Object.fromEntries(tokens.map((token) => [token, []]));
    for (const path of files.map((file) => join(copy, relative(container, file)))) {
      const header = readFileSync(path).subarray(0, 16).toString();
      if (header !== "SQLite format 3\0") continue;
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const found = await replicaTokens({ read: async (sql) => db.prepare(sql).all() }, tokens);
        for (const token of tokens) rows[token].push(...found[token].map((place) => `${relative(copy, path)}: ${place}`));
      } finally {
        db.close();
      }
    }
    return Object.fromEntries(tokens.map((token) => [token, [...new Set([...raw[token], ...logs[token], ...rows[token]])]]));
  } finally {
    await removeTestTempDir(copy);
  }
}

const results = {
  simulator: { name: simulator.name, udid },
  configuration: "Release",
  bundleGraph,
  processes: { server: server.pid },
  steps: {},
  screenshots: {},
};
try {
  const { issuer, caPath, pages } = await nextLine();
  results.issuer = issuer;
  simctl("keychain", udid, "add-root-cert", caPath);
  if (simctl("listapps", udid).includes(bundle)) simctl("uninstall", udid, bundle);
  simctl("install", udid, app);
  const container = simctl("get_app_container", udid, bundle, "data");
  const timingFile = join(container, "tmp", "nibloft-document-input.json");

  // Sign in to the loopback server through the system browser.
  device("open", bundle, "--relaunch");
  pressWhenVisible("Sign in");
  pressWhenVisible("Connect custom server");
  device("fill", `${label("Server address")} editable=true`, issuer);
  press("Continue");
  pressWhenVisible("Other sign-in options");
  await approveInBrowser();
  wait(`Signed in to ${issuer}`);
  press("Continue");
  wait("Favorites");
  results.steps.signedIn = true;

  // --- Typing, Enter, a list item and a to-do reach the server once ------------------------------------------------
  openPage("Editor check");
  await until("the editor", () => editorText().includes("EditorCheckBody01"));
  caretAtEnd();
  device("keyboard", "enter");
  device("type", "List item EditorCheckList01");
  device("keyboard", "enter");
  device("keyboard", "enter");
  device("type", "Typed line EditorCheckType01");
  caretAtLineEnd("First to-do");
  device("keyboard", "enter");
  device("type", "To-do EditorCheckTodo01");
  const typed = {
    EditorCheckList01: "doc > bulletList > listItem > paragraph",
    EditorCheckType01: "doc > paragraph",
    EditorCheckTodo01: "doc > taskList > taskItem > paragraph",
  };
  const arrived = await until("the typing on the server", async () => {
    const { markdown, lines } = await serverText(pages.editor);
    const placed = Object.entries(typed).every(([token, path]) => lines.some((line) => line.text.includes(token) && line.path === path));
    return placed && { markdown, lines };
  });
  for (const token of Object.keys(typed)) assert.equal(count(arrived.markdown, token), 1, `${token} must reach the server once`);
  // Every line where it was typed: the to-do right after "First to-do", the list item after "First bullet", and the
  // paragraph after the list.
  const expectedLines = [
    ["Body token EditorCheckBody01.", "doc > paragraph"],
    ["First to-do", "doc > taskList > taskItem > paragraph"],
    ["To-do EditorCheckTodo01", "doc > taskList > taskItem > paragraph"],
    ["First bullet", "doc > bulletList > listItem > paragraph"],
    ["List item EditorCheckList01", "doc > bulletList > listItem > paragraph"],
    ["Typed line EditorCheckType01", "doc > paragraph"],
  ];
  assert.deepEqual(arrived.lines.map(({ text, path }) => [text, path]), expectedLines, "The typed lines must be where they were typed, in order.");
  results.steps.typedOnce = arrived.lines;
  hideKeyboard();
  await setTimeout(1_000);
  results.screenshots.document = shot("document-text-lists-card");

  // --- Block type with the software keyboard hidden: the menu opens and the caret stays on the tapped line ----------
  // After a relaunch the shortcut bar takes taps; the second software-keyboard hide of a launch can leave the
  // simulator's floating bar passing taps through to the text view below it (see the README, "Simulator check").
  device("open", bundle, "--relaunch");
  device("wait", label("Open the menu"), "60000");
  // The relaunch restores the page's tab; otherwise it opens from the sidebar.
  const restored = await until("the restored editor", () => editorText().includes("EditorCheckType01"), { timeout: 15_000 }).catch(() => false);
  if (!restored) {
    openPage("Editor check");
    await until("the editor", () => editorText().includes("EditorCheckType01"));
  }
  caretAtFirstLineEnd();
  assert(keyboardUp(), "The text view did not take focus.");
  press("Hide keyboard");
  await setTimeout(1_500);
  caretAtFirstLineEnd();
  await setTimeout(1_000);
  press("Block type");
  wait("Heading 1", 10_000);
  results.screenshots.blockTypeMenu = shot("block-type-menu");
  press("Heading 1");
  await setTimeout(1_000);
  typeKeys(" EditorCheckHeading01");
  const headed = await until("the heading on the server", async () => {
    const { lines } = await serverText(pages.editor);
    return lines.some((line) => line.text.includes("EditorCheckHeading01")) && lines;
  });
  assert.deepEqual(
    headed.map(({ text, path }) => [text, path]),
    [["Body token EditorCheckBody01. EditorCheckHeading01", "doc > heading"], ...expectedLines.slice(1)],
    "Block type must change the tapped line, and the typing must land at its end.",
  );
  results.steps.blockTypeKeyboardHidden = headed;
  await setTimeout(1_000);
  results.screenshots.blockType = shot("block-type-heading");

  // --- The card's sheet -------------------------------------------------------------------------------------------
  press("View, Database");
  device("wait", label("Close"), "20000");
  await setTimeout(1_000);
  results.screenshots.cardSheet = shot("card-sheet");
  press("Close");
  results.steps.cardSheet = true;

  // --- A server-side change shows in the editor -------------------------------------------------------------------
  await ask({ op: "append", id: pages.editor, text: "Server line EditorCheckServer01" });
  await until("the server's change in the editor", () => editorText().includes("EditorCheckServer01"), { timeout: 90_000 });
  results.steps.serverChangeShown = true;

  // --- Locked: the banner while the lock lasts, then the page opens for editing again -------------------------------
  hideKeyboard();
  await ask({ op: "lock", id: pages.editor, locked: true });
  wait("This page is locked", 60_000);
  results.screenshots.lockedBanner = shot("banner-locked");
  await ask({ op: "lock", id: pages.editor, locked: false });
  // The banner reads to VoiceOver as one element labelled "Page status: …".
  device("wait", "absent", 'text="Page status: This page is locked, so it’s read-only. It opens for editing again once it’s unlocked."', "60000");
  await typeAtEnd(" EditorCheckLocked01");
  await sentOnce(pages.editor, "EditorCheckLocked01");
  results.steps.lockedBannerThenSentOnce = true;

  // --- Rejected: the banner with its actions, then Retry sends the typing once ------------------------------------
  await ask({ op: "reject", value: true });
  await typeAtEnd(" EditorCheckRejected01");
  wait("accept your edits", 60_000);
  wait("Copy typed text");
  hideKeyboard();
  results.screenshots.rejectedBanner = shot("banner-rejected");
  await ask({ op: "reject", value: false });
  press("Retry");
  await sentOnce(pages.editor, "EditorCheckRejected01");
  device("wait", "absent", 'text="Copy typed text"', "60000");
  results.steps.rejectedBannerThenRetrySentOnce = true;

  // --- Access ends: the page leaves, and no file of the app keeps its text ----------------------------------------
  // Typed just before the page goes: whatever was not sent may stay as recovery text, which is meant to outlive it.
  await typeAtEnd(" EditorCheckGone01");
  await ask({ op: "trash", id: pages.editor });
  wait("An unavailable page was removed from your tabs and history.", 60_000);
  results.screenshots.accessEnded = shot("access-ended");
  await ask({ op: "purge", id: pages.editor });
  device("open", bundle, "--relaunch");
  wait("Favorites", 60_000);
  const pageTokens = [
    "EditorCheckBody01",
    "EditorCheckHeading01",
    "EditorCheckList01",
    "EditorCheckType01",
    "EditorCheckTodo01",
    "EditorCheckServer01",
    "EditorCheckLocked01",
    "EditorCheckRejected01",
  ];
  const scan = await until(
    "the page's text to leave the app's files",
    async () => {
      const found = await containerTokens(container, [...pageTokens, "EditorCheckGone01"]);
      return pageTokens.every((token) => found[token].length === 0) && found;
    },
    { timeout: 180_000, interval: 10_000 },
  );
  results.steps.accessEnded = { pageText: Object.fromEntries(pageTokens.map((token) => [token, scan[token]])), typedAfterTrash: scan.EditorCheckGone01 };

  // --- A full database row: properties above the editor -----------------------------------------------------------
  openPage("Heron count");
  wait("Willow bend", 60_000);
  await until("the row's editor", () => editorText().includes("Count again at dusk."));
  await typeAtEnd(" EditorCheckRow01");
  await sentOnce(pages.row, "EditorCheckRow01");
  hideKeyboard();
  await setTimeout(1_000);
  results.screenshots.databaseRow = shot("database-row-header");
  results.steps.databaseRowTypedOnce = true;

  // --- Typing kept through a kill while the server is unreachable --------------------------------------------------
  openPage("Offline check");
  await until("the editor", () => editorText().includes("Typed while the server is unreachable"));
  await ask({ op: "offline", value: true });
  await typeAtEnd("EditorCheckOffline01");
  await setTimeout(3_000);
  device("open", bundle, "--relaunch");
  await setTimeout(5_000);
  assert.equal(count((await serverText(pages.offline)).markdown, "EditorCheckOffline01"), 0, "Nothing may arrive while the server is unreachable.");
  await ask({ op: "offline", value: false });
  await sentOnce(pages.offline, "EditorCheckOffline01", 180_000);
  results.steps.offlineTypingSentOnceAfterKill = true;

  // --- Key to display in the long Document ------------------------------------------------------------------------
  openPage("Gauge readings");
  await until("the long Document in the editor", () => editorText().includes("One line per reading"), { timeout: 120_000 });
  rmSync(timingFile, { force: true });
  focusEditor();
  assert(keyboardUp(), "The long Document's text view did not take focus.");
  device("type", "abcdefghijklmnopqrstuvwxyz", "--delay-ms", "150");
  const samples = await until(
    "the timing samples",
    () => {
      if (!existsSync(timingFile)) return undefined;
      const { editorTiming } = JSON.parse(readFileSync(timingFile, "utf8"));
      return editorTiming?.length >= 20 && editorTiming;
    },
    { timeout: 30_000 },
  );
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  const round = (value) => Math.round(value * 10) / 10;
  const timing = { count: sorted.length, median: round(at(0.5)), p95: round(at(0.95)), max: round(sorted.at(-1)), samplesMs: sorted.map(round) };
  results.steps.longDocumentTyping = timing;
  assert(timing.p95 < 100, `Key to display p95 was ${timing.p95} ms in the long Document`);
} catch (error) {
  results.error = error instanceof Error ? error.message : String(error);
  try {
    results.lastScreen = device("snapshot", "--force-full");
  } catch {
    // The failed operation may have closed the device session.
  }
  throw error;
} finally {
  await stopServer();
  writeFileSync(report, JSON.stringify(results, null, 2) + "\n");
  console.log(JSON.stringify(results, null, 2));
}
