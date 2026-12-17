// Bundles the main process and the preload into dist-electron/, as CommonJS (what Electron loads without flags).
// The preload is self-contained: a sandboxed preload can require "electron" and nothing else, and could not read
// other files from inside the packaged app's archive anyway. The picker (launcher/) needs no build.

import { build } from "esbuild";

const common = {
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  external: ["electron"],
  sourcemap: "linked",
  logLevel: "warning",
};

await Promise.all([
  // electron-updater is loaded from node_modules at run time, like any dependency of the packaged app.
  build({ ...common, entryPoints: ["src/main.ts"], outfile: "dist-electron/main.cjs", external: ["electron", "electron-updater"] }),
  build({ ...common, entryPoints: ["src/preload.ts"], outfile: "dist-electron/preload.cjs" }),
]);
