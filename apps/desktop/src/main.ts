// Nibloft for Windows, macOS and Linux: one window that shows the web app of a Nibloft server the person picks, as a
// browser would. Nothing of the server runs here; the app works with servers older and newer than itself.
//
// Its structure follows T3 Code's desktop app (https://github.com/pingdotgg/t3code, MIT), written anew for Nibloft.

import path from "node:path";

import { app, BrowserWindow, clipboard, session, shell as electronShell } from "electron";

import { resolveIdentity } from "./app/identity.js";
import { Shell } from "./app/shell.js";
import { pickLanguage } from "./i18n/language.js";
import { LAUNCHER_STRINGS } from "./i18n/launcher.js";
import { MAIN_STRINGS } from "./i18n/main.js";
import { IPC } from "./ipc/channels.js";
import { registerIpc } from "./ipc/register.js";
import { handleLauncherScheme, registerLauncherScheme } from "./launcher/protocol.js";
import { installApplicationMenu, setServerItemsEnabled } from "./menu/index.js";
import { isExternalUrl, originOf, pageKind } from "./origins.js";
import { decidePermission } from "./security/permissions.js";
import { importTauriProfiles, PROFILES_FILE, tauriProfilesFile } from "./servers/profiles.js";
import { checkForUpdatesFromMenu, configureUpdates } from "./updates/index.js";
import { createMainWindow } from "./window/mainWindow.js";
import { spellCheckerLanguages } from "./window/spellcheck.js";
import { WINDOW_STATE_FILE } from "./window/state.js";

const identity = resolveIdentity({ isPackaged: app.isPackaged, appData: app.getPath("appData"), env: process.env });
// Before anything reads the data folder: the single-instance lock, the window's session and the saved servers live there.
app.setName(identity.name);
app.setPath("userData", identity.userData);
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

  // A second launch brings the open window to the front instead of starting another app.
  app.on("second-instance", () => {
    const win = mainWindow ?? ensureWindow();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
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
      title: (kind) => (kind !== "launcher" && shell.server ? `${shell.server.name} · Nibloft` : "Nibloft"),
      onPage: (kind) => setServerItemsEnabled(kind !== "launcher"),
      onLoadFailed: (code) => shell.loadFailed(code),
    });
    win.on("closed", () => {
      if (mainWindow === win) mainWindow = null;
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
      strings,
      window: () => mainWindow,
      broadcast: (state) => {
        const contents = mainWindow?.webContents;
        const kind = contents ? pageKind(contents.getURL(), serverOrigin()) : null;
        if (kind === "launcher" || kind === "server") contents!.send(IPC.updateState, state);
      },
    });

    installApplicationMenu({
      platform,
      isDev: identity.isDev,
      appName: identity.name,
      strings,
      actions: {
        checkForUpdates: () => void checkForUpdatesFromMenu(),
        switchServer: () => shell.showLauncher(),
        reload: () => (BrowserWindow.getFocusedWindow() ?? mainWindow)?.webContents.reload(),
      },
    });

    registerIpc({ shell, mainContents: () => mainWindow?.webContents ?? null, platform, appVersion: version });

    shell.start();

    // macOS keeps the app running without windows; clicking its icon opens one again.
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) shell.start();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
