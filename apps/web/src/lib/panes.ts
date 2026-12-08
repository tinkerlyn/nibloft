import { createContext, useContext, useSyncExternalStore } from "react";
import { getTabs, sideOf, subscribeToTabs, updateTabs, useTabs, withSide, type TabsState } from "./tabs";

/**
 * Split view: two places of the app side by side. The main pane is the one the address bar drives; the side pane, on
 * the right, shows any other place ("/page/…", "/file/…", "/tasks"…) with its own history. Each tab of the tab bar
 * keeps its own side pane (lib/tabs.ts); with the bar off there is one, remembered on this device for the account.
 *
 * The side pane is drawn by components/SplitView.tsx inside a router of its own, so that pages use `useParams`,
 * `useNavigate`, `<Link>`… as usual: inside it, they read and move the side pane, not the address bar.
 *
 * For other features:
 *
 *   openInSidePane(path)    shows `path` in the side pane (with no room for two panes, the main pane goes there)
 *   closeSidePane()         back to one pane
 *   useSidePane()           { path, shown, pane, isSidePane, focused, otherPath, otherPageId, open, close }:
 *                           `pane` is the pane the caller is drawn in (null: outside both, the sidebar or a dialog),
 *                           `otherPath` / `otherPageId` what the other pane shows while there are two (for a page in
 *                           the main pane, the side one's; in the side pane, the main one's).
 *   usePane()               just the caller's pane.
 */

export type PaneId = "main" | "side";

/** The pane a component is drawn in (null: outside both). */
export const PaneContext = createContext<PaneId | null>(null);
export const usePane = () => useContext(PaneContext);

/**
 * While there are two panes, a layer over each one (not scrolled with it) for what would cover the window's right
 * side otherwise, as the comments panel: it covers its own pane instead. Null with one pane.
 */
export const PaneOverlayContext = createContext<HTMLElement | null>(null);
export const usePaneOverlay = () => useContext(PaneOverlayContext);

/** The pane is narrower than a phone's landscape width while split: pages take their compact margins. */
export const PaneNarrowContext = createContext(false);
export const usePaneNarrow = () => useContext(PaneNarrowContext);

/** Each pane is at least this wide; with less room, there is only one. */
export const MIN_PANE_WIDTH = 320;
/** Narrower windows never split. */
export const SPLIT_MIN_WINDOW = 900;

