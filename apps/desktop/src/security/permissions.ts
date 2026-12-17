// Which web permissions pages get. Electron grants every permission by default; the app grants only what the web app
// uses, only to the connected server, and nothing to anyone else (identity providers, embeds, the picker).

export interface PermissionInput {
  /** Electron's name for the permission ("notifications", "media", "openExternal"…). */
  permission: string;
  /** Origin of the frame that asks (an embedded video's own origin, for instance). */
  requestingOrigin: string | null;
  /** Origin of the top-level page, null when unknown (a service worker has no page). */
  topOrigin: string | null;
  /** Whether the request comes from the top-level page rather than a frame inside it. */
  isMainFrame: boolean;
  /** Origin of the connected server, null while the picker shows. */
  server: string | null;
}

/**
 * - `notifications`: reminders and the timer widget's alerts. Asked by the server's pages and its service worker, which
 *   has no top-level page (hence the requesting origin rather than the page's).
 * - `clipboard-sanitized-write`: "Copy" buttons (`navigator.clipboard.writeText`).
 * - `fullscreen`: videos embedded in a page ask from their own origin (YouTube, PeerTube…), inside a server page.
 * - `geolocation`: "Locate me" in the Map plugin that ships with the server, from the server's own page only.
 *
 * Refused: camera and microphone (nothing in the web app records), reading the clipboard (pasting goes through the
 * keyboard and the menus, not this API), MIDI, HID, serial, USB, pointer and keyboard lock, window management, storage
 * access for embeds, and `openExternal`, which Chromium asks before handing a link to another app: links leave the app
 * through `shell.openExternal` only, for http(s) and mailto (see `navigation.ts`).
 */
export function decidePermission({ permission, requestingOrigin, topOrigin, isMainFrame, server }: PermissionInput): boolean {
  if (server === null) return false;
  switch (permission) {
    case "notifications":
    case "clipboard-sanitized-write":
      return requestingOrigin === server && (topOrigin === null || topOrigin === server);
    case "fullscreen":
      return topOrigin === server;
    case "geolocation":
      return isMainFrame && requestingOrigin === server && topOrigin === server;
    default:
      return false;
  }
}
