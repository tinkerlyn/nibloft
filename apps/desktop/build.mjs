// Bundles the main process and the preload into dist-electron/, as CommonJS (what Electron loads without flags).
// The preload is self-contained: a sandboxed preload can require "electron" and nothing else, and could not read
// other files from inside the packaged app's archive anyway. The picker (launcher/) needs no build.
//
// electron-updater is bundled into main.cjs with everything it uses, so the packaged app has no node_modules at all:
// nothing to install when packaging, nothing native, a smaller archive. `bundle()` returns the folders of the npm
// packages that went into the bundles, for the app's third-party notices.

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const desktopDir = path.dirname(fileURLToPath(import.meta.url));

const common = {
  absWorkingDir: desktopDir,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  external: ["electron"],
  sourcemap: "linked",
  logLevel: "warning",
  metafile: true,
};

/** The npm package folder an esbuild input belongs to ("…/node_modules/@scope/name/out/x.js" → "…/node_modules/@scope/name"). */
export function packageDirOf(input) {
  const parts = input.split("/");
  const index = parts.lastIndexOf("node_modules");
  if (index === -1) return null;
  const length = parts[index + 1]?.startsWith("@") ? 3 : 2;
  return path.resolve(desktopDir, parts.slice(0, index + length).join("/"));
}

export async function bundle() {
  const results = await Promise.all([
    build({ ...common, entryPoints: ["src/main.ts"], outfile: "dist-electron/main.cjs" }),
    build({ ...common, entryPoints: ["src/preload.ts"], outfile: "dist-electron/preload.cjs" }),
  ]);
  const dirs = new Set();
  for (const { metafile } of results) {
    for (const input of Object.keys(metafile.inputs)) {
      const dir = packageDirOf(input);
      if (dir) dirs.add(dir);
    }
  }
  return { packages: [...dirs].sort() };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await bundle();
}
