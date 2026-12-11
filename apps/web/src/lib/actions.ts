import { actionSections, type ActionSection } from "@nibloft/shared";
export { matchActions, normalize } from "@nibloft/shared";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { getFocusedPane, usePane, type PaneId } from "./panes";

/**
 * The actions of the command palette (Ctrl+K). Each part of the app registers the ones it offers where it is
 * shown (the app's frame its general ones, an open page its own), so that an action is written once and the
 * palette lists exactly what can be done on the screen.
 */
export type { ActionSection } from "@nibloft/shared";

export interface Action {
  /** Stable, to remember the most recently used ones. */
  id: string;
  /** In the user's language, read when the palette is drawn. */
  title: () => string;
  /** More words that find it (in the user's language too). */
  keywords?: () => string;
  section: ActionSection;
  icon?: ReactNode;
  /** The keyboard shortcut that does the same, shown beside it. */
  shortcut?: string;
  /** Hides it when it can't be done right now. */
  when?: () => boolean;
  run: () => void | Promise<unknown>;
}

/** Who offers actions, and the pane of the split view they are drawn in (null: the app's frame). */
const providers = new Map<string, { actions: () => Action[]; pane: PaneId | null }>();

/** Adds actions until the returned function is called. */
export function registerActions(owner: string, actions: () => Action[], pane: PaneId | null = null): () => void {
  const entry = { actions, pane };
  providers.set(owner, entry);
  return () => {
    if (providers.get(owner) === entry) providers.delete(owner);
  };
}

/** The actions offered by a component while it is shown; `build` is read again each time the palette opens. */
export function useRegisterActions(build: () => Action[]) {
  const owner = useId();
  const pane = usePane();
  const latest = useRef(build);
  latest.current = build;
  useEffect(() => registerActions(owner, () => latest.current(), pane), [owner, pane]);
}

/** Every action that can be done now, page actions first. */
export function currentActions(): Action[] {
  // With two pages side by side, those of the pane being worked in.
  const focused = getFocusedPane();
  const all = [...providers.values()]
    .filter((p) => !p.pane || p.pane === focused)
    .flatMap((p) => p.actions())
    .filter((a) => !a.when || a.when());
  return actionSections.flatMap((section) => all.filter((a) => a.section === section));
}

const RECENT_KEY = "nibloft-recent-actions";
const RECENT_MAX = 8;

/** The ids of the actions used lately, the latest first (kept by this browser). */
export function recentActions(): string[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(list) ? list.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function rememberAction(id: string) {
  try {
    const list = [id, ...recentActions().filter((x) => x !== id)].slice(0, RECENT_MAX);
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  } catch {
    // Not remembered: storage is blocked.
  }
}

/** Does the action and remembers it as the most recent. */
export function runAction(action: Action) {
  rememberAction(action.id);
  void Promise.resolve()
    .then(action.run)
    .catch((e: unknown) => alert(e instanceof Error ? e.message : String(e)));
}
