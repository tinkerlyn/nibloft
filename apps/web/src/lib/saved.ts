import { useSyncExternalStore } from "react";

/** When each open page was last saved on the server, as seen from this tab (own edits or others'). */
const saved = new Map<string, { at: number; own: boolean }>();
const listeners = new Set<() => void>();

export function markSaved(pageId: string, own: boolean) {
  saved.set(pageId, { at: Date.now(), own });
  for (const l of listeners) l();
}

/** How long "Saved" shows after your own edit. */
const SHOWN = 2000;

/** How much longer "Saved" shows for a save: not at all for someone else's, nor for one from an earlier look at the page. */
export const savedShownFor = (last: { at: number; own: boolean } | undefined) => (last?.own ? Math.max(0, last.at + SHOWN - Date.now()) : 0);

export function useLastSaved(pageId: string) {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => saved.get(pageId),
  );
}
