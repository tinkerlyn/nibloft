import { useSyncExternalStore } from "react";

/**
 * A thread asked for on the page of an item, by its entry in the activity: the list of comments beside the page shows it
 * (`DiscussionPanel`), also when that is only opened then. Each time counts, so the same one can be asked for again.
 */
export type AskedThread = Readonly<{ threadId: string }>;

const asked = new Map<string, AskedThread>();
const listeners = new Set<() => void>();

const tell = () => {
  for (const listener of [...listeners]) listener();
};

export function askForThread(pageId: string, threadId: string) {
  asked.set(pageId, { threadId });
  tell();
}

/** It was shown, or a person went on to something else. */
export function threadShown(pageId: string, thread: AskedThread) {
  if (asked.get(pageId) !== thread) return;
  asked.delete(pageId);
  tell();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const useAskedThread = (pageId: string) => useSyncExternalStore(subscribe, () => asked.get(pageId));
