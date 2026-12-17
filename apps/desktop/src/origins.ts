// Who a page in the window is: the app's own server picker, the server the app is connected to, or anyone else.
// Every security decision of the shell (navigation, new windows, permissions, the bridge, IPC) starts here.

/** The server picker is served from this scheme (`launcher/protocol.ts`), registered as standard and secure. */
export const LAUNCHER_SCHEME = "nibloft-desktop";
export const LAUNCHER_HOST = "launcher";
export const LAUNCHER_ORIGIN = `${LAUNCHER_SCHEME}://${LAUNCHER_HOST}`;
export const LAUNCHER_URL = `${LAUNCHER_ORIGIN}/index.html`;

/**
 * - `launcher`: the app's server picker.
 * - `server`: a page of the server the window is connected to.
 * - `web`: any other http(s) page (an identity provider during sign-in, a link to another site).
 * - `mail`: a mailto: link.
 * - `other`: everything else (about:, file:, data:, blob:, javascript:, other apps' schemes), never trusted.
 */
export type PageKind = "launcher" | "server" | "web" | "mail" | "other";

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * The origin of an http(s) URL or of the launcher, null for anything else. Node gives custom schemes the opaque
 * origin "null", so the launcher's is built by hand; Chromium, where the scheme is registered as standard, agrees.
 */
export function originOf(url: string): string | null {
  const u = parse(url);
  if (!u) return null;
  if (u.protocol === "http:" || u.protocol === "https:") return u.origin;
  if (u.protocol === `${LAUNCHER_SCHEME}:` && u.host === LAUNCHER_HOST && !u.username && !u.password) return LAUNCHER_ORIGIN;
  return null;
}

/** What `url` is, for a window connected to the server at `server` (an origin, or null while the picker shows). */
export function pageKind(url: string, server: string | null): PageKind {
  const origin = originOf(url);
  if (origin === LAUNCHER_ORIGIN) return "launcher";
  if (origin !== null) return origin === server ? "server" : "web";
  return parse(url)?.protocol === "mailto:" ? "mail" : "other";
}

/** Only these leave the app for the system: the browser or the mail app. Never file:, custom schemes or javascript:. */
export function isExternalUrl(url: string): boolean {
  const protocol = parse(url)?.protocol;
  return protocol === "http:" || protocol === "https:" || protocol === "mailto:";
}

/**
 * The title of a window showing `url`: the server's name only on the server's own pages, the address of any other
 * site (an identity provider, a storage bucket), so that no other site can pass for the server in a window that has
 * no address bar.
 */
export function windowTitle(url: string, server: string | null, serverName: string | null): string {
  const kind = pageKind(url, server);
  if (kind === "server" && serverName) return `${serverName} · Nibloft`;
  if (kind === "web") return parse(url)?.host || "Nibloft";
  return "Nibloft";
}
