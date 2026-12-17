// Draws the installers' icons from the web app's favicon (apps/web/public/favicon.svg), the one master of the logo:
// `node apps/desktop/scripts/icons.mjs`, then commit what changed in apps/desktop/resources/.
//
// - icon.png: 1024 px, the rounded square filling the canvas. electron-builder makes the Windows .ico and the Linux
//   sizes from it.
// - icon.icns: macOS draws icons on Apple's grid, the shape 824 px wide in the middle of a transparent 1024 px canvas
//   with a soft shadow below; a full-bleed square looks larger than every other icon in the Dock. Made with
//   `iconutil`, so on a Mac only.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import sharp from "sharp";

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const resources = path.join(desktopDir, "resources");
const favicon = fs.readFileSync(path.join(desktopDir, "../web/public/favicon.svg"), "utf8");

const viewBox = /viewBox="([^"]+)"/.exec(favicon)?.[1];
const inner = /<svg[^>]*>([\s\S]*)<\/svg>/.exec(favicon)?.[1];
if (!viewBox || !inner) throw new Error("favicon.svg has an unexpected shape.");

const SIZE = 1024;
const BODY = 824;
const OFFSET = (SIZE - BODY) / 2;

const fullBleed = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="${viewBox}">${inner}</svg>`;
const macGrid = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs><filter id="shadow" x="-10%" y="-10%" width="120%" height="125%"><feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#000" flood-opacity="0.28"/></filter></defs>
  <g filter="url(#shadow)"><svg x="${OFFSET}" y="${OFFSET}" width="${BODY}" height="${BODY}" viewBox="${viewBox}">${inner}</svg></g>
</svg>`;

const render = (svg, size) =>
  sharp(Buffer.from(svg), { density: 72 * 4 })
    .resize(size, size)
    .png({ compressionLevel: 9 })
    .toBuffer();

fs.mkdirSync(resources, { recursive: true });
fs.writeFileSync(path.join(resources, "icon.png"), await render(fullBleed, SIZE));
console.log("Wrote resources/icon.png");

if (process.platform !== "darwin") {
  console.warn("iconutil is macOS-only: resources/icon.icns left as it is.");
} else {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-icons-"));
  try {
    const iconset = path.join(temp, "icon.iconset");
    fs.mkdirSync(iconset);
    for (const size of [16, 32, 128, 256, 512]) {
      fs.writeFileSync(path.join(iconset, `icon_${size}x${size}.png`), await render(macGrid, size));
      fs.writeFileSync(path.join(iconset, `icon_${size}x${size}@2x.png`), await render(macGrid, size * 2));
    }
    execFileSync("iconutil", ["--convert", "icns", "--output", path.join(resources, "icon.icns"), iconset]);
    console.log("Wrote resources/icon.icns");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
