import { navigationPane, parsePanePin, swapPanePin, togglePanePin, type PanePin } from "../reuse/panes";
import { home, sameTarget } from "../shell/state";
import type { Target } from "../sidebar/model";

export type PaneId = "main" | "side";
export type Entry = { target: Target; offset: number };
export type Tab = { id: string; pinned: boolean; entries: Entry[]; current: number };
export type Pane = { tabs: Tab[]; active: string };
/** `pin`: the pinned pane while there are two (see `pinnedPane`); it goes with the side pane. */
export type WindowTabs = { main: Pane; side?: Pane; focused: PaneId; visible: boolean; pin?: PaneId };

export const maxTabs = 24;
export const maxHistoryEntries = 50;
let serial = 0;
const newId = () => `${Date.now().toString(36)}-${(serial++).toString(36)}`;
const newTab = (target: Target): Tab => ({ id: newId(), pinned: false, entries: [{ target, offset: 0 }], current: 0 });
const pinnedCount = (tabs: Tab[]) => tabs.filter(({ pinned }) => pinned).length;

export function makePane(target = home): Pane {
  const tab = newTab(target);
  return { tabs: [tab], active: tab.id };
}

export function makeWindow(): WindowTabs {
  return { main: makePane(), focused: "main", visible: true };
}

export function shownTab(pane: Pane) {
  return pane.tabs.find(({ id }) => id === pane.active)!;
}

export function shownEntry(pane: Pane) {
  const tab = shownTab(pane);
  return tab.entries[tab.current]!;
}

export function activate(pane: Pane, id: string): Pane {
  if (pane.active === id || !pane.tabs.some((tab) => tab.id === id)) return pane;
  return { ...pane, active: id };
}

function updateTab(pane: Pane, change: (tab: Tab) => Tab): Pane {
  const tab = shownTab(pane);
  const next = change(tab);
  if (next === tab) return pane;
  return { ...pane, tabs: pane.tabs.map((item) => (item === tab ? next : item)) };
}

export function openTab(pane: Pane, target = home, after = pane.active) {
  if (pane.tabs.length >= maxTabs) return pane;
  const tab = newTab(target);
  const tabs = [...pane.tabs];
  const index = Math.max(pinnedCount(tabs), tabs.findIndex(({ id }) => id === after) + 1);
  tabs.splice(index, 0, tab);
  return { tabs, active: tab.id };
}

export function canFollow(pane: Pane, target: Target) {
  return pane.tabs.length < maxTabs || pane.tabs.some((tab) => !tab.pinned || sameTarget(tab.entries[tab.current]!.target, target));
}

export function follow(pane: Pane, target: Target): Pane {
  const tab = shownTab(pane);
  const entry = shownEntry(pane);
  if (sameTarget(target, entry.target)) {
    if (JSON.stringify(target) === JSON.stringify(entry.target) && entry.offset === 0) return pane;
    return updateTab(pane, (current) => ({ ...current, entries: current.entries.map((item) => (item === entry ? { target, offset: 0 } : item)) }));
  }
  if (tab.pinned) {
    const existing = pane.tabs.find((item) => sameTarget(item.entries[item.current]!.target, target));
    if (existing) return activate(pane, existing.id);
    if (pane.tabs.length < maxTabs) return openTab(pane, target);
    // Pinned tabs come first, so the first unpinned tab is the nearest one.
    const neighbor = pane.tabs.find((item) => !item.pinned);
    return neighbor ? follow(activate(pane, neighbor.id), target) : pane;
  }
  return updateTab(pane, (current) => {
    const entries = [...current.entries.slice(0, current.current + 1), { target, offset: 0 }].slice(-maxHistoryEntries);
    return { ...current, entries, current: entries.length - 1 };
  });
}

export function closeTabs(pane: Pane, ids: readonly string[]): Pane {
  const gone = new Set(ids);
  const tabs = pane.tabs.filter(({ id }) => !gone.has(id));
  if (tabs.length === pane.tabs.length) return pane;
  if (!tabs.length) return makePane();
  if (!gone.has(pane.active)) return { ...pane, tabs };
  const index = pane.tabs.findIndex(({ id }) => id === pane.active);
  const active = pane.tabs.slice(index + 1).find(({ id }) => !gone.has(id)) ?? tabs.at(-1)!;
  return { tabs, active: active.id };
}

export function togglePin(pane: Pane, id: string): Pane {
  const tab = pane.tabs.find((item) => item.id === id);
  if (!tab) return pane;
  const tabs = pane.tabs.filter((item) => item !== tab);
  tabs.splice(pinnedCount(tabs), 0, { ...tab, pinned: !tab.pinned });
  return { ...pane, tabs };
}

export function moveTab(pane: Pane, id: string, near: string, after: boolean): Pane {
  if (id === near) return pane;
  const tab = pane.tabs.find((item) => item.id === id);
  if (!tab) return pane;
  const tabs = pane.tabs.filter((item) => item !== tab);
  const index = tabs.findIndex((item) => item.id === near);
  if (index < 0) return pane;
  tabs.splice(index + Number(after), 0, { ...tab, pinned: tabs[index]!.pinned });
  return { ...pane, tabs };
}

