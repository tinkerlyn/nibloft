// The app's one main window. It shows the picker, then the chosen server's web app, exactly as a browser tab would,
// with the system's own title bar and frame: the web app comes from servers of any version and leaves no room for
// window controls of its own.

import { BrowserWindow, nativeTheme, screen } from "electron";

import { LAUNCHER_URL, pageKind, type PageKind } from "../origins.js";
import { LOAD_ABORTED, loadFailureCode, recoveryGate } from "../security/navigation.js";
import { applyWebPolicies, type WebPolicyDeps } from "./policies.js";
import { planRecovery } from "./recovery.js";
import { DEFAULT_SIZE, loadWindowState, MIN_SIZE, restorableState, trackWindowState } from "./state.js";

/** Background of the window before its page paints, matching the picker's and the web app's. */
const BACKGROUND = { light: "#ffffff", dark: "#171717" };
/** A slow server shouldn't keep the window invisible: it appears after this even if the page hasn't painted. */
const SHOW_AT_THE_LATEST_MS = 3000;

export interface MainWindowDeps extends WebPolicyDeps {
  preload: string;
  stateFile: string;
  /** After every page the window commits to: the picker, a server page, an identity provider's. */
  onPage(kind: PageKind): void;
  /** The window title for the page at this URL (`windowTitle`). */
  title(url: string): string;
  /** A page of the main frame couldn't load (not when the person or a download cancelled it). */
  onLoadFailed(code: "tls" | "timeout" | "unreachable", url: string): void;
}

/** Saves a main window's position and size at once (`trackWindowState`). */
const saveStateNow = new WeakMap<BrowserWindow, () => void>();

export function createMainWindow(deps: MainWindowDeps): BrowserWindow {
  const saved = restorableState(
    loadWindowState(deps.stateFile),
    screen.getAllDisplays().map((d) => d.bounds),
  );
  const win = new BrowserWindow({
    ...(saved ? { x: saved.x, y: saved.y, width: saved.width, height: saved.height } : DEFAULT_SIZE),
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    show: false,
    title: deps.title(LAUNCHER_URL),
    backgroundColor: nativeTheme.shouldUseDarkColors ? BACKGROUND.dark : BACKGROUND.light,
    webPreferences: {
      preload: deps.preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: true,
    },
  });
  saveStateNow.set(win, trackWindowState(win, deps.stateFile, saved));

  const reveal = () => {
    if (win.isDestroyed() || win.isVisible()) return;
    if (saved?.maximized) win.maximize();
    win.show();
  };
  win.once("ready-to-show", reveal);
  setTimeout(reveal, SHOW_AT_THE_LATEST_MS);

  const recovery = recoveryGate();
  applyWebPolicies(win, {
    ...deps,
    // Not from within Electron's navigation event: a moment later.
    onLoopbackRefused: (url) =>
      setTimeout(() => {
        if (win.isDestroyed()) return;
        const server = deps.serverOrigin();
        if (server && recovery(Date.now()) === "server") win.loadURL(`${server}/`).catch(() => {});
        else deps.onLoadFailed("unreachable", url);
      }, 0),
  });
  const contents = win.webContents;

  // The page's <title> would replace the app's: the window says which server it shows instead.
  win.on("page-title-updated", (event) => event.preventDefault());
  contents.on("did-navigate", (_event, url) => {
    const kind = pageKind(url, deps.serverOrigin());
    win.setTitle(deps.title(url));
    deps.onPage(kind);
  });

  contents.on("did-fail-load", (_event, errorCode, _description, url, isMainFrame) => {
    if (!isMainFrame || errorCode === LOAD_ABORTED || pageKind(url, deps.serverOrigin()) === "launcher") return;
    deps.onLoadFailed(loadFailureCode(errorCode), url);
  });

  let reloads: number[] = [];
  contents.on("render-process-gone", (_event, details) => {
    const plan = planRecovery(details.reason, reloads, Date.now());
    if (!plan.reload) return;
    reloads = plan.reloads;
    setTimeout(() => {
      if (!win.isDestroyed()) contents.reload();
    }, plan.delayMs);
  });

  return win;
}

export function loadLauncher(win: BrowserWindow): void {
  win.loadURL(LAUNCHER_URL).catch(() => {});
}

/**
 * Before a quit that installs an update: every window goes at once, synchronously, while the installer already runs
 * (Windows) or Squirrel waits for the app to end (macOS). Closing them would wait for their pages to unload, even
 * though no page can refuse any more (`policies.ts`). The main window's position is saved first, as a close would.
 */
export function destroyWindowsForUpdate(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    saveStateNow.get(win)?.();
    win.destroy();
  }
}
