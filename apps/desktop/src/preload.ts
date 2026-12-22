// Runs before every page of the main window, in a sandbox, isolated from the page's own scripts. It exposes nothing
// unless the main process says the page is the picker or a page of the connected server: an identity provider's page,
// or any other site the window passes through during sign-in, gets no bridge. The main process checks every call again.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

import type { DesktopUpdateState, NibloftDesktopBridge } from "@nibloft/shared/desktop";

import { IPC, type BridgeInfo } from "./ipc/channels.js";

const info = ipcRenderer.sendSync(IPC.bridgeInfo) as BridgeInfo | null;

if (info) {
  // The main process shows a native notice for a ready update only when no page listens: it is told the count here,
  // and forgets it when the window loads another page (the listeners die with their page).
  let listeners = 0;
  const desktop: NibloftDesktopBridge = {
    platform: info.platform,
    appVersion: info.appVersion,
    externalAccountManagement: info.externalAccountManagement,
    getUpdateState: () => ipcRenderer.invoke(IPC.updateGetState),
    onUpdateState(listener) {
      const forward = (_event: IpcRendererEvent, state: DesktopUpdateState) => listener(state);
      ipcRenderer.on(IPC.updateState, forward);
      ipcRenderer.send(IPC.updateListeners, ++listeners);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        ipcRenderer.removeListener(IPC.updateState, forward);
        ipcRenderer.send(IPC.updateListeners, --listeners);
      };
    },
    checkForUpdate: () => ipcRenderer.invoke(IPC.updateCheck),
    downloadUpdate: () => ipcRenderer.invoke(IPC.updateDownload),
    installUpdate: () => ipcRenderer.invoke(IPC.updateInstall),
  };
  if (info.kind === "server") {
    // Only while the page handles a click or a key press of the person (transient user activation, which a page can't
    // fake and which this isolated world reads from the frame itself): a page can't open the browser on its own, e.g.
    // right after a sign-in brought the window to the front.
    desktop.signInWithBrowser = (opts) =>
      navigator.userActivation?.isActive
        ? ipcRenderer.invoke(IPC.signInBrowser, { next: typeof opts?.next === "string" ? opts.next : undefined })
        : Promise.resolve({ ok: false, code: "busy" });
    desktop.cancelBrowserSignIn = () => ipcRenderer.send(IPC.signInCancel);
  }
  contextBridge.exposeInMainWorld("nibloftDesktop", desktop);

  if (info.kind === "launcher") {
    contextBridge.exposeInMainWorld("nibloftLauncher", {
      state: () => ipcRenderer.invoke(IPC.launcherState),
      check: (url: string) => ipcRenderer.invoke(IPC.launcherCheck, url),
      add: (url: string, name: string) => ipcRenderer.invoke(IPC.launcherAdd, url, name),
      update: (id: string, url: string, name: string) => ipcRenderer.invoke(IPC.launcherUpdate, id, url, name),
      remove: (id: string) => ipcRenderer.invoke(IPC.launcherRemove, id),
      open: (id: string) => ipcRenderer.invoke(IPC.launcherOpen, id),
    });
  }
}
