// Starts the bundled app (dist-electron/) with Electron, for development: `pnpm --filter @nibloft/desktop desktop:dev`.
// Arguments after `--` go to Electron (`--remote-debugging-port=9333`…).
//
// On macOS the menu bar and the Dock show the name of the app bundle that runs, so Electron's own bundle is copied
// once to `.electron-runtime/Nibloft Dev.app` with that name and an identifier of its own (an APFS clone: no extra
// space), then signed again for this computer. On Linux, Electron's sandbox helper only works once installed as root;
// without it the development run goes without the sandbox, as Electron itself suggests.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ensureElectron } from "./ensure-electron.mjs";

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEV_NAME = "Nibloft Dev";
const DEV_BUNDLE_ID = "app.nibloft.desktop.dev";

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
}

function setPlist(plist, key, value) {
  const replaced = spawnSync("plutil", ["-replace", key, "-string", value, plist]);
  if (replaced.status !== 0) run("plutil", ["-insert", key, "-string", value, plist]);
}

/** The development bundle, made again whenever Electron's version changes. Returns its executable. */
function macDevBundle(electronBinary) {
  const source = path.resolve(path.dirname(electronBinary), "../..");
  const runtimeDir = path.join(desktopDir, ".electron-runtime");
  const target = path.join(runtimeDir, `${DEV_NAME}.app`);
  const stamp = path.join(runtimeDir, "electron-version");
  const version = fs.readFileSync(path.join(path.dirname(source), "version"), "utf8").trim();
  const executable = path.join(target, "Contents", "MacOS", "Electron");
  if (fs.existsSync(executable) && fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8") === version) return executable;

  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  // verbatimSymlinks keeps the frameworks' internal links inside the bundle; ficlone makes copy-on-write clones.
  fs.cpSync(source, target, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
  const plist = path.join(target, "Contents", "Info.plist");
  setPlist(plist, "CFBundleName", DEV_NAME);
  setPlist(plist, "CFBundleDisplayName", DEV_NAME);
  setPlist(plist, "CFBundleIdentifier", DEV_BUNDLE_ID);
  for (const [helper, suffix] of [
    ["Electron Helper", "helper"],
    ["Electron Helper (GPU)", "helper.gpu"],
    ["Electron Helper (Plugin)", "helper.plugin"],
    ["Electron Helper (Renderer)", "helper.renderer"],
  ]) {
    const helperPlist = path.join(target, "Contents", "Frameworks", `${helper}.app`, "Contents", "Info.plist");
    if (fs.existsSync(helperPlist)) setPlist(helperPlist, "CFBundleIdentifier", `${DEV_BUNDLE_ID}.${suffix}`);
  }
  // Changing Info.plist breaks the bundle's signature: sign it again, for this computer only.
  run("codesign", ["--force", "--deep", "--sign", "-", target]);
  fs.writeFileSync(stamp, version);
  return executable;
}

/** Electron's sandbox helper on Linux must belong to root with the setuid bit, which an npm download never has. */
function linuxSandboxArgs(electronBinary) {
  if (process.platform !== "linux") return [];
  try {
    const stat = fs.statSync(path.join(path.dirname(electronBinary), "chrome-sandbox"));
    if (stat.uid === 0 && (stat.mode & 0o4777) === 0o4755) return [];
  } catch {}
  console.warn("Electron's chrome-sandbox isn't installed as root with mode 4755: starting without the sandbox.");
  return ["--no-sandbox"];
}

const electronBinary = ensureElectron();
const executable = process.platform === "darwin" ? macDevBundle(electronBinary) : electronBinary;
const env = { ...process.env };
// Set by some tools that run Electron as plain Node; the app would not start.
delete env.ELECTRON_RUN_AS_NODE;

// pnpm passes the `--` of `desktop:dev -- <args>` on; Chromium would read every switch after it as a plain argument.
const args = process.argv.slice(2).filter((arg) => arg !== "--");
const child = spawn(executable, [...linuxSandboxArgs(electronBinary), desktopDir, ...args], { stdio: "inherit", cwd: desktopDir, env });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
