import { useRef, useSyncExternalStore } from "react";
import type { Place } from "./places";

/**
 * Places asked for in the text of a page that is open: a comment picked in the list beside the page or on it. Whoever shows
 * the page's text goes there (`DocumentReader`), and a page with tabs opens the one with the text first.
 */
const asked = new Map<string, Place>();
const listeners = new Set<() => void>();
let visits = 0;

export function showPassage(pageId: string, place: Place) {
  asked.set(pageId, { ...place, visit: --visits });
  for (const listener of [...listeners]) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/**
 * Where to go in an open page: the place it was opened at, or the one asked for since. Each has a `visit` of its own (below
 * zero for those asked for here), so that the same place can be asked for again.
 */
export function useNewestPlace(pageId: string, place: Place | undefined): Place | undefined {
  const passage = useSyncExternalStore(subscribe, () => asked.get(pageId));
  const key = JSON.stringify([pageId, place]);
  // What was asked for before the page was opened, or opened at another place, is over.
  const before = useRef({ key, visit: passage?.visit });
  if (before.current.key !== key) before.current = { key, visit: passage?.visit };
  return passage && passage.visit !== before.current.visit ? passage : place;
}
