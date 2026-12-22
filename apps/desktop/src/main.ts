// Nibloft for Windows, macOS and Linux: one window that shows the web app of a Nibloft server the person picks, as a
// browser would. Nothing of the server runs here; the app works with servers older and newer than itself.
//
// Its structure follows T3 Code's desktop app (https://github.com/pingdotgg/t3code, MIT), written anew for Nibloft.

import fs from "node:fs";
import path from "node:path";

import { app, BrowserWindow, clipboard, session, shell as electronShell } from "electron";
import { randomBytes } from "node:crypto";

import { resolveIdentity } from "./app/identity.js";
import { createLogger } from "./app/log.js";
import { Shell } from "./app/shell.js";
import { pickLanguage } from "./i18n/language.js";
import { LAUNCHER_STRINGS } from "./i18n/launcher.js";
import { MAIN_STRINGS } from "./i18n/main.js";
import { IPC } from "./ipc/channels.js";
import { registerIpc } from "./ipc/register.js";
import { handleLauncherScheme, registerLauncherScheme } from "./launcher/protocol.js";
import { installApplicationMenu, setServerItemsEnabled } from "./menu/index.js";
import { isExternalUrl, originOf, pageKind, windowTitle } from "./origins.js";
import { decidePermission } from "./security/permissions.js";
import { BrowserSignIn, SESSION_COOKIE } from "./signin/browserSignIn.js";
import { deviceName, focusGate, signInStarter, signInTestHooks, UserInput } from "./signin/ipc.js";
import { signInPage } from "./signin/page.js";
import { importTauriProfiles, PROFILES_FILE, tauriProfilesFile } from "./servers/profiles.js";
import { checkForUpdatesFromMenu, configureUpdates, pageChanged } from "./updates/index.js";
import { RELEASES_REPO } from "./updates/policy.js";
import { createMainWindow, destroyWindowsForUpdate } from "./window/mainWindow.js";
import { spellCheckerLanguages } from "./window/spellcheck.js";
import { WINDOW_STATE_FILE } from "./window/state.js";

const identity = resolveIdentity({
  isPackaged: app.isPackaged,
  appData: app.getPath("appData"),
  env: process.env,
  userDataDir: app.commandLine.getSwitchValue("user-data-dir"),
});
// Before anything reads the data folder: the single-instance lock, the window's session and the saved servers live there.
app.setName(identity.name);
app.setPath("userData", identity.userData);
// macOS keeps logs in ~/Library/Logs/<name>, outside the data folder: a throwaway profile keeps its own.
if (identity.customUserData) app.setAppLogsPath(path.join(identity.userData, "logs"));
if (process.platform === "win32") app.setAppUserModelId(identity.appUserModelId);
registerLauncherScheme();

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  run();
}

