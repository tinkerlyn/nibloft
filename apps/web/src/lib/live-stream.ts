import { useSyncExternalStore } from "react";
import { randomId } from "./browser";

/**
 * Whether the event stream (lib/live.ts) is up, and since when. Apart from it, so that queries can ask without loading
 * what it refreshes. `tells`: the changes the server said it announces on it.
 */
export const liveStream = { connected: false, since: 0, tells: [] as string[] };

/**
 * The edits this tab sent whose answer shows them, by a fresh id each, and until when (ms) they are known. Kept here
 * alone: the event that tells of an edit is the first to name it to other tabs, and this one knows it only once. So no
 * other code can pass a change off as this tab's. One that is forgotten costs a read.
 */
const edits = new Map<string, number>();
const KNOWN = 30_000;
const MOST = 100;

export function nameEdit() {
  const now = Date.now();
  for (const [id, until] of edits) if (until <= now || edits.size >= MOST) edits.delete(id);
  const id = randomId();
  edits.set(id, now + KNOWN);
  return id;
}

/** Whether everything an event tells of is an edit of this tab, which it shows already. */
export function isOwnEdit(ids: string[] = []) {
  const own = ids.filter((id) => (edits.get(id) ?? 0) > Date.now() && edits.delete(id));
  return !!ids.length && own.length === ids.length;
}

export const forgetEdits = () => edits.clear();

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
 * for what no event tells (the time of the last edit, a gallery's pictures) or one that got lost; every `ms` when it
 * doesn't. Never in a tab nobody sees: it asks as soon as it is shown again.
 */
export function useChangePolling(kind: "database" | "comments", ms: number) {
  const read = () => liveStream.tells.includes(kind);
  const told = useSyncExternalStore(subscribe, read, read);
  return { refetchInterval: told ? 60_000 : ms, refetchOnWindowFocus: true };
}
