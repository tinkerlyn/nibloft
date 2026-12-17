import path from "node:path";

import { describe, expect, it } from "vitest";

import { APP_USER_MODEL_ID, resolveIdentity } from "../src/app/identity.js";
import { spellCheckerLanguages } from "../src/window/spellcheck.js";
import { MAX_RELOADS, planRecovery, RELOAD_DELAY_MS, RELOAD_WINDOW_MS } from "../src/window/recovery.js";
import { currentState, fitsDisplay, parseWindowState, restorableState, type WindowState } from "../src/window/state.js";

const display = { x: 0, y: 0, width: 1920, height: 1080 };
const saved: WindowState = { x: 100, y: 80, width: 1280, height: 840, maximized: false };

describe("window state", () => {
  it("trusts whole numbers of at least the minimum size", () => {
    expect(parseWindowState(saved)).toEqual(saved);
    expect(parseWindowState({ ...saved, maximized: "yes" })).toEqual(saved);
    expect(parseWindowState({ ...saved, width: 300 })).toBeNull();
    expect(parseWindowState({ ...saved, x: 1.5 })).toBeNull();
    expect(parseWindowState({ ...saved, y: "80" })).toBeNull();
    expect(parseWindowState({ ...saved, height: 1e9 })).toBeNull();
    expect(parseWindowState(null)).toBeNull();
    expect(parseWindowState("x")).toBeNull();
  });

  it("ignores the bounds Windows gives a minimized window", () => {
    expect(parseWindowState({ ...saved, x: -32000, y: -32000 })).toBeNull();
    // A window on a display left of the main one has negative coordinates, which are fine.
    expect(parseWindowState({ ...saved, x: -1800 })).toMatchObject({ x: -1800 });
  });

  it("is restored only where it fits a display connected now", () => {
    expect(fitsDisplay(saved, display)).toBe(true);
    expect(fitsDisplay({ x: -1, y: 0, width: 1921, height: 1080 }, display)).toBe(true);
    expect(fitsDisplay({ x: 1000, y: 0, width: 1280, height: 840 }, display)).toBe(false);
    expect(restorableState(saved, [display])).toEqual(saved);
    const offScreen = { ...saved, x: 2500 };
    expect(restorableState(offScreen, [display])).toBeNull();
    expect(restorableState(offScreen, [display, { x: 1920, y: 0, width: 2560, height: 1440 }])).toEqual(offScreen);
    expect(restorableState(null, [display])).toBeNull();
  });

  const win = (over: Partial<Record<"minimized" | "maximized" | "fullScreen", boolean>>, bounds = { x: 10.4, y: 20, width: 900, height: 700 }) => ({
    isMinimized: () => over.minimized ?? false,
    isMaximized: () => over.maximized ?? false,
    isFullScreen: () => over.fullScreen ?? false,
    getBounds: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
    getNormalBounds: () => bounds,
  });

  it("saves what the window will come back to", () => {
    const normal = { ...win({}), getBounds: () => ({ x: 10.4, y: 20, width: 900, height: 700 }) };
    expect(currentState(normal, null)).toEqual({ x: 10, y: 20, width: 900, height: 700, maximized: false });
    expect(currentState(win({ maximized: true }), null)).toEqual({ x: 10, y: 20, width: 900, height: 700, maximized: true });
    expect(currentState(win({ fullScreen: true }), null)).toEqual({ x: 10, y: 20, width: 900, height: 700, maximized: false });
    expect(currentState(win({ minimized: true }), saved)).toBe(saved);
    expect(currentState({ ...win({}), getBounds: () => ({ x: -32000, y: -32000, width: 160, height: 28 }) }, saved)).toBe(saved);
  });
});

