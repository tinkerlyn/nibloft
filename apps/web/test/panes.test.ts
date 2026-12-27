import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  canGoBack,
  closeSidePane,
  deflectMainNavigation,
  expectMain,
  getPinnedPane,
  getSidePath,
  navigateFocusedPane,
  openBeside,
  openInSidePane,
  setMainPane,
  setSplitRoom,
  sidePaneBack,
  sidePaneLink,
  sidePaneNavigate,
  swapPanes,
  takeDeflectedMain,
  togglePinnedPane,
} from "../src/lib/panes";
import { setModulesOff } from "../src/lib/modules";
import { activate, EMPTY, follow, getTabs, open, pinOf, updateTabs, withPin, withSide } from "../src/lib/tabs";

// The same table of cases as packages/shared/test/panes.test.ts and the iPad app's tab model tests, on the web's panes.
const A = "/page/a";
const B = "/page/b";
const X = "/page/x";

let goMain: ReturnType<typeof vi.fn<(path: string) => void>>;

/** Two panes: `main` in the main pane (as the router shows it), `side` in the side pane, and the pin given. */
function split(main: string, side: string, pin: "main" | "side" | null = null) {
  goMain = vi.fn<(path: string) => void>();
  updateTabs(() => ({ ...EMPTY }));
  updateTabs((s) => withPin(withSide(s, side), pin));
  setSplitRoom(true);
  setMainPane(main, goMain);
}

beforeEach(() => {
  setSplitRoom(false);
  updateTabs(() => ({ ...EMPTY }));
});

describe("with no pin", () => {
  it("leaves navigation as it was: the address bar for the main pane, the pane itself for the side one", () => {
    split(A, B);
    expect(deflectMainNavigation(X)).toBe(false);
    sidePaneLink(X);
    expect(getSidePath()).toBe(X);
    expect(goMain).not.toHaveBeenCalled();
  });
});

describe("while the main pane is pinned", () => {
  it("sends a navigation of the address bar to the side pane, and the address stays", () => {
    split(A, B, "main");
    expect(getPinnedPane()).toBe("main");
    expect(deflectMainNavigation(X)).toBe(true);
    expect(getSidePath()).toBe(X);
    expect(goMain).not.toHaveBeenCalled();
  });

  it("lets through what stays in the pinned place (another view, a block) and what no pane shows", () => {
    split(A, B, "main");
    expect(deflectMainNavigation(`${A}?view=2`)).toBe(false);
    expect(deflectMainNavigation(`${A}#block-1`)).toBe(false);
    expect(deflectMainNavigation("/login")).toBe(false);
    expect(getSidePath()).toBe(B);
  });

  it("sends a link followed in the pane in use (a plugin, a command) to the side pane", () => {
    split(A, B, "main");
    navigateFocusedPane(X);
    expect(goMain).toHaveBeenCalledWith(X);
    // The address bar's own navigation is stopped by the router guard (components/PaneNavigation.tsx).
    expect(deflectMainNavigation(X)).toBe(true);
  });

  it("lets go of a place whose module was switched off, so that the pane can go to Home", () => {
    split("/graph", B, "main");
    expectMain("/graph");
    setModulesOff(["core_graph", "/graph"]);
    setMainPane("/", goMain);
    expect(takeDeflectedMain()).toBeNull();
    setModulesOff([]);
    expect(getSidePath()).toBe(B);
    expectMain(A);
  });

  it("brings the main pane back after the browser's back or forward button moved it", () => {
    split(A, B, "main");
    setMainPane(X, goMain);
    expect(takeDeflectedMain()).toBe(A);
    expect(getSidePath()).toBe(X);
    // The address is put back, and nothing is left to undo.
    setMainPane(A, goMain);
    expect(takeDeflectedMain()).toBeNull();
  });

  it("opens a file quoted in the side pane in the side pane itself, not over the pinned page", () => {
    split(A, B, "main");
    openBeside(X, "side");
    expect(getSidePath()).toBe(X);
    expect(goMain).not.toHaveBeenCalled();
  });

  it("is replaced by what is dropped on the side pane, and by 'Open to the side'", () => {
    split(A, B, "main");
    openInSidePane(X);
    expect(getSidePath()).toBe(X);
    expect(getPinnedPane()).toBe("main");
  });
});

