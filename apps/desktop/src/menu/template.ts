// The menu bar. On macOS the app menu holds the app's own commands; on Windows and Linux they go in File and Help, as
// people expect there. Edit, View and Window use Electron's roles, which do the native thing on each system (copy and
// paste shortcuts on macOS only work through a menu). Help points at the source code and the licences on every system:
// the AGPL asks that people using the app can get its source.

import type { MenuItemConstructorOptions } from "electron";

import { format } from "../i18n/language.js";
import type { MainStrings } from "../i18n/main.js";

/** Items turned on and off with what the window shows (`menu/index.ts`). */
export const MENU_IDS = { switchServer: "switch-server", reload: "reload" } as const;

export interface MenuActions {
  checkForUpdates(): void;
  switchServer(): void;
  reload(): void;
  openSourceCode(): void;
  openLicences(): void;
}

export interface MenuOptions {
  platform: NodeJS.Platform;
  isDev: boolean;
  appName: string;
  strings: MainStrings;
  actions: MenuActions;
  /** Whether the licences file ships with the app (not in development): "Licences" is hidden otherwise. */
  hasLicences: boolean;
}

export function applicationMenuTemplate({ platform, isDev, appName, strings: s, actions, hasLicences }: MenuOptions): MenuItemConstructorOptions[] {
  const mac = platform === "darwin";
  const app = { app: appName };
  const about: MenuItemConstructorOptions = { role: "about", label: format(s.about, app) };
  const checkForUpdates: MenuItemConstructorOptions = { label: s.checkForUpdates, click: () => actions.checkForUpdates() };
  // Disabled until a server is open: the picker is already showing.
  const switchServer: MenuItemConstructorOptions = {
    id: MENU_IDS.switchServer,
    label: s.switchServer,
    accelerator: "CmdOrCtrl+Shift+O",
    enabled: false,
    click: () => actions.switchServer(),
  };
  const quit: MenuItemConstructorOptions = { role: "quit", label: format(s.quit, app) };
  const sourceCode: MenuItemConstructorOptions = { label: s.sourceCode, click: () => actions.openSourceCode() };
  const licences: MenuItemConstructorOptions[] = hasLicences ? [{ label: s.licences, click: () => actions.openLicences() }] : [];

  const edit: MenuItemConstructorOptions = {
    label: s.edit,
    submenu: [
      { role: "undo", label: s.undo },
      { role: "redo", label: s.redo },
      { type: "separator" },
      { role: "cut", label: s.cut },
      { role: "copy", label: s.copy },
      { role: "paste", label: s.paste },
      { role: "selectAll", label: s.selectAll },
    ],
  };

  const view: MenuItemConstructorOptions = {
    label: s.view,
    submenu: [
      { id: MENU_IDS.reload, label: s.reload, accelerator: "CmdOrCtrl+R", enabled: false, click: () => actions.reload() },
      { type: "separator" },
      { role: "resetZoom", label: s.actualSize },
      { role: "zoomIn", label: s.zoomIn },
      // The role's shortcut is Cmd/Ctrl and "+", which needs Shift on most keyboards: "=" works too, as in browsers.
      { role: "zoomIn", label: s.zoomIn, accelerator: "CmdOrCtrl+=", visible: false, acceleratorWorksWhenHidden: true },
      { role: "zoomOut", label: s.zoomOut },
      { type: "separator" },
      { role: "togglefullscreen", label: s.toggleFullScreen },
      ...(isDev ? [{ type: "separator" } as const, { role: "toggleDevTools", label: s.developerTools } as const] : []),
    ],
  };

  const window: MenuItemConstructorOptions = {
    label: s.window,
    role: "window",
    submenu: mac
      ? [
          { role: "minimize", label: s.minimize },
          { role: "zoom", label: s.zoom },
          { role: "close", label: s.close },
          { type: "separator" },
          { role: "front", label: s.bringAllToFront },
        ]
      : [
          { role: "minimize", label: s.minimize },
          { role: "close", label: s.close },
        ],
  };

  if (mac) {
    return [
      {
        label: appName,
        submenu: [
          about,
          checkForUpdates,
          { type: "separator" },
          switchServer,
          { type: "separator" },
          { role: "services", label: s.services },
          { type: "separator" },
          { role: "hide", label: format(s.hide, app) },
          { role: "hideOthers", label: s.hideOthers },
          { role: "unhide", label: s.showAll },
          { type: "separator" },
          quit,
        ],
      },
      edit,
      view,
      window,
      // The "help" role makes macOS add its menu search box.
      { label: s.help, role: "help", submenu: [sourceCode, ...licences] },
    ];
  }
  return [
    { label: s.file, submenu: [switchServer, { type: "separator" }, quit] },
    edit,
    view,
    window,
    { label: s.help, submenu: [about, checkForUpdates, { type: "separator" }, sourceCode, ...licences] },
  ];
}
