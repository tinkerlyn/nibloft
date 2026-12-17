import { useMemo } from "react";
import { browserPref } from "./browserPref";

/**
 * The sidebar's shortcut buttons, in their default order: the destinations, then the tools. Plugins' buttons
 * (`plugin:<id>`) follow. Whether one is shown is an account setting (`sidebarHidden`); where it stands is a choice
 * made in this browser, like the order and shape kept below.
 */
export const DEFAULT_SHORTCUTS = ["home", "inbox", "tasks", "reminders", "library", "graph", "search", "capture"] as const;

/**
 * The saved order applied to the shortcuts that exist now. Saved ids that no longer exist are dropped, and those
 * the saved order doesn't know (a new shortcut, a plugin) stay where the defaults put them: after the shortcut
 * that precedes them in `defaults`. A hidden shortcut keeps its slot, so this takes all of them.
 */
export function orderShortcuts(defaults: readonly string[], saved: readonly string[]): string[] {
  const known = new Set(defaults);
  const result = [...new Set(saved)].filter((id) => known.has(id));
  const placed = new Set(result);
  defaults.forEach((id, index) => {
    if (placed.has(id)) return;
    // The nearest earlier default that is placed; the front when there is none.
    let after = -1;
    for (let before = index - 1; before >= 0 && after < 0; before--) after = result.indexOf(defaults[before]!);
    result.splice(after + 1, 0, id);
    placed.add(id);
  });
  return result;
}

/** `id` moved to position `to` (0-based, clamped); the same list when it isn't there or doesn't move. */
export function moveShortcut(order: readonly string[], id: string, to: number): string[] {
  const from = order.indexOf(id);
  if (from < 0) return [...order];
  const target = Math.max(0, Math.min(order.length - 1, to));
  const next = order.filter((item) => item !== id);
  next.splice(target, 0, id);
  return next;
}

function parseOrder(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

const order = browserPref("nibloft-sidebar-order:");
const layout = browserPref("nibloft-sidebar-layout:");

/** Keeps `next` for this account in this browser; the default order clears it, so that new shortcuts follow the defaults. */
export function setSidebarOrder(userId: string, defaults: readonly string[], next: readonly string[]) {
  const same = next.length === defaults.length && next.every((id, index) => id === defaults[index]);
  order.set(userId, same ? null : JSON.stringify(next));
}

/** The shortcuts of `defaults` in the order this account chose in this browser. */
export function useSidebarOrder(userId: string, defaults: readonly string[]) {
  const raw = order.use(userId);
  const key = defaults.join("\n");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for the contents of `defaults`.
  return useMemo(() => orderShortcuts(defaults, parseOrder(raw)), [raw, key]);
}

/** Compact icon buttons (the default) or one full-width row, with its name, for each shortcut. */
export function setSidebarFullWidth(userId: string, full: boolean) {
  layout.set(userId, full ? "rows" : null);
}

export function useSidebarFullWidth(userId: string) {
  return layout.use(userId) === "rows";
}
