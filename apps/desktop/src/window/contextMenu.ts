// The right-click menu. Electron has none by default: without it, a right click does nothing, not even "Paste".

import { Menu, type BrowserWindow, type MenuItemConstructorOptions, type WebContents } from "electron";

import type { MainStrings } from "../i18n/main.js";
import { contextMenuItems, type ContextAction } from "./contextMenuItems.js";

export interface ContextMenuEffects {
  openExternal(url: string): void;
  copyText(text: string): void;
}

function run(contents: WebContents, action: ContextAction, effects: ContextMenuEffects): void {
  if (contents.isDestroyed()) return;
  switch (action.type) {
    case "replaceMisspelling":
      return contents.replaceMisspelling(action.word);
    case "addToDictionary":
      return void contents.session.addWordToSpellCheckerDictionary(action.word);
    case "openLink":
      return effects.openExternal(action.url);
    case "copyLink":
      return effects.copyText(action.url);
    case "copyImage":
      return contents.copyImageAt(action.x, action.y);
    case "saveImage":
      // The download goes through Electron's usual "Save as" dialog.
      return contents.downloadURL(action.url);
    case "inspect":
      return contents.inspectElement(action.x, action.y);
  }
}

/** Shows the right-click menu of `contents` (a window's page) in `window`. */
export function installContextMenu(window: BrowserWindow, contents: WebContents, strings: MainStrings, isDev: boolean, effects: ContextMenuEffects): void {
  contents.on("context-menu", (_event, params) => {
    const items = contextMenuItems(params, strings, isDev);
    if (items.length === 0 || window.isDestroyed()) return;
    const template = items.map((item): MenuItemConstructorOptions => {
      if (item.kind === "separator") return { type: "separator" };
      if (item.kind === "role") return { role: item.role, label: item.label, enabled: item.enabled };
      const action = item.action;
      return action ? { label: item.label, click: () => run(contents, action, effects) } : { label: item.label, enabled: false };
    });
    Menu.buildFromTemplate(template).popup({ window, frame: params.frame ?? undefined });
  });
}
