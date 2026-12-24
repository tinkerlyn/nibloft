// The main process's side of the bridges. Every call is checked by `guard.ts` before it does anything, and its
// arguments are checked here: the picker is the app's own page, but it is still a web page.

import { ipcMain, type WebContents } from "electron";

import type { Shell } from "../app/shell.js";
import { setPageListeners, updateIpcHandlers } from "../updates/index.js";
import { IPC, type BridgeInfo } from "./channels.js";
import { isAllowedSender, trustedSenderKind, type TrustedKind } from "./guard.js";

export interface IpcDeps {
  shell: Shell;
  /** The main window's page, null when it is closed. */
  mainContents(): WebContents | null;
  platform: BridgeInfo["platform"];
  appVersion: string;
  directDistribution: boolean;
  /** The sign-in through the system browser (`signin/ipc.ts`): start checks its argument, the focus and the pace. */
  signIn: { start(options: unknown): Promise<unknown>; cancel(): void };
}

function text(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length > max) throw new Error("Invalid argument");
  return value;
}

export function registerIpc({ shell, mainContents, platform, appVersion, directDistribution, signIn }: IpcDeps): void {
  const serverOrigin = () => shell.server?.url ?? null;

  // Asked synchronously by the preload of every page: the answer decides whether the page gets a bridge at all.
  ipcMain.on(IPC.bridgeInfo, (event) => {
    const kind = trustedSenderKind(event, mainContents(), serverOrigin());
    const externalAccountManagement = kind === "server" && directDistribution ? true : undefined;
    event.returnValue = kind ? ({ kind, platform, appVersion, externalAccountManagement } satisfies BridgeInfo) : null;
  });

  const handle = (channel: string, allowed: readonly TrustedKind[], handler: (...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!isAllowedSender(event, mainContents(), serverOrigin(), allowed)) throw new Error(`Refused ${channel}`);
      return handler(...args);
    });
  };

  const launcher = ["launcher"] as const;
  handle(IPC.launcherState, launcher, () => shell.launcherState());
  handle(IPC.launcherCheck, launcher, (url) => shell.check(text(url, 2048)));
  handle(IPC.launcherAdd, launcher, (url, name) => shell.add(text(url, 2048), text(name, 200)));
  handle(IPC.launcherUpdate, launcher, (id, url, name) => shell.update(text(id, 100), text(url, 2048), text(name, 200)));
  handle(IPC.launcherRemove, launcher, (id) => shell.remove(text(id, 100)));
  handle(IPC.launcherOpen, launcher, (id) => (shell.openServer(text(id, 100)) ? { ok: true } : { ok: false, code: "unknown" }));

  const pages = ["launcher", "server"] as const;
  for (const [channel, handler] of Object.entries(updateIpcHandlers)) handle(channel, pages, handler);

  // Only the connected server's pages sign in: never the picker, an identity provider's page or a child window.
  const server = ["server"] as const;
  handle(IPC.signInBrowser, server, (options) => signIn.start(options));
  ipcMain.on(IPC.signInCancel, (event) => {
    if (isAllowedSender(event, mainContents(), serverOrigin(), server)) signIn.cancel();
  });

  // Fire and forget, from the page in the main window only: a child window or a frame says nothing about what it shows.
  ipcMain.on(IPC.updateListeners, (event, count: unknown) => {
    if (!isAllowedSender(event, mainContents(), serverOrigin(), pages)) return;
    if (typeof count === "number" && Number.isInteger(count) && count >= 0 && count < 10_000) setPageListeners(count);
  });
}
