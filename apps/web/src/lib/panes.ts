import { createContext, useContext, useSyncExternalStore } from "react";
import { navigationPane, swapPanePin, togglePanePin, type PaneId, type PanePin } from "@nibloft/shared";
import { moduleOn } from "./modules";
import { featurePlaceAt } from "./screens";
import { getTabs, pinOf, sideOf, subscribeToTabs, updateTabs, useTabs, withPin, withSide, type TabsState } from "./tabs";

/**
 * Split view: two places of the app side by side. The main pane is the one the address bar drives; the side pane, on
 * the right, shows any other place ("/page/…", "/file/…", "/tasks"…) with its own history. Each tab of the tab bar
 * keeps its own side pane (lib/tabs.ts); with the bar off there is one, remembered on this device for the account.
 *
 * The side pane is drawn by components/SplitView.tsx inside a router of its own, so that pages use `useParams`,
 * `useNavigate`, `<Link>`… as usual: inside it, they read and move the side pane, not the address bar.
 *
 * One of the two panes can be pinned (the rule is in packages/shared/src/panes.ts, the same as on the iPad): what
 * would have changed it, by a link, the sidebar, search, back and forward…, changes the other pane. The pin is kept
 * with the side pane (lib/tabs.ts), so each tab has its own, and it acts only while two panes are shown. For the main
 * pane, which the address bar drives, `deflectMainNavigation` (called by components/PaneNavigation.tsx, around the
 * router's navigator) sends a link to the side pane before the address changes, and `takeDeflectedMain` brings the
 * main pane back when the browser's back and forward buttons moved it. A drop onto a pane and "Open to the side" are
 * the person's own choice of pane: they replace its content, which stays pinned.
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

export type { PaneId };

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

/** The places of the app a pane or a tab can show: those of routes.tsx (whose module or feature is on), so not the setup assistant or public links. */
const PLACE_PATH =
  /^\/(page\/[^/]+|item\/[^/]+|file\/[^/]+|workspace\/[^/]+|trash|pages|graph|reminders|tasks|capture|account(\/[^/]+)?|admin(\/(?!setup\/?$)[^/]+)?)?\/?$/;
