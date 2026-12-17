// Whether this copy of the app updates itself, only tells about new versions ("manual"), or does nothing about updates
// ("disabled"), and why. Pure: `index.ts` reads the files and the environment and passes them in.

import type { DesktopUpdateChannel } from "@nibloft/shared/desktop";

/** Where Nibloft's releases are published; also the `publish` settings electron-builder writes into `app-update.yml`. */
export const RELEASES_REPO = { owner: "tinkerlyn", repo: "nibloft" } as const;

/** A beta version is offered the next beta or stable version; a stable one, stable versions only. */
export function channelOf(version: string): DesktopUpdateChannel {
  return version.includes("-") ? "beta" : "latest";
}

/** The GitHub release page of a version, where a copy that can't update itself sends people for the installer. */
export function releasePageUrl(version: string): string {
  return `https://github.com/${RELEASES_REPO.owner}/${RELEASES_REPO.repo}/releases/tag/v${version}`;
}

export type DisabledReason = "development" | "turned-off" | "no-feed" | "linux-package";

/**
 * - `auto`: checks, downloads in the background, installs when the person restarts.
 * - `manual`: checks, and points at the release page when there is a new version; never downloads.
 */
export type UpdateMode = { mode: "auto" } | { mode: "manual" } | { mode: "disabled"; reason: DisabledReason };

/**
 * How the app was installed on Linux. electron-updater's own pick (`autoUpdater`) prefers the `package-type` file to
 * `APPIMAGE`, but electron-builder writes that file into the folder every Linux target is made from, so an AppImage
 * built after the deb would carry "deb" too: `APPIMAGE`, set by the AppImage runtime itself, is the reliable sign.
 */
export type LinuxInstall = "appimage" | "deb" | "other";

export function linuxInstall(appImage: string | undefined, packageType: string | null): LinuxInstall {
  if (appImage) return "appimage";
  return packageType?.trim() === "deb" ? "deb" : "other";
}

/** `build-info.json`, written by the packaging next to the app's `package.json`. Anything unreadable means unsigned. */
export function parseBuildInfo(raw: string | null): { signed: boolean } {
  if (raw === null) return { signed: false };
  try {
    const parsed = JSON.parse(raw) as { signed?: unknown } | null;
    return { signed: parsed?.signed === true };
  } catch {
    return { signed: false };
  }
}

export interface ModeInput {
  isPackaged: boolean;
  platform: "darwin" | "win32" | "linux";
  /** `NIBLOFT_DISABLE_AUTO_UPDATE`. */
  disabledByEnv: boolean;
  /** An unpackaged run asked to update anyway (`NIBLOFT_DESKTOP_DEV_UPDATES` with a feed URL, see `index.ts`). */
  devOverride: boolean;
  /** `app-update.yml` is in the app's resources (or the development override brings its own). */
  hasFeed: boolean;
  /** macOS: the build is signed, so Squirrel.Mac can install the update. */
  signed: boolean;
  linux: LinuxInstall;
}

/** The rules, in this order: development, the environment switch, the feed, then what the platform allows. */
export function decideMode(input: ModeInput): UpdateMode {
  if (!input.isPackaged && !input.devOverride) return { mode: "disabled", reason: "development" };
  if (input.disabledByEnv) return { mode: "disabled", reason: "turned-off" };
  if (!input.hasFeed) return { mode: "disabled", reason: "no-feed" };
  // Squirrel.Mac only installs an update signed like the running app: an unsigned build can't replace itself.
  if (input.platform === "darwin") return input.signed ? { mode: "auto" } : { mode: "manual" };
  if (input.platform === "linux") {
    // A deb would need a password prompt and dpkg run as root: the system's package tools do it better.
    if (input.linux === "appimage") return { mode: "auto" };
    return input.linux === "deb" ? { mode: "manual" } : { mode: "disabled", reason: "linux-package" };
  }
  // Windows: the per-user NSIS installer replaces itself, signed or not.
  return { mode: "auto" };
}

/** `NIBLOFT_DISABLE_AUTO_UPDATE=1` (or "true"): the usual way to say yes in an environment variable. */
export function envFlag(value: string | undefined): boolean {
  return value !== undefined && /^(1|true|yes|on)$/i.test(value.trim());
}

/** Hosts that are this computer: a feed there (`scripts/mock-update-server.mjs`) may use plain http. */
function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * `NIBLOFT_DESKTOP_UPDATE_URL`, if it is an address the app may take updates from. An installed app takes only
 * https, or http on this computer: an unsigned Windows build checks nothing but the manifest's checksum, so a plain
 * http feed on the network would let anyone on the way hand it an installer. A development run takes any http(s).
 */
export function feedUrlFromEnv(value: string | undefined, isPackaged: boolean): { url: string | null; refused: boolean } {
  if (!value?.trim()) return { url: null, refused: false };
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return { url: null, refused: true };
  }
  const ok = url.protocol === "https:" || (url.protocol === "http:" && (!isPackaged || isLoopback(url.hostname)));
  return ok ? { url: url.href, refused: false } : { url: null, refused: true };
}

/** Removes the `user:password@` part of every address in a log line: a mirror's address may carry a password. */
export function withoutCredentials(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@"'<>]*@/gi, "$1");
}
