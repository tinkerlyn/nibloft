import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const require = createRequire(import.meta.url);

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
          if (name.startsWith("LICENSE")) continue;
          this.emitFile({ type: "asset", fileName: `${base}/${dir}/${name}`, source: fs.readFileSync(path.join(root, dir, name)) });
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), pdfjsAssets()],
  server: {
    port: 5173,
    proxy: { "/api": "http://localhost:3000", "/collab": { target: "ws://localhost:3000", ws: true } },
  },
});
