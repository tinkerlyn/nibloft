// Where a window may go, and what happens to links that leave the app. Pure functions: `window/` wires them to
// Electron's events, the tests in `test/navigation.test.ts` pin them down.
//
// The window shows a remote site, so a page must never be able to replace the app with another site by itself, nor
// reach files or other apps. But single sign-on must work: the server sends the window to the identity provider
// (a redirect from `/api/auth/sso/start`), the person signs in there, maybe across several of the provider's pages and
// domains, and the provider sends the window back to the server. Plugins that connect an account (Google Calendar)
// make the same round trip.
//
// Only one kind of other site is kept out of the window: this computer itself (`isLoopbackUrl`), unless the server is on
// this computer too. No identity provider, plugin connection or storage bucket on the internet sends the window there;
// the app's own sign-in listener lives there (`signin/`), and so do other programs' local servers.

import { isExternalUrl, pageKind } from "../origins.js";

export type Decision =
  /** Let it happen in this window. */
  | { action: "allow" }
  /** Open it with the system (browser, mail app) instead, and leave the window where it is. */
  | { action: "external"; url: string }
  /** Open it in a new app window, in the same session, without the desktop bridge. */
  | { action: "child" }
  /** Nothing happens. */
  | { action: "deny" };

const allow: Decision = { action: "allow" };
const deny: Decision = { action: "deny" };
const external = (url: string): Decision => ({ action: "external", url });

export interface NavigationInput {
  /** The URL the window shows now. */
  from: string;
  /** Where the page wants to go. */
  to: string;
  /** Origin of the connected server, null while the picker shows. */
  server: string | null;
  /** A window a page opened (`decideNewWindow`), rather than the main window. */
  child?: boolean;
}

/**
 * A navigation the page started (a link, a form, `location.href = …`), in the main frame.
 *
 * - To the connected server: allowed, from anywhere (back from the identity provider, or within the app).
 * - To another http(s) site:
 *   - from the server's pages (or the picker): a link to another site. It opens in the browser, the app stays.
 *   - from a page that is already on another site, in the main window: allowed, for single sign-on, which may move
 *     between the provider's pages and domains (Microsoft's login hops between several) before it sends the window
 *     back. The main window only gets to another site through a redirect during a navigation the server's pages
 *     started (`decideRedirect`), but that isn't always a sign-in: a plugin connecting an account, or an attachment
 *     the server sends to its storage bucket (`FILES_S3_REDIRECT`). The title then shows that site's address, never
 *     the server's name (`windowTitle`).
 *   - in a window a page opened: to the browser, always. Those windows show the server's pages and attachments and
 *     never sign in, so a link in an attachment (a PDF served from the bucket) opens like any other link.
 * - To this computer (localhost, 127.x.x.x, [::1]), when the server is elsewhere: never in the window (`isLoopbackUrl`).
 *   A link from the server's pages still opens in the browser, like any other link.
 * - mailto: to the mail app.
 * - To the picker: only from the picker itself (reloading it). The main process alone opens it.
 * - Anything else (file:, data:, javascript:, other apps' schemes, a file dropped on the window): nothing.
 */
export function decideNavigation({ from, to, server, child = false }: NavigationInput): Decision {
  const target = pageKind(to, server);
  const source = pageKind(from, server);
  switch (target) {
    case "server":
      return allow;
    case "launcher":
      return source === "launcher" ? allow : deny;
    case "web":
      if (source === "web" && !child) return loopbackRefused(to, server) ? deny : allow;
      return external(to);
    case "mail":
      return external(to);
    default:
      return deny;
  }
}

/**
 * A redirect answered by a server during a main-frame navigation (an HTTP 3xx). Any http(s) address is allowed: the
 * server sending the window to its identity provider is how single sign-on starts, and the app can't know the
 * provider's address in advance (it depends on the server's settings and version). The server is the one the person
 * chose to trust with their notes. Redirects to the picker, to non-web schemes, and to this computer when the server is
 * elsewhere (`isLoopbackUrl`) are refused.
 */
export function decideRedirect({ to, server }: Pick<NavigationInput, "to" | "server">): Decision {
  const target = pageKind(to, server);
  if (target === "server") return allow;
  return target === "web" && !loopbackRefused(to, server) ? allow : deny;
}

/**
 * Whether `url` is an http(s) address of this computer: `localhost` and its subdomains, 127.0.0.0/8, 0.0.0.0, [::1],
 * [::] and IPv4-mapped or IPv4-compatible 127.x.x.x. The URL parser has already turned the odd spellings into these
 * (`127.1`, `0x7f.1`, `2130706433`, `[0:0:0:0:0:0:0:1]`, `[::ffff:127.0.0.1]`, trailing dots).
 */
export function isLoopbackUrl(url: string): boolean {
  let host: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === "0.0.0.0") return true;
  if (!host.startsWith("[")) return false;
  const v6 = host.slice(1, -1);
  return v6 === "::1" || v6 === "::" || v6 === "::ffff:0:0" || /^::(ffff:)?7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(v6);
}

