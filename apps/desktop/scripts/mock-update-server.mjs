// A tiny static server for trying the app's updates without GitHub: it serves a folder holding update manifests
// (`latest-mac.yml`, `latest.yml`, `latest-linux.yml`, `latest-linux-arm64.yml`) and the files they list, as a generic
// electron-updater feed: a `desktop:dist` output folder as it is.
//
//   node scripts/mock-update-server.mjs <folder> [port] [kilobytes per second]
//   NIBLOFT_DESKTOP_UPDATE_URL=http://127.0.0.1:3999/ NIBLOFT_DESKTOP_DEV_UPDATES=signed pnpm desktop:dev
//
// Port 3999 by default, on 127.0.0.1 only. A speed limit makes a download last long enough to watch its progress.
// An empty folder answers 404 to everything, as GitHub does for a private repository. Every request is printed.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Transform } from "node:stream";

const [folder, portArg, rateArg] = process.argv.slice(2);
if (!folder) {
  console.error("Usage: node scripts/mock-update-server.mjs <folder> [port] [kilobytes per second]");
  process.exit(2);
}
const root = fs.realpathSync(path.resolve(folder));
const port = Number(portArg ?? 3999);
const bytesPerTick = rateArg ? Math.max(1, Math.round((Number(rateArg) * 1024) / 10)) : 0;

/** Lets through at most `bytesPerTick` every 100 ms. */
function throttle() {
  return new Transform({
    transform(chunk, _encoding, done) {
      const parts = [];
      for (let i = 0; i < chunk.length; i += bytesPerTick) parts.push(chunk.subarray(i, i + bytesPerTick));
      const next = () => {
        const part = parts.shift();
        if (!part) return done();
        this.push(part);
        setTimeout(next, 100);
      };
      next();
    },
  });
}

const TYPES = { ".yml": "text/yaml", ".zip": "application/zip", ".json": "application/json", ".exe": "application/octet-stream" };

/** The file a request asks for, if it is inside the folder: no `..`, no link leading out. */
function resolve(url) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(url, "http://localhost").pathname);
  } catch {
    return null;
  }
  if (pathname.includes("\0")) return null;
  const file = path.resolve(root, `.${pathname}`);
  try {
    const real = fs.realpathSync(file);
    const inside = real === root || real.startsWith(root + path.sep);
    return inside && fs.statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

const server = http.createServer((req, res) => {
  const file = req.method === "GET" || req.method === "HEAD" ? resolve(req.url ?? "/") : null;
  console.log(`${new Date().toISOString()} ${req.method} ${req.url} → ${file ? 200 : 404}`);
  if (!file) {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found\n");
    return;
  }
  const { size } = fs.statSync(file);
  res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream", "Content-Length": size, "Cache-Control": "no-store" });
  if (req.method === "HEAD") res.end();
  // Chunks of the tick's size: the throttle waits a tick per chunk, so the stream's 64 KB chunks would cap any rate at 640 KB/s.
  else if (bytesPerTick && path.extname(file) !== ".yml") fs.createReadStream(file, { highWaterMark: bytesPerTick }).pipe(throttle()).pipe(res);
  else fs.createReadStream(file).pipe(res);
});

server.listen(port, "127.0.0.1", () => console.log(`Serving ${root} on http://127.0.0.1:${port}/`));
