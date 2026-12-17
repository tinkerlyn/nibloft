// The app's own updates. Everything else in the shell goes through these functions: the menu's "Check for Updates…",
// the bridge's update calls (`window.nibloftDesktop`, IPC channels `desktop:update-*`) and the state sent to pages on
// `desktop:update-state`.
//
// This build cannot update itself yet: the state stays "disabled", with a message saying so.
// TODO(updates): check, download and install with electron-updater from the GitHub releases.

import { dialog, type BrowserWindow } from "electron";

import type { DesktopUpdateChannel, DesktopUpdateState } from "@nibloft/shared/desktop";

import { IPC } from "../ipc/channels.js";
import type { MainStrings } from "../i18n/main.js";

export interface UpdatesConfig {
  appVersion: string;
  isPackaged: boolean;
  strings: MainStrings;
  /** Sends the state to the pages of the main window that have the bridge (the server's, the picker). */
  broadcast(state: DesktopUpdateState): void;
  /** The window that message boxes belong to, if one is open. */
  window(): BrowserWindow | null;
}

/** A beta version is offered the next beta or stable version; a stable one, stable versions only. */
export function channelOf(version: string): DesktopUpdateChannel {
  return version.includes("-") ? "beta" : "latest";
}

let config: UpdatesConfig | null = null;
let state: DesktopUpdateState | null = null;

export function configureUpdates(c: UpdatesConfig): void {
  config = c;
  state = {
    status: "disabled",
    channel: channelOf(c.appVersion),
    currentVersion: c.appVersion,
    availableVersion: null,
    downloadPercent: null,
    message: c.strings.updatesUnavailable,
    downloadUrl: null,
    checkedAt: null,
  };
}

export function getUpdateState(): DesktopUpdateState {
  if (!state) throw new Error("configureUpdates() must run first");
  return { ...state };
}

/** "Check for Updates…" in the menu: says where things stand in a native message box. */
export async function checkForUpdatesFromMenu(): Promise<void> {
  if (!config) return;
  const current = getUpdateState();
  const options = {
    type: "info" as const,
    message: config.strings.checkForUpdates.replace(/…$/, ""),
    detail: current.message ?? "",
    buttons: [config.strings.ok],
  };
  const parent = config.window();
  await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
}

/** What the bridge's update calls do; `main.ts` registers them behind the IPC sender checks. */
export const updateIpcHandlers = {
  [IPC.updateGetState]: async (): Promise<DesktopUpdateState> => getUpdateState(),
  [IPC.updateCheck]: async (): Promise<DesktopUpdateState> => getUpdateState(),
  [IPC.updateDownload]: async (): Promise<DesktopUpdateState> => getUpdateState(),
  [IPC.updateInstall]: async (): Promise<void> => {},
};