/** This computer, asked for while the server is elsewhere. A server on this computer (development) keeps it all. */
function loopbackRefused(to: string, server: string | null): boolean {
  return isLoopbackUrl(to) && !(server !== null && isLoopbackUrl(server));
}

/** Windows the pages may have open at once besides the main window: beyond this, a page asking for another gets none. */
export const MAX_CHILD_WINDOWS = 20;

export interface NewWindowInput {
  /** The URL of the page in the window that asks for the new window (its main frame). */
  opener: string;
  /**
   * The URL of the frame that asks, when Electron knows it (the request's referrer): an embed in a note (a video, a
   * CodePen) is a frame of another site inside the server's page. Empty when the frame sends no referrer: the
   * server's pages send none to other sites (`Referrer-Policy: same-origin`).
   */
  frame?: string;
  /** What it wants to open. */
  url: string;
  server: string | null;
  /** How many windows the pages have open now (`MAX_CHILD_WINDOWS`). */
  children?: number;
}

/**
 * `window.open` and links with `target="_blank"`.
 *
 * - Another site, or mailto: to the browser or the mail app, like every external link of a note (`externalGate`
 *   limits how often).
 * - A page of the connected server, asked for by the server's own pages: a new app window in the same session, so
 *   that it is signed in. The web app opens these as new tabs: "Open in new tab" for a page or a row, attachments and
 *   PDFs (also to print the original), the licence texts. The system browser would show them signed out.
 *   - Asked for by a frame of another site inside the server's page (an embed): nothing. Only the server's own
 *     pages open app windows.
 *   - Asked for by another site in the window (an identity provider): to the browser.
 *   - With `MAX_CHILD_WINDOWS` open already: nothing.
 *   - The start of a single sign-on (`/api/auth/sso/start`): to the browser. That is the administrators' "Try signing
 *     in", which tests the settings in a real browser and leaves the app's own session as it is.
 * - Anything else is refused: `about:blank` (the Nextcloud plugin then falls back to opening its address, which goes
 *   to the browser), blob:, data:, file:, javascript:, and anything the picker asks for.
 */
export function decideNewWindow({ opener, frame, url, server, children = 0 }: NewWindowInput): Decision {
  const source = pageKind(opener, server);
  if (source === "launcher" || source === "other" || source === "mail") return deny;
  const target = pageKind(url, server);
  if (target === "server") {
    if (source !== "server") return external(url);
    if (frame && pageKind(frame, server) !== "server") return deny;
    if (isSsoStart(url)) return external(url);
    return children < MAX_CHILD_WINDOWS ? { action: "child" } : deny;
  }
  if (target === "web" || target === "mail") return isExternalUrl(url) ? external(url) : deny;
  return deny;
}

function isSsoStart(url: string): boolean {
  try {
    return decodeURIComponent(new URL(url).pathname).replace(/\/+$/, "") === "/api/auth/sso/start";
  } catch {
    return false;
  }
}

/** Within this time of going back to the server's start page, a second refusal sends the window to the picker. */
export const RECOVERY_INTERVAL_MS = 10_000;

/**
 * Where the main window goes after refusing to leave for this computer while it isn't on the server's pages (an
 * identity provider's page that sends it there would otherwise stay up with nowhere to go): the server's start page,
 * or the picker when that happened moments ago already (a server whose start page sends it there).
 */
export function recoveryGate(intervalMs = RECOVERY_INTERVAL_MS): (now: number) => "server" | "picker" {
  let last = -Infinity;
  return (now) => {
    if (now - last < intervalMs) return "picker";
    last = now;
    return "server";
  };
}

/** The least time between two links a page hands to the system. */
export const EXTERNAL_INTERVAL_MS = 1000;

/**
 * Whether a link a page asks for (a click, `window.open`) may go to the browser or the mail app now: only while the
 * page's window has the focus, and at most once per `EXTERNAL_INTERVAL_MS`. `window.open` needs no click in Electron,
 * so without this an embed in a shared note could open tab after tab, or compose window after compose window, on
 * the computer of everyone who views it. One gate is shared by every window (`window/policies.ts`).
 */
export function externalGate(intervalMs = EXTERNAL_INTERVAL_MS): (focused: boolean, now: number) => boolean {
  let last = -Infinity;
  return (focused, now) => {
    if (!focused || now - last < intervalMs) return false;
    last = now;
    return true;
  };
}

/** Electron's network error codes (net_error_list.h) as the picker's words for why a server couldn't be opened. */
export function loadFailureCode(errorCode: number): "tls" | "timeout" | "unreachable" {
  // -200 to -299: certificate errors. Never bypassed: the person sees why instead.
  if (errorCode <= -200 && errorCode > -300) return "tls";
  // ERR_TIMED_OUT, ERR_CONNECTION_TIMED_OUT.
  if (errorCode === -7 || errorCode === -118) return "timeout";
  return "unreachable";
}

/** ERR_ABORTED: a navigation replaced by another, or turned into a download. Not a failure to report. */
export const LOAD_ABORTED = -3;