/** The page a place shows ("/page/<id>"), if it is one. */
export const pageIdOf = (path: string | null) => (path ? (/^\/page\/([^/?#]+)/.exec(path)?.[1] ?? null) : null);

/* Small state of the screen, not remembered. */

let focused: PaneId = "main";
let room = false;
let mainPath = "/";
let mainNavigate: ((path: string) => void) | null = null;
let version = 0;
const listeners = new Set<() => void>();
const changed = () => {
  version++;
  listeners.forEach((l) => l());
};

/** Where the side pane was before (its back button), by tab: "" while the tab bar is off. */
const backStacks = new Map<string, string[]>();
/** The state given with the last move of the side pane (`navigate(to, { state })`), and its key, as a router keeps. */
let entry = { path: "", state: null as unknown, key: "default" };
let keyCounter = 0;

const slotOf = (s: TabsState) => (s.enabled && s.active ? s.active : "");
const stackOf = (s: TabsState) => {
  const slot = slotOf(s);
  let stack = backStacks.get(slot);
  if (!stack) backStacks.set(slot, (stack = []));
  return stack;
};

/** The main pane's place and how to move it: kept here by the split view, which is drawn in its router. */
export function setMainPane(path: string, navigate: (path: string) => void) {
  mainNavigate = navigate;
  if (path === mainPath) return;
  mainPath = path;
  changed();
}

/** Whether there is room for two panes now (set by the split view as the window is resized). */
export function setSplitRoom(on: boolean) {
  if (on === room) return;
  room = on;
  if (!on) focused = "main";
  changed();
}

export const hasSplitRoom = () => room;
export const getSidePath = () => sideOf(getTabs());
/** The pane being worked in: the one last clicked or typed in. */
export const getFocusedPane = (): PaneId => (room && getSidePath() ? focused : "main");
export const getFocusedPanePath = () => (getFocusedPane() === "side" ? getSidePath() : mainPath);

export function setFocusedPane(pane: PaneId) {
  if (pane === focused) return;
  focused = pane;
  changed();
}

/** The side pane's state and key for its router, matching `path`. */
export function sideEntry(path: string) {
  if (entry.path !== path) entry = { path, state: null, key: `s${(keyCounter++).toString(36)}` };
  return entry;
}

/** Moves the side pane to `path`: from a link inside it, or from elsewhere ("Open to the side"). */
export function sidePaneNavigate(path: string, opts: { replace?: boolean; state?: unknown } = {}) {
  const s = getTabs();
  const current = sideOf(s);
  if (current && !opts.replace && current !== path) stackOf(s).push(current);
  entry = { path, state: opts.state ?? null, key: `s${(keyCounter++).toString(36)}` };
  if (current === path) changed();
  updateTabs((st) => withSide(st, path));
}

/** Moves the pane the person is working in. */
export function navigateFocusedPane(path: string) {
  if (getFocusedPane() === "side") sidePaneNavigate(path);
  else mainNavigate?.(path);
}

/** Whether the side pane has somewhere to go back to. */
export const canGoBack = () => stackOf(getTabs()).length > 0;

export function sidePaneBack() {
  const previous = stackOf(getTabs()).pop();
  if (previous) sidePaneNavigate(previous, { replace: true });
}

/** Shows `path` in the side pane; where there is no room for two panes, the main pane simply goes there. */
export function openInSidePane(path: string) {
  if (!room) return mainNavigate?.(path);
  sidePaneNavigate(path);
}

/**
 * Opens `path` beside the pane `from`, keeping what it shows in view (a quote of a file opens the file next to its
 * page): in the other pane, or, with no room for two, in the only one.
 */
export function openBeside(path: string, from: PaneId | null) {
  if (from === "side" && room) return mainNavigate?.(path);
  openInSidePane(path);
}

export function closeSidePane() {
  backStacks.delete(slotOf(getTabs()));
  focused = "main";
  updateTabs((s) => withSide(s, null));
  changed();
}

/** The side pane's place goes to the main pane, which then shows only it. */
export function openSideInMain() {
  const side = getSidePath();
  if (!side) return;
  closeSidePane();
  mainNavigate?.(side);
}

/** The two panes trade places. */
export function swapPanes() {
  const side = getSidePath();
  if (!side) return;
  const main = mainPath;
  backStacks.delete(slotOf(getTabs()));
  updateTabs((s) => withSide(s, main));
  mainNavigate?.(side);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** A focused pane's place can also change when the tabs change. */
export function subscribeToPanePath(listener: () => void) {
  const stopPanes = subscribe(listener);
  const stopTabs = subscribeToTabs(listener);
  return () => {
    stopPanes();
    stopTabs();
  };
}

/** Drawn again when the panes change (focus, room, the main pane's place). */
export function usePanesVersion() {
  return useSyncExternalStore(subscribe, () => version);
}

export interface SidePane {
  /** What the side pane shows (null: none). It is remembered while hidden for lack of room. */
  path: string | null;
  /** Two panes are on screen. */
  shown: boolean;
  /** The pane the caller is drawn in (null: outside both). */
  pane: PaneId | null;
  isSidePane: boolean;
  /** The pane being worked in. */
  focused: PaneId;
  /** What the other pane shows, while there are two. */
  otherPath: string | null;
  /** The page open in the other pane, if it shows one. */
  otherPageId: string | null;
  open: (path: string) => void;
  close: () => void;
}

export function useSidePane(): SidePane {
  usePanesVersion();
  const path = sideOf(useTabs());
  const pane = usePane();
  const shown = room && !!path;
  const otherPath = !shown ? null : pane === "side" ? mainPath : pane === "main" ? path : null;
  return {
    path,
    shown,
    pane,
    isSidePane: pane === "side",
    focused: shown ? focused : "main",
    otherPath,
    otherPageId: pageIdOf(otherPath),
    open: openInSidePane,
    close: closeSidePane,
  };
}
