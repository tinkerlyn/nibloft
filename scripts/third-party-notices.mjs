import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const noticeName = /^(?:licen[cs]es?|unlicense|copying|copyright|notices?|ofl|patents|third[-_ ]party[-_ ](?:licen[cs]es?|notices?))(?=$|[._ -])/i;
const separator = "\n\n" + "-".repeat(72) + "\n\n";
const [output = path.join(root, "THIRD-PARTY-NOTICES.txt"), deployedServer] = process.argv.slice(2);

function packageNotices(dir, prefix = "") {
  const notices = [];
  for (const entry of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    const file = path.join(prefix, entry.name);
    if (entry.isDirectory() && entry.name !== "node_modules") {
      notices.push(...packageNotices(dir, file));
    } else if (entry.isFile() && noticeName.test(entry.name) && !/\.(?:[cm]?js|tsx?|map)$/i.test(entry.name)) {
      const content = fs.readFileSync(path.join(dir, file));
      const text = (file.endsWith(".gz") ? gunzipSync(content) : content).toString("utf8");
      if (text.includes("\0")) throw new Error(`Unsupported licence file format: ${path.join(dir, file)}`);
      notices.push([file.split(path.sep).join("/"), text]);
    }
  }
  return notices;
}

// Docker uses pnpm's virtual store and desktop uses real, hoisted package directories.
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
    "Node.js runtime (desktop and Docker)",
    "The desktop installer includes the Node.js distribution’s licence and bundled component notices in local-server/NODE-LICENSE.txt.",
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
  ...[...packages.keys()].sort().map((id) => packages.get(id)),
].join(separator);

if (output === "--stdout") {
  process.stdout.write(text + "\n");
} else {
  fs.writeFileSync(output, text + "\n");
  console.log(`Wrote ${output} with ${packages.size} package versions.`);
}
