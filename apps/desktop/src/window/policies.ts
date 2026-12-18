// Wires the decisions of `security/navigation.ts` to a window's page, and the right-click menu. Applied to the main
// window and to every window the server's pages open, and to the windows those open in turn. The right-click menu's
// "Open link" is the person's own choice and skips the gate for links that pages hand to the system.

import type { BrowserWindow, BrowserWindowConstructorOptions } from "electron";

import type { MainStrings } from "../i18n/main.js";
import { pageKind, windowTitle } from "../origins.js";
import { decideNavigation, decideNewWindow, decideRedirect, externalGate, isLoopbackUrl } from "../security/navigation.js";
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
  /**
   * The main window only: it refused to go to this computer (`isLoopbackUrl`) while it wasn't on the server's pages,
   * so it must go somewhere else rather than stay where it can't go on (`recoveryGate`).
   */
  onLoopbackRefused?(url: string): void;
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

/** What every window of one app run shares: the gate for links handed to the system, and the windows pages opened. */
export interface PolicyContext {
  mayOpenExternal: (focused: boolean, now: number) => boolean;
  children: Set<BrowserWindow>;
}

const appContext: PolicyContext = { mayOpenExternal: externalGate(), children: new Set() };

export function applyWebPolicies(win: BrowserWindow, deps: WebPolicyDeps, context: PolicyContext = appContext, child = false): void {
  const contents = win.webContents;
  const fromPage = (url: string) => {
    if (context.mayOpenExternal(win.isFocused(), Date.now())) deps.openExternal(url);
  };

  // A page that cancels "beforeunload" (Chromium honours it after a single click on the page) would otherwise stop
  // the window from closing, the app from quitting, and Switch Server or the return to the picker from loading. The
  // web app has no such handler; nothing a page or an embed in a note says may keep the app.
  contents.on("will-prevent-unload", (event) => event.preventDefault());

  const refused = (url: string) => {
    if (child || !deps.onLoopbackRefused || !isLoopbackUrl(url) || pageKind(contents.getURL(), deps.serverOrigin()) === "server") return;
    deps.onLoopbackRefused(url);
  };

  contents.on("will-navigate", (event) => {
    const decision = decideNavigation({ from: contents.getURL(), to: event.url, server: deps.serverOrigin(), child });
    if (decision.action === "allow") return;
    event.preventDefault();
    if (decision.action === "external") fromPage(decision.url);
    else refused(event.url);
  });

  contents.on("will-redirect", (event) => {
    if (!event.isMainFrame) return;
    if (decideRedirect({ to: event.url, server: deps.serverOrigin() }).action === "allow") return;
    event.preventDefault();
    refused(event.url);
  });

  contents.setWindowOpenHandler(({ url, referrer }) => {
    const decision = decideNewWindow({
      opener: contents.getURL(),
      frame: referrer.url,
      url,
      server: deps.serverOrigin(),
      children: context.children.size,
    });
    if (decision.action === "child") return { action: "allow", overrideBrowserWindowOptions: childWindowOptions(win) };
    if (decision.action === "external") fromPage(decision.url);
    return { action: "deny" };
  });

  contents.on("did-create-window", (created) => {
    context.children.add(created);
    created.once("closed", () => context.children.delete(created));
    applyWebPolicies(created, deps, context, true);
  });

  // The main window sets its own title (`mainWindow.ts`). A window a page opened shows the page's title on the
  // server's pages, and the address on any other site: a page of another site could otherwise title itself as the
  // server ("Sign in to Nibloft") in a window without an address bar.
  if (child) {
    win.on("page-title-updated", (event) => {
      if (pageKind(contents.getURL(), deps.serverOrigin()) !== "server") event.preventDefault();
    });
    contents.on("did-navigate", (_event, url) => {
      if (pageKind(url, deps.serverOrigin()) !== "server") win.setTitle(windowTitle(url, deps.serverOrigin(), null));
    });
  }

  installContextMenu(win, contents, deps.strings, deps.isDev, { openExternal: deps.openExternal, copyText: deps.copyText });
}
