import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packageNotices } from "./package-notices.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
export const separator = "\n\n" + "-".repeat(72) + "\n\n";

// Walks both pnpm's virtual store and real, hoisted package directories.
function* deployedPackages(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const child = path.join(dir, entry.name);
    if (entry.name === ".pnpm") {
      for (const name of fs.readdirSync(child)) {
        const modules = path.join(child, name, "node_modules");
        if (fs.existsSync(modules)) yield* deployedPackages(modules);
      }
    } else if (entry.name.startsWith("@")) {
      yield* deployedPackages(child);
    } else if (!entry.name.startsWith(".") && fs.existsSync(path.join(child, "package.json"))) {
      yield child;
      const modules = path.join(child, "node_modules");
      if (fs.existsSync(modules)) yield* deployedPackages(modules);
    }
  }
}

/**
 * One notice per package version, sorted by name: its declared licence and the licence files it ships.
 * `paths` maps package folders to the licence pnpm reported for them (undefined: read package.json).
 * The desktop app's build (apps/desktop/scripts/build-desktop.mjs) uses it for the packages bundled into the app.
 */
export function packageEntries(paths) {
  const packages = new Map();
  for (const [dir, reportedLicense] of paths) {
    const { name, version, license: manifestLicense, licenses } = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const id = `${name}@${version}`;
    // pnpm can report multiple installations of the same version with different peer dependencies.
    if (name.startsWith("@nibloft/") || packages.has(id)) continue;
    const declaredLicense =
      reportedLicense ??
      (typeof manifestLicense === "string" ? manifestLicense : manifestLicense?.type) ??
      (licenses?.map((entry) => entry.type).join(" / ") || "Unknown");
    const notices = packageNotices(dir);
    if ((notices.length === 0 || name.startsWith("@img/sharp-")) && fs.existsSync(path.join(dir, "README.md"))) {
      // Some packages, including the libvips prebuilds, publish notices in the README.
      const readme = fs.readFileSync(path.join(dir, "README.md"), "utf8");
      const licensing = /^#{1,3} Licen[cs](?:es?|ing)\s*$/im.exec(readme);
      if (licensing) notices.push(["README.md (Licensing)", readme.slice(licensing.index)]);
    }
    // khroma declares no SPDX identifier in package.json. Its bundled MIT text starts with this heading.
    const license = declaredLicense === "Unknown" && notices.some(([, text]) => text.startsWith("The MIT License (MIT)")) ? "MIT" : declaredLicense;
    packages.set(id, [`${name} ${version} — ${license}`, ...notices.map(([file, text]) => `--- ${file} ---\n${text}`)].join("\n\n"));
  }
  return [...packages.keys()].sort().map((id) => packages.get(id));
}

function main() {
  const [output = path.join(root, "THIRD-PARTY-NOTICES.txt"), deployedServer] = process.argv.slice(2);
  const filters = ["--filter", "@nibloft/web", "--filter", "@nibloft/shared"];
  if (!deployedServer) filters.push("--filter", "@nibloft/server");
  const listing = JSON.parse(
    execFileSync("pnpm", [...filters, "licenses", "list", "--prod", "--json"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      shell: process.platform === "win32",
    }),
  );
  const paths = new Map(
    Object.values(listing)
      .flat()
      .flatMap(({ paths, license }) => paths.map((dir) => [dir, license])),
  );
  if (paths.size === 0) throw new Error("No production dependencies found. Install the Nibloft workspace dependencies first.");
  if (deployedServer) {
    // Legacy deploy resolves dependencies separately, so only the staged files describe what actually ships.
    const dirs = [...deployedPackages(path.join(deployedServer, "node_modules"))];
    if (dirs.length === 0) throw new Error(`No deployed server dependencies found in ${deployedServer}`);
    for (const dir of dirs) paths.set(dir, undefined);
  }
  // Tailwind is a development dependency, but its stylesheet and CSS resets are part of the shipped web build.
  paths.set(path.dirname(require.resolve("tailwindcss/package.json", { paths: [path.join(root, "apps/web")] })), undefined);

  const entries = packageEntries(paths);
  const text = [
    [
      "Nibloft third-party notices",
      deployedServer
        ? "Generated from the packaged server dependencies and the installed production dependencies of the web and shared packages."
        : "Generated from the installed production dependencies of the server, web app and shared package.",
      "Optional native packages vary with the platform used for the build.",
      "For Nibloft’s own licence and Nootion attribution, see LICENSE and NOTICE.md.",
    ].join("\n"),
    [
      "Node.js runtime (Docker)",
      "The Docker base image includes its Node.js licence at /usr/local/LICENSE. Debian packages carry their notices under /usr/share/doc.",
      "Node.js source: https://github.com/nodejs/node",
    ].join("\n"),
    [
      "libvips and its bundled libraries (via sharp)",
      "Sharp’s prebuilt binaries use libvips under LGPL-3.0-or-later. See the relevant @img/sharp package entries",
      "below for the notices published with those binaries.",
      "Build recipes and upstream notices: https://github.com/lovell/sharp-libvips",
      "libvips source: https://github.com/libvips/libvips",
      "",
      fs.readFileSync(path.join(root, "scripts/licences/LGPL-3.0.txt"), "utf8"),
      fs.readFileSync(path.join(root, "scripts/licences/GPL-3.0.txt"), "utf8"),
    ].join("\n"),
    [
      "Leaflet 1.9.4 — BSD-2-Clause",
      "The Map plugin ships Leaflet’s JavaScript, CSS and images under plugins/map/assets/leaflet/.",
      "",
      fs.readFileSync(path.join(root, "apps/server/plugins/map/assets/leaflet/LICENSE.txt"), "utf8"),
    ].join("\n"),
    [
      "Fonts and character maps",
      "PDF.js ships the Foxit and Liberation standard fonts and Adobe character maps. The licence texts are in",
      "the pdfjs-dist entry below and accompany the fonts and character maps in the web build.",
      "",
      "KaTeX fonts — SIL Open Font License 1.1",
      "Copyright (c) 2009-2010, Design Science, Inc. (<www.mathjax.org>)",
      "Copyright (c) 2014-2018 Khan Academy (<www.khanacademy.org>), with Reserved Font Names",
      "KaTeX_AMS, KaTeX_Caligraphic, KaTeX_Fraktur, KaTeX_Main, KaTeX_Math, KaTeX_SansSerif,",
      "KaTeX_Script, KaTeX_Size1, KaTeX_Size2, KaTeX_Size3, KaTeX_Size4, and KaTeX_Typewriter.",
      "",
      fs.readFileSync(path.join(root, "scripts/licences/OFL-1.1.txt"), "utf8"),
    ].join("\n"),
    ...entries,
  ].join(separator);

  if (output === "--stdout") {
    process.stdout.write(text + "\n");
  } else {
    fs.writeFileSync(output, text + "\n");
    console.log(`Wrote ${output} with ${entries.length} package versions.`);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
