// electron-updater (6.8), set up the way Nibloft uses it, behind the few calls `controller.ts` needs. Everything here
// follows what that version's source does, not its documentation:
//
// - The updater class is picked here rather than taken from its `autoUpdater`, which reads the `package-type` file
//   before `APPIMAGE` (see `policy.ts`).
// - `autoDownload`, `autoInstallOnAppQuit` and `allowDowngrade` are off: the app downloads after its own checks, and
//   installs only when the person restarts. `channel` is never set: its setter would turn `allowDowngrade` back on, and
//   the GitHub provider already picks releases from the app's own version (`allowPrerelease`, true for a beta version).
// - macOS: with `autoInstallOnAppQuit` off, `MacUpdater` doesn't hand the downloaded zip to Squirrel.Mac when the
//   download ends; its `quitAndInstall` does, then waits for Squirrel to fetch, unzip and verify it, and only then quits.
//   A failure there (an unsigned or differently signed update) is only an "error" event, and the app simply doesn't
//   quit. So `prepareInstall` does that step first and waits for its outcome, with a time limit, as T3 Code does: the
//   person gets an answer either way, and windows are only closed once the update is staged.
// - `quitAndInstall(isSilent = true, isForceRunAfter = true)`: on Windows the installer runs without its wizard and
//   starts the app again; on Linux the AppImage is replaced and started again; macOS ignores both (Squirrel relaunches).

import fs from "node:fs";
import path from "node:path";

import { autoUpdater as nativeUpdater } from "electron";
import { AppImageUpdater, DebUpdater, MacUpdater, NsisUpdater, type AppUpdater } from "electron-updater";

import type { Logger } from "../app/log.js";
import { describeError } from "./errors.js";
import { withoutCredentials, type LinuxInstall } from "./policy.js";

/** The updater as `controller.ts` sees it, so that it can be tested with a fake one. */
export interface UpdaterPort {
  /** Null when electron-updater considers itself inactive (it shouldn't, after `policy.ts`). */
  check(): Promise<{ isUpdateAvailable: boolean; version: string } | null>;
  download(): Promise<void>;
  /** Resolves once the downloaded version can be installed by `quitAndInstall` (macOS: staged by Squirrel.Mac). */
  prepareInstall(): Promise<void>;
  /** Starts the quit; resolves when the app is quitting for the update, rejects if it doesn't. */
  quitAndInstall(): Promise<void>;
  onProgress(listener: (percent: number) => void): void;
  onDownloaded(listener: (version: string) => void): void;
}

export const MAC_STAGING_TIMEOUT_MS = 60_000;
export const QUIT_TIMEOUT_MS = 30_000;

export interface UpdaterOptions {
  platform: "darwin" | "win32" | "linux";
  linux: LinuxInstall;
  allowPrerelease: boolean;
  log: Logger;
  /** `NIBLOFT_DESKTOP_UPDATE_URL`: a generic feed (a folder of manifests and files) in place of GitHub. */
  feedUrl: string | null;
  /** Development override: the config file to use in place of the packaged app's `app-update.yml`. */
  devConfigFile: string | null;
}

/** The `app-update.yml` of an unpackaged run: the generic feed, and a cache folder of its own. */
export function devUpdateConfig(feedUrl: string): string {
  return `provider: generic\nurl: ${JSON.stringify(feedUrl)}\nupdaterCacheDirName: nibloft-dev-updater\n`;
}

function createUpdater(options: UpdaterOptions): AppUpdater {
  const { platform, linux, log } = options;
  // A deb install only checks (manual mode): `DebUpdater` never gets to download or run dpkg.
  const updater =
    platform === "darwin" ? new MacUpdater() : platform === "win32" ? new NsisUpdater() : linux === "deb" ? new DebUpdater() : new AppImageUpdater();
  // Its messages can come with a stack and the server's response headers: the first line says what happened. An
  // address may carry a mirror's password ("Download block maps (old: "<url>"…").
  const line = (m: unknown) => `updater: ${withoutCredentials(String(m).split("\n")[0].slice(0, 500))}`;
  updater.logger = { info: (m: unknown) => log.info(line(m)), warn: (m: unknown) => log.warn(line(m)), error: (m: unknown) => log.error(line(m)) };
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.allowPrerelease = options.allowPrerelease;
  updater.allowDowngrade = false;

  if (options.devConfigFile && options.feedUrl) {
    fs.mkdirSync(path.dirname(options.devConfigFile), { recursive: true });
    fs.writeFileSync(options.devConfigFile, devUpdateConfig(options.feedUrl));
    updater.forceDevUpdateConfig = true;
    updater.updateConfigPath = options.devConfigFile;
  } else if (options.feedUrl) {
    // The packaged `app-update.yml` is still read for the cache folder and, on Windows, the publisher to check.
    updater.setFeedURL({ provider: "generic", url: options.feedUrl });
  }
  return updater;
}

