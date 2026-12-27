import { useSyncExternalStore } from "react";
import { randomId } from "./browser";

/**
 * Whether the event stream (lib/live.ts) is up, and since when. Apart from it, so that queries can ask without loading
 * what it refreshes. `tells`: the changes the server said it announces on it.
 */
export const liveStream = { connected: false, since: 0, tells: [] as string[] };

let tab: string | undefined;
/** Names this tab to the server. */
export const liveTab = () => (tab ??= randomId());

const listeners = new Set<() => void>();
export function setLiveTells(tells: string[]) {
  liveStream.tells = tells;
  listeners.forEach((listener) => listener());
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/**
 * How often to ask for changes made by others: every minute while the server announces them ("database", "comments"),
 * for what no event tells (formulas and rollups reading another database, the time of the last edit) or one that got
 * lost; every `ms` when it doesn't. Never in a tab nobody sees: shown again, it asks for what it wasn't sent.
 */
export function useChangePolling(kind: "database" | "comments", ms: number) {
  const read = () => liveStream.tells.includes(kind);
  const told = useSyncExternalStore(subscribe, read, read);
  return { refetchInterval: told ? 60_000 : ms, refetchOnWindowFocus: told };
}
