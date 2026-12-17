// Which file of `launcher/` answers a request to the picker's scheme. Pure, so the path checks can be tested without
// Electron; `protocol.ts` reads the file and answers.

import path from "node:path";

import { LAUNCHER_HOST, LAUNCHER_SCHEME } from "../origins.js";

/** Only the kinds of files the picker is made of. Anything else is not served. */
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

/**
 * The picker loads its own script, styles and images, nothing else: no inline script or style, no requests (it talks
 * to the main process through the preload's bridge), no frames, no forms sent anywhere.
 */
export const LAUNCHER_CSP = [
  "default-src 'self'",
  "img-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export type LauncherAsset = { status: 200; file: string; contentType: string } | { status: 400 | 404 | 405 };

/** The file under `root` that `url` names, or why there is none. */
export function resolveLauncherAsset(root: string, method: string, url: string): LauncherAsset {
  if (method !== "GET" && method !== "HEAD") return { status: 405 };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { status: 400 };
  }
  if (u.protocol !== `${LAUNCHER_SCHEME}:` || u.host !== LAUNCHER_HOST || u.username || u.password) return { status: 404 };
  let pathname: string;
  try {
    pathname = decodeURIComponent(u.pathname);
  } catch {
    return { status: 400 };
  }
  if (pathname.includes("\0") || pathname.includes("\\")) return { status: 400 };
  if (pathname === "/" || pathname === "") pathname = "/index.html";
  const base = path.resolve(root);
  const file = path.resolve(base, `.${pathname}`);
  // `..`, encoded or not, must not climb out of the picker's folder.
  if (!file.startsWith(base + path.sep)) return { status: 404 };
  const contentType = MIME_TYPES[path.extname(file).toLowerCase()];
  if (!contentType) return { status: 404 };
  return { status: 200, file, contentType };
}
