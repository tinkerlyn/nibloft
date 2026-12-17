// Wires the decisions of `security/navigation.ts` to a window's page, and the right-click menu. Applied to the main
// window and to every window the server's pages open, and to the windows those open in turn.

import type { BrowserWindow, BrowserWindowConstructorOptions } from "electron";

import type { MainStrings } from "../i18n/main.js";
import { decideNavigation, decideNewWindow, decideRedirect } from "../security/navigation.js";
import { installContextMenu } from "./contextMenu.js";
import { MIN_SIZE } from "./state.js";

export interface WebPolicyDeps {
  /** Origin of the connected server, null while the picker shows. */
  serverOrigin(): string | null;
  /** Hands an http(s) or mailto link to the system. */
  openExternal(url: string): void;
  copyText(text: string): void;
  strings: MainStrings;
  isDev: boolean;
}

/** A window for a page of the server that a page opened ("Open in new tab", an attachment): same session, no bridge. */
function childWindowOptions(parent: BrowserWindow): BrowserWindowConstructorOptions {
  const [width, height] = parent.getSize();
  const [x, y] = parent.getPosition();
  return {
    // A little below and to the right of its parent, like a new browser window, rather than exactly over it.
    x: x + 30,
    y: y + 30,
    width,
    height,
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    backgroundColor: parent.getBackgroundColor(),
    // No preload: Electron passes a child window only its parent's security settings, set again here to be explicit.
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, spellcheck: true },
  };
}

export function applyWebPolicies(win: BrowserWindow, deps: WebPolicyDeps): void {
  const contents = win.webContents;

  contents.on("will-navigate", (event) => {
    const decision = decideNavigation({ from: contents.getURL(), to: event.url, server: deps.serverOrigin() });
    if (decision.action === "allow") return;
    event.preventDefault();
    if (decision.action === "external") deps.openExternal(decision.url);
  });

  contents.on("will-redirect", (event) => {
    if (!event.isMainFrame) return;
    if (decideRedirect({ to: event.url, server: deps.serverOrigin() }).action !== "allow") event.preventDefault();
  });

  contents.setWindowOpenHandler(({ url }) => {
    const decision = decideNewWindow({ opener: contents.getURL(), url, server: deps.serverOrigin() });
    if (decision.action === "child") return { action: "allow", overrideBrowserWindowOptions: childWindowOptions(win) };
    if (decision.action === "external") deps.openExternal(decision.url);
    return { action: "deny" };
  });

  contents.on("did-create-window", (child) => applyWebPolicies(child, deps));

  installContextMenu(win, contents, deps.strings, deps.isDev, { openExternal: deps.openExternal, copyText: deps.copyText });
}