export function stepHistory(pane: Pane, offset: number): Pane {
  return updateTab(pane, (tab) => {
    const current = Math.max(0, Math.min(tab.current + offset, tab.entries.length - 1));
    return current === tab.current ? tab : { ...tab, current };
  });
}

export function saveOffset(pane: Pane, tabId: string, index: number, entry: Target, offset: number): Pane {
  const tab = pane.tabs.find(({ id }) => id === tabId);
  const saved = tab?.entries[index];
  if (!tab || saved?.target !== entry || saved.offset === offset || !Number.isFinite(offset)) return pane;
  const entries = tab.entries.map((item, position) => (position === index ? { ...item, offset: Math.max(0, offset) } : item));
  return { ...pane, tabs: pane.tabs.map((item) => (item === tab ? { ...item, entries } : item)) };
}

export function updatePane(state: WindowTabs, id: PaneId, change: (pane: Pane) => Pane): WindowTabs {
  const pane = state[id];
  if (!pane) return state;
  const next = change(pane);
  return next === pane ? state : { ...state, [id]: next };
}

export function openBeside(state: WindowTabs, target: Target, pane: PaneId = "side"): WindowTabs {
  // On the first left drop, move the whole original pane across, including its tabs and scroll history.
  if (!state.side) {
    const split: WindowTabs = { ...state, side: makePane(target), focused: "side" };
    return pane === "main" ? swapPanes(split) : split;
  }
  const current = state[pane]!;
  if (!canFollow(current, target)) return state;
  return { ...state, [pane]: follow(current, target), focused: pane };
}

export function closeBeside(state: WindowTabs): WindowTabs {
  return { ...state, side: undefined, focused: "main", pin: undefined };
}

export function swapPanes(state: WindowTabs): WindowTabs {
  if (!state.side) return state;
  // The pin goes with the content it was set on.
  return { ...state, main: state.side, side: state.main, focused: state.focused === "main" ? "side" : "main", pin: swapPanePin(parsePanePin(state.pin)) ?? undefined };
}

/**
 * The pinned pane. A pinned pane's content never changes through navigation (the shared rule in
 * packages/shared/src/panes.ts, the same as on the web). The pin only acts while both panes are on screen: a window too
 * narrow for two keeps it for when they come back.
 */
export function pinnedPane(state: WindowTabs, showingBoth: boolean): PanePin {
  return showingBoth && state.side ? parsePanePin(state.pin) : null;
}

/** Pins `pane` (releasing the other one), or releases it if it was the pinned one. */
export function togglePanePinned(state: WindowTabs, pane: PaneId): WindowTabs {
  if (!state.side) return state;
  return { ...state, pin: togglePanePin(parsePanePin(state.pin), pane) ?? undefined };
}

/**
 * The pane a navigation to `target` changes: `wanted` (the pane in use), unless that one is pinned, then the other. Opening
 * what the pinned pane already shows is not leaving it.
 */
export function navigationPaneOf(state: WindowTabs, showingBoth: boolean, wanted: PaneId, target: Target): PaneId {
  const shown = state[wanted];
  return navigationPane(pinnedPane(state, showingBoth), wanted, !!shown && sameTarget(target, shownEntry(shown).target));
}

/** Window size only changes presentation. A single pane uses whichever pane the person was working in. */
export function displayedPanes(state: WindowTabs, fitsTwo: boolean): PaneId[] {
  return !state.side ? ["main"] : fitsTwo ? ["main", "side"] : [state.focused];
}

export function pruneWindow(state: WindowTabs, readable: (id: string) => boolean, recoverable?: ReadonlySet<string>): WindowTabs {
  function prune(pane: Pane): Pane {
    const tabs = new Map<string, Tab>();
    for (const tab of pane.tabs) {
      const entries = tab.entries.filter(({ target }) => target.type === "destination" || readable(target.databaseId ?? target.id) || recoverable?.has(target.id));
      if (!entries.length) continue;
      if (entries.length === tab.entries.length) {
        tabs.set(tab.id, tab);
        continue;
      }
      const backwards = [...tab.entries.slice(0, tab.current + 1)].reverse().find((entry) => entries.includes(entry));
      tabs.set(tab.id, { ...tab, entries, current: backwards ? entries.indexOf(backwards) : 0 });
    }
    const surviving = closeTabs(
      pane,
      pane.tabs.filter(({ id }) => !tabs.has(id)).map(({ id }) => id),
    );
    if (surviving === pane && pane.tabs.every((tab) => tabs.get(tab.id) === tab)) return pane;
    return { ...surviving, tabs: surviving.tabs.map((tab) => tabs.get(tab.id) ?? tab) };
  }
  const main = prune(state.main);
  const side = state.side && prune(state.side);
  return main === state.main && side === state.side ? state : { ...state, main, side, pin: side ? state.pin : undefined };
}
