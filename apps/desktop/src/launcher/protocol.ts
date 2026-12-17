// Serves the picker (`apps/desktop/launcher/`) on `nibloft-desktop://launcher/`, a scheme of its own rather than
// file://, so that it has an origin that no other page can share and that the bridge and IPC checks can recognise.

import fs from "node:fs/promises";

import { protocol } from "electron";

import { LAUNCHER_SCHEME } from "../origins.js";
import { LAUNCHER_CSP, resolveLauncherAsset } from "./assets.js";

/** Must run before the app is ready. Standard and secure: a real origin, relative URLs, a secure context. */
export function registerLauncherScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: LAUNCHER_SCHEME, privileges: { standard: true, secure: true } }]);
}

/** Answers the picker's requests from `root` (the `launcher` folder next to `dist-electron`). */
export function handleLauncherScheme(root: string): void {
  protocol.handle(LAUNCHER_SCHEME, async (request) => {
    const asset = resolveLauncherAsset(root, request.method, request.url);
    if (asset.status !== 200) return new Response(null, { status: asset.status });
    let body: Buffer;
    try {
      body = await fs.readFile(asset.file);
    } catch {
      return new Response(null, { status: 404 });
    }
    return new Response(request.method === "HEAD" ? null : new Uint8Array(body), {
      headers: {
        "Content-Type": asset.contentType,
        "Content-Security-Policy": LAUNCHER_CSP,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  });
}