function run(): void {
  const platform = process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux";
  const userData = app.getPath("userData");
  let mainWindow: BrowserWindow | null = null;
  let shell: Shell;

  const serverOrigin = () => shell.server?.url ?? null;
  const openExternal = (url: string) => {
    if (isExternalUrl(url)) electronShell.openExternal(url).catch(() => {});
  };

  // Clicks and key presses in the main window: a sign-in started without one waits longer, and the window takes the
  // focus from another app only once per input in it (`signin/ipc.ts`).
  const userInput = new UserInput();
  const mayStealFocus = focusGate(userInput);

  /**
   * Shows the window and brings it to the front, also when the system is reluctant to (Windows, some Linux desktops),
   * or, when it brought itself to the front already since the last input in it, only asks for attention (Dock,
   * taskbar), leaving a minimised window minimised.
   */
  const bringToFront = (win: BrowserWindow) => {
    if (!mayStealFocus(Date.now())) {
      // Restoring a minimised window activates the app on macOS: it stays in the Dock, which asks for attention.
      if (!win.isMinimized() && !win.isVisible()) win.showInactive();
      if (process.platform === "darwin") app.dock?.bounce("informational");
      else {
        win.flashFrame(true);
        win.once("focus", () => win.flashFrame(false));
      }
      return;
    }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (process.platform === "darwin") {
      app.focus({ steal: true });
      return;
    }
    setTimeout(() => {
      if (win.isDestroyed() || win.isFocused()) return;
      win.flashFrame(true);
      win.once("focus", () => win.flashFrame(false));
    }, 200);
  };

  // Signing in through the system browser (`signin/`). The window's session receives the cookie the server sets.
  const signInHooks = signInTestHooks(app.isPackaged, process.env);
  const browserSignIn = new BrowserSignIn({
    openExternal: async (url) => {
      if (signInHooks.urlFile) return fs.promises.writeFile(signInHooks.urlFile, url + "\n", { mode: 0o600 });
      if (!/^https?:\/\//.test(url)) throw new Error("Not a web address");
      await electronShell.openExternal(url);
    },
    fetch: (url, init) => session.defaultSession.fetch(url, init),
    flushCookies: () => session.defaultSession.cookies.flushStore(),
    discardSession: async (origin) => {
      await session.defaultSession.cookies.remove(origin, SESSION_COOKIE);
      await session.defaultSession.cookies.flushStore();
    },
    currentOrigin: () => serverOrigin(),
    signedIn: (url) => {
      const win = ensureWindow();
      win.loadURL(url).catch(() => {});
      bringToFront(win);
    },
    page: (kind) => {
      const lang = pickLanguage(app.getLocale());
      return signInPage(kind, MAIN_STRINGS[lang], identity.name, lang);
    },
    randomBytes,
    device: { name: deviceName(), platform, appVersion: app.getVersion() },
    timeoutMs: signInHooks.timeoutMs,
    log: (message) => console.warn(message),
  });
  const startSignIn = signInStarter({
    origin: serverOrigin,
    focused: () => mainWindow?.isFocused() ?? false,
    now: () => Date.now(),
    start: (origin, next) => browserSignIn.start(origin, next),
    lastInputAt: () => userInput.lastAt,
  });
  app.on("before-quit", () => browserSignIn.cancel());

  // A second launch brings the main window to the front instead of starting another app. If it was closed while a
  // window a page opened (an attachment) kept the app running, it starts again as at launch, rather than empty.
  app.on("second-instance", () => {
    void app.whenReady().then(() => {
      if (!mainWindow) return shell.start();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    });
  });

  function ensureWindow(): BrowserWindow {
    if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
    const strings = MAIN_STRINGS[pickLanguage(app.getLocale())];
    const win = createMainWindow({
      preload: path.join(__dirname, "preload.cjs"),
      stateFile: path.join(userData, WINDOW_STATE_FILE),
      strings,
      isDev: identity.isDev,
      serverOrigin,
      openExternal,
      copyText: (text) => clipboard.writeText(text),
      title: (url) => windowTitle(url, serverOrigin(), shell.server?.name ?? null),
      onPage: (kind) => {
        setServerItemsEnabled(kind !== "launcher");
        pageChanged(kind);
      },
      onLoadFailed: (code) => shell.loadFailed(code),
    });
    win.webContents.on("input-event", (_event, input) => userInput.note(input.type, Date.now()));
    win.on("closed", () => {
      if (mainWindow !== win) return;
      browserSignIn.cancel();
      mainWindow = null;
      pageChanged(null);
    });
    mainWindow = win;
    return win;
  }

  app.whenReady().then(() => {
    const lang = pickLanguage(app.getLocale());
    const strings = MAIN_STRINGS[lang];
    const version = app.getVersion();

    app.setAboutPanelOptions({
      applicationName: identity.name,
      applicationVersion: version,
      copyright: "© 2026 the Nibloft authors. Nootion © 2026 Boris Tronquoy.",
      credits: "Free software under the AGPL-3.0, based on Nootion by Boris Tronquoy.",
      website: "https://nibloft.com",
    });

    handleLauncherScheme(path.join(__dirname, "..", "launcher"));

    const profilesFile = path.join(userData, PROFILES_FILE);
    // A development run starts empty rather than taking an installed app's servers.
    if (!identity.isDev) importTauriProfiles(profilesFile, tauriProfilesFile(app.getPath("appData")));

    // Checking a server goes through Chromium's network stack, like the window (system proxies and certificates), in a
    // session of its own so that the window's cookies aren't sent along.
    const probeSession = session.fromPartition("nibloft-probe");
    probeSession.setUserAgent(`Nibloft-Desktop/${version}`);
    shell = new Shell({
      profilesFile,
      appVersion: version,
      lang,
      strings: LAUNCHER_STRINGS[lang],
      fetch: (url, init) => probeSession.fetch(url, init),
      window: ensureWindow,
      clearStorage: (origin) => session.defaultSession.clearStorageData({ origin }),
      onLeaveServer: () => browserSignIn.cancel(),
    });

    const windowSession = session.defaultSession;
    windowSession.setPermissionRequestHandler((contents, permission, callback, details) => {
      const requestingOrigin = originOf(details.requestingUrl ?? "");
      callback(
        decidePermission({ permission, requestingOrigin, topOrigin: originOf(contents.getURL()), isMainFrame: details.isMainFrame, server: serverOrigin() }),
      );
    });
    windowSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
      const top = details.embeddingOrigin ?? contents?.getURL() ?? null;
      return decidePermission({
        permission,
        requestingOrigin: originOf(requestingOrigin),
        topOrigin: top ? originOf(top) : null,
        isMainFrame: details.isMainFrame ?? true,
        server: serverOrigin(),
      });
    });
    if (platform !== "darwin") {
      const languages = spellCheckerLanguages(app.getPreferredSystemLanguages(), windowSession.availableSpellCheckerLanguages);
      if (languages.length) windowSession.setSpellCheckerLanguages(languages);
    }

    configureUpdates({
      appVersion: version,
      isPackaged: app.isPackaged,
      appName: identity.name,
      platform,
      strings,
      log: createLogger({ dir: app.getPath("logs"), name: "updates", console: identity.isDev }),
      window: () => mainWindow,
      broadcast: (state) => {
        const contents = mainWindow?.webContents;
        const kind = contents ? pageKind(contents.getURL(), serverOrigin()) : null;
        if (kind === "launcher" || kind === "server") contents!.send(IPC.updateState, state);
      },
      openExternal,
      destroyWindows: destroyWindowsForUpdate,
    });

    // Shipped by the packaging in the app's resources, with LICENSE and NOTICE.md; absent in development.
    const licences = path.join(process.resourcesPath, "THIRD-PARTY-NOTICES.txt");

    installApplicationMenu({
      platform,
      isDev: identity.isDev,
      appName: identity.name,
      strings,
      hasLicences: fs.existsSync(licences),
      actions: {
        checkForUpdates: () => void checkForUpdatesFromMenu(),
        switchServer: () => shell.showLauncher(),
        reload: () => (BrowserWindow.getFocusedWindow() ?? mainWindow)?.webContents.reload(),
        openSourceCode: () => openExternal(`https://github.com/${RELEASES_REPO.owner}/${RELEASES_REPO.repo}`),
        openLicences: () => void electronShell.openPath(licences),
      },
    });

    registerIpc({
      shell,
      mainContents: () => mainWindow?.webContents ?? null,
      platform,
      appVersion: version,
      directDistribution: !process.mas && !process.windowsStore,
      signIn: { start: startSignIn, cancel: () => browserSignIn.cancel() },
    });

    shell.start();

    // macOS keeps the app running without windows; clicking its icon opens the main window again, also when a window
    // a page opened is still there (macOS would only bring that one to the front).
    app.on("activate", () => {
      if (!mainWindow) shell.start();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