describe("while the side pane is pinned", () => {
  it("sends a link followed inside it to the main pane", () => {
    split(A, B, "side");
    sidePaneLink(X);
    expect(goMain).toHaveBeenCalledWith(X);
    expect(getSidePath()).toBe(B);
  });

  it("lets the address bar move as usual, and links of the main pane", () => {
    split(A, B, "side");
    expect(deflectMainNavigation(X)).toBe(false);
  });

  it("lets through what stays in its place, and redirects that replace it", () => {
    split(A, B, "side");
    sidePaneLink(`${B}?view=2`);
    expect(getSidePath()).toBe(`${B}?view=2`);
    sidePaneLink(X, { replace: true });
    expect(getSidePath()).toBe(X);
    expect(goMain).not.toHaveBeenCalled();
  });

  it("does not go back: its place does not change", () => {
    split(A, B);
    sidePaneNavigate(X);
    expect(canGoBack()).toBe(true);
    togglePinnedPane("side");
    expect(canGoBack()).toBe(false);
    sidePaneBack();
    expect(getSidePath()).toBe(X);
    togglePinnedPane("side");
    expect(canGoBack()).toBe(true);
  });

  it("opens a file quoted in the main pane in the main pane itself", () => {
    split(A, B, "side");
    openBeside(X, "main");
    expect(goMain).toHaveBeenCalledWith(X);
    expect(getSidePath()).toBe(B);
  });

  it("is replaced by what is dropped on it, and stays pinned", () => {
    split(A, B, "side");
    openInSidePane(X);
    expect(getSidePath()).toBe(X);
    expect(getPinnedPane()).toBe("side");
  });
});

describe("the pin button", () => {
  it("pins one pane at a time: pinning one releases the other, using it again releases it", () => {
    split(A, B);
    togglePinnedPane("main");
    expect(getPinnedPane()).toBe("main");
    togglePinnedPane("side");
    expect(getPinnedPane()).toBe("side");
    togglePinnedPane("side");
    expect(getPinnedPane()).toBeNull();
  });

  it("holds the place the main pane shows when it is pinned", () => {
    split(A, B);
    togglePinnedPane("main");
    expect(deflectMainNavigation(X)).toBe(true);
    togglePinnedPane("main");
    expect(deflectMainNavigation(`/page/y`)).toBe(false);
  });
});

describe("swapping the panes", () => {
  it("takes the pin along with its content", () => {
    split(A, B, "main");
    swapPanes();
    expect(getPinnedPane()).toBe("side");
    expect(getSidePath()).toBe(A);
    expect(goMain).toHaveBeenCalledWith(B);
  });

  it("does not hold back the main pane's new place when the pin comes to it", () => {
    split(A, B, "side");
    swapPanes();
    expect(getPinnedPane()).toBe("main");
    expect(getSidePath()).toBe(A);
    expect(goMain).toHaveBeenCalledWith(B);
    // The router then shows the pinned content, and the address bar is the pinned place now.
    expect(deflectMainNavigation(B)).toBe(false);
    expect(deflectMainNavigation(X)).toBe(true);
  });
});

describe("the pin and the number of panes", () => {
  it("is cleared when the side pane is closed", () => {
    split(A, B, "side");
    closeSidePane();
    expect(pinOf(getTabs())).toBeNull();
    expect(getPinnedPane()).toBeNull();
  });

  it("waits while there is no room for two panes, and is back with them", () => {
    split(A, B, "main");
    setSplitRoom(false);
    expect(getPinnedPane()).toBeNull();
    expect(deflectMainNavigation(X)).toBe(false);
    expect(pinOf(getTabs())).toBe("main");
    setSplitRoom(true);
    expect(getPinnedPane()).toBe("main");
  });
});

describe("with the tab bar on", () => {
  it("has a pin for each tab, and a tab chosen is not held back by the one left", () => {
    let s = follow({ ...EMPTY, enabled: true }, A);
    s = open(s, B);
    updateTabs(() => withPin(withSide(activate(s, s.tabs[0]!.id), "/page/s"), "main"));
    goMain = vi.fn();
    setSplitRoom(true);
    setMainPane(A, goMain);
    expect(deflectMainNavigation(X)).toBe(true);

    // The second tab has no pin: choosing it goes to its place.
    updateTabs((st) => activate(st, st.tabs[1]!.id));
    expect(getPinnedPane()).toBeNull();
    expect(deflectMainNavigation(B)).toBe(false);

    // And back to the first one, whose main pane is pinned on its own place.
    updateTabs((st) => activate(st, st.tabs[0]!.id));
    expect(getPinnedPane()).toBe("main");
    expectMain(A);
    expect(deflectMainNavigation(A)).toBe(false);
    expect(deflectMainNavigation(X)).toBe(true);
  });
});
