import { parsePanePin } from "../reuse/panes";
import type { Target } from "../sidebar/model";
import { maxHistoryEntries, maxTabs, pruneWindow, type Entry, type Pane, type Tab, type WindowTabs } from "../tabs/model";

export type SceneState = {
  navigation: WindowTabs;
  docked: boolean;
  inspector: boolean;
  inspectorTabs: Record<string, string>;
  expanded: string[];
  collapsed: string[];
  compactPage: boolean;
  focus: boolean;
};

const record = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const id = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 160;
const strings = (value: unknown) => (Array.isArray(value) ? value.filter(id) : []);
const stringEntries = (value: unknown) => Object.entries(record(value) ?? {}).filter((pair): pair is [string, string] => id(pair[0]) && id(pair[1]));

function targetOf(value: unknown): Target | undefined {
  const target = record(value);
  if (!target || !id(target.id)) return;
  if (target.type === "destination") return { type: target.type, id: target.id };
  if (target.type !== "page") return;
  const locator = record(target.locator);
  const { block, task, file, annotation } = locator ?? {};
  // Search terms and titles can contain page text. Only opaque locators belong in the activity.
  return {
    type: "page",
    id: target.id,
    ...(id(target.databaseId) && { databaseId: target.databaseId }),
    ...(locator?.pageId === target.id && {
      locator: {
        pageId: target.id,
        ...(id(block) && { block }),
        ...(typeof task === "number" && Number.isSafeInteger(task) && task >= 0 && { task }),
        ...(id(file) && { file }),
        ...(id(annotation) && { annotation }),
      },
    }),
  };
}

function paneOf(value: unknown): Pane | undefined {
  const pane = record(value);
  if (!Array.isArray(pane?.tabs)) return;
  const tabs: Tab[] = [];
  for (const rawTab of pane.tabs) {
    const tab = record(rawTab);
    if (!tab || !id(tab.id) || !Array.isArray(tab.entries) || tabs.some(({ id }) => id === tab.id)) continue;
    if (tabs.length >= maxTabs && tab.id !== pane.active) continue;
    const entries: Entry[] = [];
    let current = 0;
    for (const [index, rawEntry] of tab.entries.entries()) {
      const entry = record(rawEntry);
      const target = targetOf(entry?.target);
      if (!target) continue;
      const offset = typeof entry?.offset === "number" && Number.isFinite(entry.offset) ? Math.max(0, entry.offset) : 0;
      if (typeof tab.current === "number" && index <= tab.current) current = entries.length;
      entries.push({ target, offset });
    }
    if (!entries.length) continue;
    const start = Math.max(0, current - maxHistoryEntries + 1);
    if (tabs.length === maxTabs) tabs.pop();
    tabs.push({ id: tab.id, pinned: tab.pinned === true, entries: entries.slice(start, start + maxHistoryEntries), current: current - start });
  }
  if (!tabs.length) return;
  return {
    tabs: [...tabs.filter(({ pinned }) => pinned), ...tabs.filter(({ pinned }) => !pinned)],
    active: tabs.find(({ id }) => id === pane.active)?.id ?? tabs[0]!.id,
  };
}

export function encodeScene(account: string, state: SceneState): string {
  const { navigation } = state;
  return JSON.stringify({
    version: 1,
    account,
    ...state,
    inspectorTabs: Object.fromEntries(stringEntries(state.inspectorTabs)),
    expanded: strings(state.expanded),
    collapsed: strings(state.collapsed),
    navigation: {
      ...navigation,
      main: paneOf(navigation.main),
      side: paneOf(navigation.side),
    },
  });
}

export function sceneActivity(
  account: string,
  state: SceneState,
  { catalogReady, restored, pendingRestore }: { catalogReady: boolean; restored: boolean; pendingRestore: boolean },
) {
  return catalogReady && restored && !pendingRestore ? encodeScene(account, state) : null;
}

export function catalogNavigation(navigation: WindowTabs, catalogReady: boolean, readable: (id: string) => boolean, recoverable?: ReadonlySet<string>) {
  return catalogReady ? pruneWindow(navigation, readable, recoverable) : navigation;
}

export function prepareSceneRestore(pending: { snapshot?: string } | undefined, account: string, catalogReady: boolean, readable: (id: string) => boolean, recoverable?: ReadonlySet<string>) {
  if (!pending || (pending.snapshot && !catalogReady)) return;
  return { saved: restoreScene(pending.snapshot, account, readable, recoverable) };
}

export function restoreScene(saved: string | undefined, account: string, readable: (id: string) => boolean, recoverable?: ReadonlySet<string>) {
  if (!saved) return;
  try {
    const value = record(JSON.parse(saved));
    if (value?.version !== 1 || value.account !== account) return;
    const nav = record(value.navigation);
    const main = paneOf(nav?.main);
    if (!main) return;
    const side = paneOf(nav?.side);
    const pin = side ? parsePanePin(nav?.pin) : null;
    const navigation: WindowTabs = {
      main,
      side,
      focused: side && nav?.focused === "side" ? "side" : "main",
      visible: nav?.visible !== false,
      ...(pin && { pin }),
    };
    const filtered = pruneWindow(navigation, readable, recoverable);
    const state: SceneState = {
      navigation: filtered,
      docked: value.docked !== false,
      inspector: value.inspector === true,
      inspectorTabs: Object.fromEntries(stringEntries(value.inspectorTabs)),
      expanded: strings(value.expanded),
      collapsed: strings(value.collapsed),
      compactPage: value.compactPage === true,
      focus: value.focus === true,
    };
    return { state, removed: filtered !== navigation };
  } catch {
    return;
  }
}
