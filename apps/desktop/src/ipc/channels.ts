// IPC channel names, shared by the main process and the preload.

export const IPC = {
  /** Sync, asked by the preload on every page load: which bridge the page gets, if any. */
  bridgeInfo: "desktop:bridge-info",

  // `window.nibloftDesktop`: the server's pages and the picker.
  updateGetState: "desktop:update-get-state",
  updateCheck: "desktop:update-check",
  updateDownload: "desktop:update-download",
  updateInstall: "desktop:update-install",
  /** From the main process to the page, with every change of the update state. */
  updateState: "desktop:update-state",
  /** From the page: how many `onUpdateState` listeners it has now (`updates/prompt.ts`). */
  updateListeners: "desktop:update-listeners",

  // `window.nibloftDesktop`, the server's pages only: the sign-in through the system browser (`signin/`).
  signInBrowser: "desktop:sign-in-browser",
  signInCancel: "desktop:sign-in-cancel",

  // `window.nibloftLauncher`: the picker only.
  launcherState: "launcher:state",
  launcherCheck: "launcher:check",
  launcherAdd: "launcher:add",
  launcherUpdate: "launcher:update",
  launcherRemove: "launcher:remove",
  launcherOpen: "launcher:open",
} as const;

/** What the preload learns about the page it runs in. Null: no bridge at all. */
export interface BridgeInfo {
  kind: "launcher" | "server";
  platform: "darwin" | "win32" | "linux";
  appVersion: string;
  externalAccountManagement?: true;
}
