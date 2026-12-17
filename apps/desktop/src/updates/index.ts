// The app's own updates. Everything else in the shell goes through these functions: the menu's "Check for Updates…",
// the bridge's update calls (`window.nibloftDesktop`, IPC channels `desktop:update-*`), the state sent to pages on
// `desktop:update-state`, and the page changes that decide who tells about a ready update (`prompt.ts`).
//
// How it works: `policy.ts` decides whether this copy updates itself, `scheduler.ts` when it checks, `controller.ts`
// checks, downloads and installs through electron-updater (`updater.ts`), `updateMachine.ts` keeps the state and
// `dialogs.ts` words the native message boxes. What happens is logged to `updates.log` in the app's logs folder.
//
// Test hooks (environment variables; harmless in an installed app, which nobody starts with them by accident):
// - `NIBLOFT_DESKTOP_UPDATE_URL=<url>`: read updates from a generic feed at that address (a folder with
//   `latest-mac.yml`, `latest.yml`, `latest-linux.yml` or `latest-linux-arm64.yml` and the files they list) instead of
//   GitHub: a mirror, or `scripts/mock-update-server.mjs`. In an installed app it changes only where updates come
//   from, and only to an https address or http on this computer (`feedUrlFromEnv`): Squirrel.Mac still checks the
//   update's signature, and Windows its publisher when the app is signed.
// - `NIBLOFT_DESKTOP_DEV_UPDATES=1`, with the URL above: an unpackaged run (`desktop:dev`) checks and downloads
//   too, as an installed app would (it would otherwise say "development copy"). On macOS it behaves like an unsigned
//   build, which only points at the release page ("manual"); `NIBLOFT_DESKTOP_DEV_UPDATES=signed` behaves like a
//   signed one and downloads up to "downloaded". Installing can't work there: Squirrel.Mac refuses an update that
//   isn't signed like the running app, and the state goes back to "downloaded" with a message.
//   Installed apps ignore this variable.
// - `NIBLOFT_DISABLE_AUTO_UPDATE=1` turns updates off.

import fs from "node:fs";
import path from "node:path";

import { app, autoUpdater as nativeUpdater, dialog, powerMonitor, type BrowserWindow } from "electron";

import type { DesktopUpdateState } from "@nibloft/shared/desktop";

import type { Logger } from "../app/log.js";
import type { MainStrings } from "../i18n/main.js";
import { IPC } from "../ipc/channels.js";
import type { PageKind } from "../origins.js";
import { UpdateController } from "./controller.js";
import { installFailedDialog, menuNeedsCheck, updateDialog, type DialogAction, type UpdateDialog } from "./dialogs.js";
import {
  channelOf,
  decideMode,
  envFlag,
  feedUrlFromEnv,
  linuxInstall,
  parseBuildInfo,
  withoutCredentials,
  type LinuxInstall,
  type UpdateMode,
} from "./policy.js";
import { decidePrompt } from "./prompt.js";
import { UpdateScheduler } from "./scheduler.js";
import { createUpdaterPort } from "./updater.js";

export { channelOf } from "./policy.js";

export interface UpdatesConfig {
  appVersion: string;
  isPackaged: boolean;
  /** "Nibloft", or "Nibloft Dev" for a development run. */
  appName: string;
  platform: "darwin" | "win32" | "linux";
  strings: MainStrings;
  log: Logger;
  /** Sends the state to the pages of the main window that have the bridge (the server's, the picker). */
  broadcast(state: DesktopUpdateState): void;
  /** The window that message boxes belong to, if one is open. */
  window(): BrowserWindow | null;
  openExternal(url: string): void;
  /** Closes every window at once, synchronously, when the app quits to install. */
  destroyWindows(): void;
}

let config: UpdatesConfig | null = null;
let controller: UpdateController | null = null;
let scheduler: UpdateScheduler | null = null;

// What the main window shows, for `prompt.ts`.
let page: PageKind | null = null;
let pageSince = 0;
let pageListeners = 0;
/** Versions already shown in a message box this run. */
const shown = new Set<string>();
let dialogOpen = false;
let promptTimer: ReturnType<typeof setTimeout> | undefined;

function readOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function resolveMode(c: UpdatesConfig, feedUrl: string | null): { mode: UpdateMode; linux: LinuxInstall } {
  const env = process.env;
  const dev = env.NIBLOFT_DESKTOP_DEV_UPDATES?.trim().toLowerCase();
  const devOverride = !c.isPackaged && feedUrl !== null && (dev === "signed" || envFlag(dev));
  const linux = linuxInstall(env.APPIMAGE, c.platform === "linux" ? readOrNull(path.join(process.resourcesPath, "package-type")) : null);
  const mode = decideMode({
    isPackaged: c.isPackaged,
    platform: c.platform,
    disabledByEnv: envFlag(env.NIBLOFT_DISABLE_AUTO_UPDATE),
    devOverride,
    hasFeed: c.isPackaged ? fs.existsSync(path.join(process.resourcesPath, "app-update.yml")) : devOverride,
    // Written by the packaging inside the app's archive, next to its package.json.
    signed: parseBuildInfo(readOrNull(path.join(app.getAppPath(), "build-info.json"))).signed || (devOverride && dev === "signed"),
    linux,
  });
  return { mode, linux };
}

