import { Menu } from "electron";

import { applicationMenuTemplate, MENU_IDS, type MenuOptions } from "./template.js";

export function installApplicationMenu(options: MenuOptions): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenuTemplate(options)));
}

/** "Switch server…" and "Reload" make no sense while the picker shows. */
export function setServerItemsEnabled(enabled: boolean): void {
  const menu = Menu.getApplicationMenu();
  for (const id of Object.values(MENU_IDS)) {
    const item = menu?.getMenuItemById(id);
    if (item) item.enabled = enabled;
  }
}
