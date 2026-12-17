// Makes sure Electron's binary is there, and prints its path.
//
// `pnpm install` doesn't download it: the electron package has no install script any more, and the repository doesn't
// run dependencies' install scripts unless they are listed (package.json, pnpm.onlyBuiltDependencies). So people who
// never work on the desktop app, CI and the Docker build don't fetch 100 MB they don't use. This runs electron's own
// installer instead, the first time `desktop:dev` needs it: it reuses Electron's download cache
// (~/Library/Caches/electron, ~/.cache/electron, %LOCALAPPDATA%\electron\Cache) and checks the published checksums.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

/** Where the binary lives inside electron's `dist` folder on this system. */
function platformPath() {
  switch (process.platform) {
    case "darwin":
      return "Electron.app/Contents/MacOS/Electron";
    case "win32":
      return "electron.exe";
    default:
      return "electron";
  }
}

export function ensureElectron() {
  const packageJson = require.resolve("electron/package.json");
  const dir = path.dirname(packageJson);
  const binary = path.join(dir, "dist", platformPath());
  const installed = () => fs.existsSync(binary) && fs.existsSync(path.join(dir, "path.txt"));
  if (!installed()) {
    // A half-finished earlier download would make the installer think it is done.
    fs.rmSync(path.join(dir, "dist"), { recursive: true, force: true });
    fs.rmSync(path.join(dir, "path.txt"), { force: true });
    const env = { ...process.env };
    delete env.ELECTRON_SKIP_BINARY_DOWNLOAD;
    const result = spawnSync(process.execPath, [path.join(dir, "install.js")], { stdio: ["ignore", "inherit", "inherit"], env });
    if (result.status !== 0 || !installed()) throw new Error(`Electron's binary couldn't be installed (electron/install.js exited with ${result.status}).`);
  }
  return binary;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.stdout.write(`${ensureElectron()}\n`);
}
