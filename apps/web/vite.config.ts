import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { precompress } from "./precompress";
import { fewFiles } from "./vite.chunks.ts";
import { oneLanguage } from "./vite.languages.ts";

const require = createRequire(import.meta.url);

function licenceAssets(): Plugin {
  const script = fileURLToPath(new URL("../../scripts/third-party-notices.mjs", import.meta.url));
  let notices: Buffer | undefined;
  const files = [
    { fileName: "LICENSE.txt", read: () => fs.readFileSync(new URL("../../LICENSE", import.meta.url)) },
    { fileName: "NOTICE.txt", read: () => fs.readFileSync(new URL("../../NOTICE.md", import.meta.url)) },
    {
      fileName: "THIRD-PARTY-NOTICES.txt",
      read: () => (notices ??= execFileSync(process.execPath, [script, "--stdout"], { maxBuffer: 16 * 1024 * 1024 })),
    },
  ];
  return {
    name: "nibloft-licence-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const file = files.find(({ fileName }) => req.url?.split("?")[0] === `/${fileName}`);
        if (!file || (req.method !== "GET" && req.method !== "HEAD")) return next();
        res.setHeader("content-type", "text/plain; charset=utf-8");
        res.end(file.read());
      });
    },
    generateBundle() {
      for (const { fileName, read } of files) this.emitFile({ type: "asset", fileName, source: read() });
    },
  };
}

/**
 * The files PDF.js loads as it needs them (character maps of Asian fonts, the standard fonts, image decoders), served
 * under /assets/pdfjs-<version>/ like the app's other built files, so that the service worker keeps them for offline
 * reading. See src/reader/pdf.ts.
 */
function pdfjsAssets(): Plugin {
  const root = path.dirname(require.resolve("pdfjs-dist/package.json"));
  const version = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }).version;
  const base = `assets/pdfjs-${version}`;
  const dirs = ["cmaps", "standard_fonts", "wasm", "iccs"];
  return {
    name: "nibloft-pdfjs-assets",
    config: () => ({ define: { __PDFJS_ASSETS__: JSON.stringify(`/${base}/`) } }),
    configureServer(server) {
      server.middlewares.use(`/${base}/`, (req, res, next) => {
        const file = path.join(root, decodeURIComponent((req.url ?? "").split("?")[0]!));
        if (!file.startsWith(root + path.sep) || !dirs.some((d) => file.startsWith(path.join(root, d) + path.sep)) || !fs.existsSync(file)) return next();
        if (file.endsWith(".wasm")) res.setHeader("content-type", "application/wasm");
        fs.createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      for (const dir of dirs) {
        for (const name of fs.readdirSync(path.join(root, dir))) {
          this.emitFile({ type: "asset", fileName: `${base}/${dir}/${name}`, source: fs.readFileSync(path.join(root, dir, name)) });
        }
      }
    },
  };
}

/**
 * The built page loads public/theme.js, which blocks drawing, from /assets/ under a name with its hash: browsers and the
 * service worker then keep it, instead of asking the server for it at every start.
 */
function themeScript(): Plugin {
  const source = fs.readFileSync(new URL("./public/theme.js", import.meta.url));
  const fileName = `assets/theme-${createHash("sha256").update(source).digest("hex").slice(0, 8)}.js`;
  return {
    name: "nibloft-theme-script",
    transformIndexHtml: (html, { bundle }) => (bundle ? html.replace('src="/theme.js"', `src="/${fileName}"`) : html),
    generateBundle() {
      this.emitFile({ type: "asset", fileName, source });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), oneLanguage(), fewFiles(), licenceAssets(), pdfjsAssets(), themeScript(), precompress()],
  resolve: {
    alias: { "@nibloft/surface": fileURLToPath(new URL("../../packages/surface/src/index.ts", import.meta.url)) },
  },
  server: {
    port: 5173,
    proxy: { "/api": "http://localhost:3000", "/collab": { target: "ws://localhost:3000", ws: true } },
  },
});