const pathnameOf = (path: string) => path.split(/[?#]/)[0]!;
export const isPlacePath = (path: string) => {
  const ofFeature = featurePlaceAt(path);
  return ofFeature ? ofFeature.on !== false : PLACE_PATH.test(pathnameOf(path)) && moduleOn(path);
};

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

/**
 * The place the main pane is pinned on (with its tab: "" while the bar is off). Normally the one it shows; kept apart
 * so that a move of the address bar that was not stopped (back, forward) can be undone.
 */
let held = { slot: "", path: "" };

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

/** The pane that is pinned while two panes are shown (null: none; with one pane the pin waits). */
export const getPinnedPane = (): PanePin => (room && getSidePath() ? pinOf(getTabs()) : null);

const pinnedMainPath = () => (held.slot === slotOf(getTabs()) ? held.path : mainPath);

/** Tells that the main pane is going to `path` on purpose (a tab chosen, the panes swapped), whatever its pin. */
export function expectMain(path: string) {
  held = { slot: slotOf(getTabs()), path };
}

/** The pane a navigation to `path` changes, `wanted` being the one it would change without a pin. */
function paneFor(wanted: PaneId, path: string): PaneId {
  const pin = getPinnedPane();
  if (!pin || !isPlacePath(path)) return wanted;
  const here = wanted === "main" ? pinnedMainPath() : getSidePath();
  // Pinned on a place whose module was switched off since: nothing is left to hold.
  if (here && !isPlacePath(here)) return wanted;
  return navigationPane(pin, wanted, !!here && pathnameOf(here) === pathnameOf(path));
}

/** Whether the main pane, pinned, would leave its place for `path`. */
export const leavesPinnedMain = (path: string) => paneFor("main", path) === "side";

/**
 * A navigation of the address bar (a link, the sidebar, search…) to `path` while the main pane is pinned: it goes to the
 * side pane instead. Returns true when it did, and the address bar stays where it is.
 */
export function deflectMainNavigation(path: string, state?: unknown): boolean {
  if (!leavesPinnedMain(path)) return false;
  sidePaneNavigate(path, { state });
  return true;
}

/**
 * The address bar moved to another place by itself (the browser's back and forward buttons) while the main pane is
 * pinned: the new place goes to the side pane, and the pinned one is returned, to put the main pane back on.
 */
export function takeDeflectedMain(): string | null {
  if (!leavesPinnedMain(mainPath)) return null;
  const back = pinnedMainPath();
  sidePaneNavigate(mainPath);
  return back;
}

/** Pins `pane` (releasing the other), or releases it if it was the pinned one. */
export function togglePinnedPane(pane: PaneId) {
  const next = togglePanePin(getPinnedPane(), pane);
  if (next === "main") expectMain(mainPath);
  updateTabs((s) => withPin(s, next));
  changed();
}

/** The main pane's place and how to move it: kept here by the split view, which is drawn in its router. */
export function setMainPane(path: string, navigate: (path: string) => void) {
  mainNavigate = navigate;
  if (!leavesPinnedMain(path)) expectMain(path);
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
const pathOf = (pane: PaneId) => (pane === "side" ? getSidePath() : mainPath);
export const getFocusedPanePath = () => pathOf(getFocusedPane());

/** Whether the pane being worked in now still shows the same place, whatever its tab or the place in its text. */
export function watchPlace() {
  const pane = getFocusedPane();
  const place = () => pathnameOf(pathOf(pane) ?? "");
  const before = place();
  return () => place() === before;
}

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

/** Moves the side pane to `path`, whatever its pin: "Open to the side", a drop, or what a pinned main pane let through. */
export function sidePaneNavigate(path: string, opts: { replace?: boolean; state?: unknown } = {}) {
  const s = getTabs();
  const current = sideOf(s);
  if (current && !opts.replace && current !== path) stackOf(s).push(current);
  entry = { path, state: opts.state ?? null, key: `s${(keyCounter++).toString(36)}` };
  if (current === path) changed();
  updateTabs((st) => withSide(st, path));
}

/** A link followed inside the side pane: it moves the side pane, unless that is the pinned one. */
export function sidePaneLink(path: string, opts: { replace?: boolean; state?: unknown } = {}) {
  if (!opts.replace && paneFor("side", path) === "main") mainNavigate?.(path);
  else sidePaneNavigate(path, opts);
}

/** Moves the pane the person is working in (the other one, if it is the pinned one). */
export function navigateFocusedPane(path: string) {
  if (getFocusedPane() === "side") sidePaneLink(path);
  else mainNavigate?.(path);
}

/** Whether the side pane has somewhere to go back to (not while it is pinned: its place does not change). */
export const canGoBack = () => getPinnedPane() !== "side" && stackOf(getTabs()).length > 0;

export function sidePaneBack() {
  if (getPinnedPane() === "side") return;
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
 * page): in the other pane, or, with no room for two, in the only one. A pinned pane is not changed: if the other one
 * is it, the file opens in `from` itself.
 */
export function openBeside(path: string, from: PaneId | null) {
  if (!room) return mainNavigate?.(path);
  if (paneFor(from === "side" ? "main" : "side", path) === "main") mainNavigate?.(path);
  else sidePaneNavigate(path);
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
  // The pin goes with the content it was set on.
  updateTabs((s) => withPin(withSide(s, main), swapPanePin(pinOf(s))));
  expectMain(side);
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
  /** The pinned pane while there are two (null: none). */
  pinned: PaneId | null;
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
    pinned: shown ? pinOf(getTabs()) : null,
    otherPath,
    otherPageId: pageIdOf(otherPath),
    open: openInSidePane,
    close: closeSidePane,
  };
}