/** Only called when updates are on (`policy.ts`): a development run without the override never makes an updater. */
export function createUpdaterPort(options: UpdaterOptions): UpdaterPort {
  const updater = createUpdater(options);
  const { log } = options;

  // electron-updater logs every "error" event itself, as an ERROR line with the stack (AppUpdater's constructor). The
  // errors of a check, a download or an install also reject the promise the controller waits for, which logs one line
  // with their kind: a repository still private is one quiet line an hour. Only the others (an installer that fails
  // once the quit has begun) are logged here.
  let busy = 0;
  updater.removeAllListeners("error");
  updater.on("error", (error: unknown) => {
    if (busy === 0) log.error(`updater: ${describeError(error)}`);
  });
  const track = async <T>(work: () => Promise<T>): Promise<T> => {
    busy++;
    try {
      return await work();
    } finally {
      busy--;
    }
  };

  // macOS: whether Squirrel.Mac has staged the zip downloaded last. A new download needs staging again.
  let staged = false;
  updater.on("update-downloaded", () => {
    staged = false;
  });

  return {
    async check() {
      const result = await track(() => updater.checkForUpdates());
      return result ? { isUpdateAvailable: result.isUpdateAvailable, version: result.updateInfo.version } : null;
    },
    async download() {
      await track(() => updater.downloadUpdate());
    },
    async prepareInstall() {
      if (options.platform !== "darwin" || staged) return;
      await track(
        () =>
          new Promise<void>((resolve, reject) => {
            const cleanup = () => {
              clearTimeout(timer);
              nativeUpdater.removeListener("update-downloaded", ready);
              nativeUpdater.removeListener("update-not-available", unavailable);
              nativeUpdater.removeListener("error", fail);
            };
            const ready = () => {
              cleanup();
              staged = true;
              resolve();
            };
            const fail = (error: unknown) => {
              cleanup();
              reject(error instanceof Error ? error : new Error(String(error)));
            };
            const unavailable = () => fail(new Error("Squirrel.Mac found no update to stage"));
            const timer = setTimeout(() => fail(new Error("Timed out waiting for Squirrel.Mac to stage the update")), MAC_STAGING_TIMEOUT_MS);
            nativeUpdater.once("update-downloaded", ready);
            nativeUpdater.once("update-not-available", unavailable);
            nativeUpdater.once("error", fail);
            // Fetches the zip from MacUpdater's local server, unzips it and checks its signature against the app's.
            log.info("handing the update to Squirrel.Mac");
            try {
              nativeUpdater.checkForUpdates();
            } catch (error) {
              fail(error);
            }
          }),
      );
    },
    async quitAndInstall() {
      await track(
        () =>
          new Promise<void>((resolve, reject) => {
            const cleanup = () => {
              clearTimeout(timer);
              nativeUpdater.removeListener("before-quit-for-update", quitting);
              updater.removeListener("error", fail);
            };
            const quitting = () => {
              cleanup();
              resolve();
            };
            const fail = (error: unknown) => {
              cleanup();
              reject(error instanceof Error ? error : new Error(String(error)));
            };
            // `BaseUpdater.install` reports a failure as an "error" event and doesn't quit; macOS emits the event itself.
            const timer = setTimeout(() => fail(new Error("The app did not quit to install the update")), QUIT_TIMEOUT_MS);
            nativeUpdater.once("before-quit-for-update", quitting);
            updater.once("error", fail);
            try {
              updater.quitAndInstall(true, true);
            } catch (error) {
              fail(error);
            }
          }),
      );
    },
    onProgress(listener) {
      updater.on("download-progress", (progress: { percent: number }) => listener(progress.percent));
    },
    onDownloaded(listener) {
      updater.on("update-downloaded", (info: { version: string }) => listener(info.version));
    },
  };
}