describe("crash recovery", () => {
  it("reloads a crashed page shortly after", () => {
    expect(planRecovery("crashed", [], 1000)).toEqual({ reload: true, delayMs: RELOAD_DELAY_MS, reloads: [1000 + RELOAD_DELAY_MS] });
    for (const reason of ["oom", "killed", "abnormal-exit"]) expect(planRecovery(reason, [], 0).reload).toBe(true);
  });

  it("leaves a page that ended normally", () => {
    expect(planRecovery("clean-exit", [], 0)).toEqual({ reload: false });
    expect(planRecovery("integrity-failure", [], 0)).toEqual({ reload: false });
  });

  it("slows a crash loop to three reloads a minute", () => {
    let reloads: number[] = [];
    let now = 0;
    const delays: number[] = [];
    for (let i = 0; i < 5; i++) {
      const plan = planRecovery("crashed", reloads, now);
      if (!plan.reload) throw new Error("expected a reload");
      delays.push(plan.delayMs);
      reloads = plan.reloads;
      now += plan.delayMs + 100; // The page crashes again 100 ms after each reload.
    }
    expect(delays.slice(0, MAX_RELOADS)).toEqual([RELOAD_DELAY_MS, RELOAD_DELAY_MS, RELOAD_DELAY_MS]);
    expect(delays[MAX_RELOADS]).toBeGreaterThan(RELOAD_WINDOW_MS - 2000);
    // Never more than three reloads within any minute.
    for (const at of reloads) expect(reloads.filter((r) => r >= at && r < at + RELOAD_WINDOW_MS).length).toBeLessThanOrEqual(MAX_RELOADS);
  });

  it("forgets reloads older than a minute", () => {
    const plan = planRecovery("crashed", [0, 100, 200], 120_000);
    expect(plan).toEqual({ reload: true, delayMs: RELOAD_DELAY_MS, reloads: [120_000 + RELOAD_DELAY_MS] });
  });
});

describe("identity", () => {
  const appData = path.resolve("/data");

  it("installed: Nibloft, in its own folder, whatever the environment says", () => {
    expect(resolveIdentity({ isPackaged: true, appData, env: { NIBLOFT_DESKTOP_USER_DATA: "/tmp/x" } })).toEqual({
      name: "Nibloft",
      isDev: false,
      userData: path.join(appData, "Nibloft"),
      customUserData: false,
      appUserModelId: APP_USER_MODEL_ID,
    });
  });

  it("any run: in the folder given with --user-data-dir, logs included", () => {
    for (const isPackaged of [true, false]) {
      const identity = resolveIdentity({ isPackaged, appData, env: { NIBLOFT_DESKTOP_USER_DATA: "/tmp/x" }, userDataDir: "/tmp/profile" });
      expect(identity).toMatchObject({ userData: path.resolve("/tmp/profile"), customUserData: true });
    }
    expect(resolveIdentity({ isPackaged: true, appData, env: {}, userDataDir: "" })).toMatchObject({
      userData: path.join(appData, "Nibloft"),
      customUserData: false,
    });
  });

  it("development: Nibloft Dev, apart from the installed app", () => {
    expect(resolveIdentity({ isPackaged: false, appData, env: {} })).toEqual({
      name: "Nibloft Dev",
      isDev: true,
      userData: path.join(appData, "Nibloft Dev"),
      customUserData: false,
      appUserModelId: `${APP_USER_MODEL_ID}.dev`,
    });
    expect(resolveIdentity({ isPackaged: false, appData, env: { NIBLOFT_DESKTOP_USER_DATA: " /tmp/try " } }).userData).toBe(path.resolve("/tmp/try"));
    expect(resolveIdentity({ isPackaged: false, appData, env: { NIBLOFT_DESKTOP_USER_DATA: "  " } }).userData).toBe(path.join(appData, "Nibloft Dev"));
  });
});

describe("spell checking languages", () => {
  it("matches the system's languages to the dictionaries there are", () => {
    const available = ["de-DE", "en-GB", "en-US", "fr", "it-IT"];
    expect(spellCheckerLanguages(["fr-FR", "en-US"], available)).toEqual(["fr", "en-US"]);
    expect(spellCheckerLanguages(["en-AU", "de"], available)).toEqual(["en-GB", "de-DE"]);
    expect(spellCheckerLanguages(["ja-JP"], available)).toEqual([]);
    expect(spellCheckerLanguages(["en-US", "en"], available)).toEqual(["en-US"]);
  });
});