export function configureUpdates(c: UpdatesConfig): void {
  config = c;
  const { url: feedUrl, refused } = feedUrlFromEnv(process.env.NIBLOFT_DESKTOP_UPDATE_URL, c.isPackaged);
  if (refused) c.log.warn("NIBLOFT_DESKTOP_UPDATE_URL ignored: an installed app takes only https, or http on this computer");
  const { mode, linux } = resolveMode(c, feedUrl);
  c.log.info(
    `Nibloft ${c.appVersion} (${c.platform}, ${c.isPackaged ? "packaged" : "development"}), channel ${channelOf(c.appVersion)}: ` +
      `updates ${mode.mode}${mode.mode === "disabled" ? ` (${mode.reason})` : ""}${feedUrl ? `, feed ${withoutCredentials(feedUrl)}` : ""}`,
  );

  const updater =
    mode.mode === "disabled"
      ? null
      : createUpdaterPort({
          platform: c.platform,
          linux,
          allowPrerelease: channelOf(c.appVersion) === "beta",
          log: c.log,
          feedUrl,
          devConfigFile: c.isPackaged ? null : path.join(app.getPath("userData"), "dev-app-update.yml"),
        });

  controller = new UpdateController({
    mode,
    appVersion: c.appVersion,
    appName: c.appName,
    strings: c.strings,
    updater,
    log: c.log,
    now: Date.now,
    onState: (state) => {
      c.broadcast(state);
      evaluatePrompt();
    },
  });

  // Electron's own updater says when a quit to install begins (macOS natively, electron-updater on the others).
  nativeUpdater.on("before-quit-for-update", () => {
    c.log.info("quitting to install the update");
    if (controller) controller.quitting = true;
    scheduler?.stop();
    clearTimeout(promptTimer);
    c.destroyWindows();
  });

  if (updater) {
    scheduler = new UpdateScheduler({
      check: () => controller!.check({ userInitiated: false }),
      onResume: (listener) => powerMonitor.on("resume", listener),
    });
    scheduler.start();
    app.on("will-quit", () => scheduler?.stop());
  }
}

export function getUpdateState(): DesktopUpdateState {
  if (!controller) throw new Error("configureUpdates() must run first");
  return controller.state;
}

/** Shows a dialog over the main window if there is one, and answers what its button asks. */
async function show(d: UpdateDialog): Promise<DialogAction> {
  if (!config) return "none";
  dialogOpen = true;
  config.log.info(`dialog: ${d.kind}`);
  try {
    const options = {
      type: d.type,
      title: config.appName,
      message: d.message,
      detail: d.detail,
      buttons: d.buttons.map((b) => b.label),
      defaultId: d.defaultId,
      cancelId: d.buttons.length - 1,
      noLink: true,
    };
    const parent = config.window();
    const { response } = await (parent && !parent.isDestroyed() ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
    return d.buttons[response]?.action ?? "none";
  } finally {
    dialogOpen = false;
  }
}

async function act(action: DialogAction): Promise<void> {
  if (!controller || !config) return;
  if (action === "restart") {
    // The dialog that asked is gone: a failed install says so in one of its own, which can try again.
    if (!(await controller.install()) && controller.state.status === "downloaded" && controller.state.message) {
      await act(await show(installFailedDialog(controller.state, config.strings, config.appName)));
    }
    return;
  }
  const url = controller.state.downloadUrl;
  if (action === "open-download-page" && url) config.openExternal(url);
}

/** "Check for Updates…" in the menu: checks if that can tell something new, then says where things stand. */
export async function checkForUpdatesFromMenu(): Promise<void> {
  if (!controller || !config || dialogOpen) return;
  let found = false;
  if (menuNeedsCheck(controller.state)) {
    const before = controller.state.availableVersion;
    await controller.check({ userInitiated: true });
    const after = controller.state;
    found = (after.status === "available" || after.status === "downloading") && after.availableVersion !== before;
  }
  const state = controller.state;
  const d = updateDialog(state, config.strings, config.appName, found);
  // Once seen here, a version needs no second notice (`prompt.ts`).
  if ((d.kind === "ready" || d.kind === "manual") && state.availableVersion) shown.add(state.availableVersion);
  await act(await show(d));
}

/** The one-time notice of `prompt.ts`, asked again whenever the state, the page or its listeners change. */
function evaluatePrompt(): void {
  clearTimeout(promptTimer);
  promptTimer = undefined;
  if (!controller || !config || dialogOpen || controller.quitting) return;
  const state = controller.state;
  const decision = decidePrompt({ state, page, listeners: pageListeners, pageAgeMs: Date.now() - pageSince, shown });
  if (!decision) return;
  if ("waitMs" in decision) {
    promptTimer = setTimeout(evaluatePrompt, decision.waitMs);
    return;
  }
  shown.add(decision.version);
  void show(updateDialog(state, config.strings, config.appName)).then(act);
}

/** The main window committed to a new page: its listeners are gone with the previous one. */
export function pageChanged(kind: PageKind | null): void {
  page = kind;
  pageSince = Date.now();
  pageListeners = 0;
  evaluatePrompt();
}

/** The page in the main window says how many `onUpdateState` listeners it has (`ipc/register.ts`). */
export function setPageListeners(count: number): void {
  pageListeners = count;
  evaluatePrompt();
}

/** What the bridge's update calls do; `ipc/register.ts` registers them behind the IPC sender checks. */
export const updateIpcHandlers = {
  [IPC.updateGetState]: async (): Promise<DesktopUpdateState> => getUpdateState(),
  [IPC.updateCheck]: async (): Promise<DesktopUpdateState> => {
    await controller?.check({ userInitiated: true });
    return getUpdateState();
  },
  [IPC.updateDownload]: async (): Promise<DesktopUpdateState> => {
    await controller?.download({ userInitiated: true });
    return getUpdateState();
  },
  [IPC.updateInstall]: async (): Promise<void> => {
    // The web app's notice says the restart failed only when this rejects; the state says why.
    if (controller && !(await controller.install())) throw new Error("The update was not installed");
  },
};
