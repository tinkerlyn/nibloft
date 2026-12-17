import type { MenuItemConstructorOptions } from "electron";
import { describe, expect, it, vi } from "vitest";

import { MAIN_STRINGS } from "../src/i18n/main.js";
import { applicationMenuTemplate, MENU_IDS } from "../src/menu/template.js";

function build(platform: NodeJS.Platform, isDev = false, hasLicences = true) {
  const actions = { checkForUpdates: vi.fn(), switchServer: vi.fn(), reload: vi.fn(), openSourceCode: vi.fn(), openLicences: vi.fn() };
  const menu = applicationMenuTemplate({ platform, isDev, appName: "Nibloft", strings: MAIN_STRINGS.en, actions, hasLicences });
  return { menu, actions };
}

const items = (menu: MenuItemConstructorOptions) => menu.submenu as MenuItemConstructorOptions[];
const all = (menu: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] => menu.flatMap((m) => [m, ...(Array.isArray(m.submenu) ? all(m.submenu) : [])]);
const click = (item: MenuItemConstructorOptions) => (item.click as () => void)();

describe("menu bar", () => {
  it("on macOS, puts the app's commands in the app menu", () => {
    const { menu, actions } = build("darwin");
    expect(menu.map((m) => m.label)).toEqual(["Nibloft", "Edit", "View", "Window", "Help"]);
    const app = items(menu[0]);
    expect(app.map((i) => i.role ?? i.label ?? i.type)).toEqual([
      "about",
      "Check for Updates…",
      "separator",
      "Switch Server…",
      "separator",
      "services",
      "separator",
      "hide",
      "hideOthers",
      "unhide",
      "separator",
      "quit",
    ]);
    expect(app[0].label).toBe("About Nibloft");
    expect(app[11].label).toBe("Quit Nibloft");
    click(app[1]);
    expect(actions.checkForUpdates).toHaveBeenCalledOnce();
  });

  it("on Windows and Linux, uses File and Help", () => {
    for (const platform of ["win32", "linux"] as const) {
      const { menu } = build(platform);
      expect(menu.map((m) => m.label)).toEqual(["File", "Edit", "View", "Window", "Help"]);
      expect(items(menu[0]).map((i) => i.role ?? i.label ?? i.type)).toEqual(["Switch Server…", "separator", "quit"]);
      expect(items(menu[4]).map((i) => i.role ?? i.label ?? i.type)).toEqual(["about", "Check for Updates…", "separator", "Source Code", "Licences"]);
      expect(all(menu).some((i) => i.role === "services" || i.role === "front")).toBe(false);
    }
  });

  it("has the source code and the licences in Help, the latter only when the file ships", () => {
    const { menu, actions } = build("darwin");
    const help = menu[4];
    expect(help.role).toBe("help");
    expect(items(help).map((i) => i.label)).toEqual(["Source Code", "Licences"]);
    click(items(help)[0]);
    click(items(help)[1]);
    expect(actions.openSourceCode).toHaveBeenCalledOnce();
    expect(actions.openLicences).toHaveBeenCalledOnce();
    for (const platform of ["darwin", "win32", "linux"] as const) {
      const labels = all(build(platform, false, false).menu).map((i) => i.label);
      expect(labels).toContain("Source Code");
      expect(labels).not.toContain("Licences");
    }
  });

  it("starts with the server commands off, for the picker, and wires them", () => {
    const { menu, actions } = build("linux");
    const switchServer = all(menu).find((i) => i.id === MENU_IDS.switchServer)!;
    const reload = all(menu).find((i) => i.id === MENU_IDS.reload)!;
    expect(switchServer).toMatchObject({ enabled: false, accelerator: "CmdOrCtrl+Shift+O" });
    expect(reload).toMatchObject({ enabled: false, accelerator: "CmdOrCtrl+R" });
    click(switchServer);
    click(reload);
    expect(actions.switchServer).toHaveBeenCalledOnce();
    expect(actions.reload).toHaveBeenCalledOnce();
  });

  it("uses roles for editing, zoom and windows", () => {
    const roles = all(build("darwin").menu).map((i) => i.role);
    for (const role of [
      "undo",
      "redo",
      "cut",
      "copy",
      "paste",
      "selectAll",
      "resetZoom",
      "zoomIn",
      "zoomOut",
      "togglefullscreen",
      "minimize",
      "zoom",
      "close",
      "front",
      "window",
    ]) {
      expect(roles).toContain(role);
    }
  });

  it("shows the developer tools in development only", () => {
    expect(all(build("darwin").menu).some((i) => i.role === "toggleDevTools")).toBe(false);
    expect(all(build("darwin", true).menu).some((i) => i.role === "toggleDevTools")).toBe(true);
    expect(all(build("win32", true).menu).some((i) => i.role === "toggleDevTools")).toBe(true);
  });

  it("has a menu entry for each label in French too", () => {
    const menu = applicationMenuTemplate({
      platform: "win32",
      isDev: false,
      appName: "Nibloft",
      strings: MAIN_STRINGS.fr,
      actions: { checkForUpdates() {}, switchServer() {}, reload() {}, openSourceCode() {}, openLicences() {} },
      hasLicences: true,
    });
    expect(all(menu).every((i) => i.type === "separator" || (typeof i.label === "string" && i.label.length > 0))).toBe(true);
    expect(all(menu).some((i) => i.label?.includes("{app}"))).toBe(false);
  });
});
