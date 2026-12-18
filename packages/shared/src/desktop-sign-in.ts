// Signing the desktop app in through the system browser (docs/DESKTOP.md, "Signing in"). The app opens
// `/oauth/authorize?client_id=nibloft-desktop&…` of its server in the browser, the person approves there, and the
// browser is sent back to a listener of the app on this computer: `http://127.0.0.1:<port>/callback`, alive only
// during that sign-in (RFC 8252, loopback redirect).

import { z } from "zod";
import { appAuthorizationInput } from "./mobile.js";

export const DESKTOP_CLIENT_ID = "nibloft-desktop";

const LOOPBACK = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/callback$/;

/**
 * The port of a desktop sign-in's return address, or null when `value` is anything but exactly
 * `http://127.0.0.1:<port>/callback` with a port from 1024 to 65535: http only, the IPv4 loopback literal only (not
 * `localhost`, which a hosts file or a DNS answer can point elsewhere, nor `[::1]`), that path, no user, query or
 * fragment. Checked by pattern, by parsing, and by rebuilding the address from its parts.
 */
export function desktopRedirectPort(value: unknown): number | null {
  if (typeof value !== "string" || value.length > 40) return null;
  const match = LOOPBACK.exec(value);
  if (!match) return null;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.port !== String(port)) return null;
  if (url.username || url.password || url.pathname !== "/callback" || url.search || url.hash) return null;
  return url.href === value && desktopRedirectUri(port) === value ? port : null;
}

export function desktopRedirectUri(port: number): string {
  return `http://127.0.0.1:${port}/callback`;
}

/** What the approval page posts to `POST /api/auth/desktop/authorize`, without the decision. */
export const desktopAuthorizationInput = appAuthorizationInput.extend({
  clientId: z.literal(DESKTOP_CLIENT_ID),
  redirectUri: z.string().refine((value) => desktopRedirectPort(value) !== null),
});

export type DesktopAuthorizationInput = z.infer<typeof desktopAuthorizationInput>;

/** `POST /api/auth/desktop/token`, sent by the desktop app itself. */
export const desktopTokenInput = z.object({
  code: z.string().min(1).max(200),
  codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  redirectUri: z.string().max(40),
});
