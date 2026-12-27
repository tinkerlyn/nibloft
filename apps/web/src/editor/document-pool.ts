import * as Y from "yjs";
import { surfaceLiveEvent, type SurfaceLiveEvent } from "../lib/live";
import { subscribeAuthorizationFence, subscribePageLock, subscribeResourceLoss } from "../lib/offline-authorization";
import { sessionStamp, subscribeToSessionChange } from "../lib/session-change";
import { authorizedCollab } from "./authorized-collab";
import { collabUrl } from "./collabStatus";

/**
 * Documents nobody looks at right now, kept open for a moment: one that was just left, so that coming back shows it at
 * once, and one whose link is being pointed at (lib/prefetch.ts), so that opening it does. They stay connected and go on
 * receiving what others type. The one on screen isn't in here: it belongs to its editor, and the same page in two panes
 * is two documents.
 *
 * An unused document is worth nothing but time, so it goes at the first doubt: its connection closed, or anything was
 * locked or lost, here or in another tab. Opening the page then does what it always did. It never reconnects by itself.
 */

/** Enough to flip between a few pages. Each holds its text in memory, a socket, and a room on the server. */
const MOST = 3;
/** Going back is a matter of seconds. An idle socket would be closed by the provider at that age anyway. */
const KEPT = 30_000;
/** A page loaded ahead that isn't there by then is not worth waiting for, nor is a connection that says nothing. */
const PATIENCE = 5_000;
/** Loaded ahead in a minute, at most: each makes the server read a page. */
const AHEAD_PER_MINUTE = 20;
/** After one that failed, none is loaded ahead for this long. */
const PAUSE = 30_000;

type Access = ReturnType<typeof authorizedCollab>;
export interface PooledDocument extends Access {
  doc: Y.Doc;
  pageId: string;
  accountId: string;
  /** The role it was opened with. Not known for a page loaded ahead until it is opened. */
  canWrite?: boolean;
}

interface Unused {
  document: PooledDocument;
  /** The session it was opened in. */
  stamp: string;
  /** It was open. One that was only loaded ahead goes first. */
  left: boolean;
  since: number;
  /** It should be gone, and only waits for the server to confirm what was typed. */
  due?: boolean;
  /** Takes it out of the pool, and stops following it. */
  take(): void;
}

/** By page, the oldest first. */
const unused = new Map<string, Unused>();
let ahead: number[] = [];
let pausedUntil = 0;
let stopWatching: (() => void) | undefined;

function open(pageId: string, accountId: string, canWrite?: boolean, aside = false): PooledDocument {
  const doc = new Y.Doc();
  // To read, until `useDocumentEditing` says that it may be edited.
  return { ...authorizedCollab(collabUrl(), pageId, doc, accountId, false, false, aside), doc, pageId, accountId, canWrite };
}

function destroy(document: PooledDocument) {
  document.destroy();
  document.doc.destroy();
}

function drop(entry: Unused) {
  entry.take();
  destroy(entry.document);
}

const clear = () => [...unused.values()].forEach(drop);

/** All that fences an open page, and more: a page that is not on screen can go without being missed. */
function watch() {
  const onLive = ({ detail }: CustomEvent<SurfaceLiveEvent>) => {
    // Without the event stream, a change of access is not heard of.
    if (detail.type === "access" || detail.type === "disconnected") clear();
  };
  const stops = [
    subscribeAuthorizationFence(clear),
    // Whichever it is: a page below a lost one isn't named.
    subscribeResourceLoss(clear),
    subscribePageLock((id) => {
      const entry = unused.get(id);
      if (entry) drop(entry);
    }),
    subscribeToSessionChange(clear),
  ];
  window.addEventListener(surfaceLiveEvent, onLive as EventListener);
  window.addEventListener("offline", clear);
  return () => {
    for (const stop of stops) stop();
    window.removeEventListener(surfaceLiveEvent, onLive as EventListener);
    window.removeEventListener("offline", clear);
  };
}

/** Time is up, or there are too many. What was typed and not confirmed yet gets as long again to be. */
function evict(entry: Unused) {
  if (entry.left && entry.document.provider.hasUnsyncedChanges) entry.due = true;
  else drop(entry);
}

function put(document: PooledDocument, left: boolean, onEnd?: (lost: boolean) => void) {
  const { provider, pageId } = document;
  const previous = unused.get(pageId);
  if (previous) drop(previous);
  const timers = [setTimeout(() => evict(entry), KEPT), setTimeout(() => drop(entry), 2 * KEPT)];
  const onLost = () => {
    onEnd?.(true);
    drop(entry);
  };
  const onUnsynced = ({ number }: { number: number }) => {
    if (entry.due && !number) drop(entry);
  };
  const entry: Unused = {
    document,
    stamp: sessionStamp(),
    left,
    since: Date.now(),
    take() {
      if (unused.get(pageId) === entry) unused.delete(pageId);
      timers.forEach(clearTimeout);
      provider.off("close", onLost);
      provider.off("authenticationFailed", onLost);
      provider.off("unsyncedChanges", onUnsynced);
      onEnd?.(false);
      if (unused.size) return;
      stopWatching?.();
      stopWatching = undefined;
    },
  };
  provider.on("close", onLost);
  provider.on("authenticationFailed", onLost);
  provider.on("unsyncedChanges", onUnsynced);
  unused.set(pageId, entry);
  stopWatching ??= watch();
  // First those only pointed at, except the last one: a page is left as that one is opened. Then the oldest.
  const pointedAt = [...unused.values()].findLast((other) => !other.left);
  const passedOver = (other: Unused) => !other.left && other !== pointedAt;
  const others = [...unused.values()].filter((other) => other !== entry && !other.due).sort((a, b) => Number(passedOver(b)) - Number(passedOver(a)));
  others.slice(0, Math.max(0, others.length + 1 - MOST)).forEach(evict);
}

/** The page's document for an editor to show: one of the pool if it still counts, else a new one. */
export function acquire(pageId: string, accountId: string, canWrite: boolean): PooledDocument {
  const entry = unused.get(pageId);
  if (!entry) return open(pageId, accountId, canWrite);
  entry.take();
  const { document, since, stamp, left } = entry;
  const { provider } = document;
  const usable =
    document.accountId === accountId &&
    stamp === sessionStamp() &&
    // By the clock: a computer that slept didn't count.
    Date.now() - since < KEPT &&
    (left ? document.canWrite === canWrite : canWrite || provider.authorizedScope !== "read-write") &&
    (document.isLive() || (!left && !provider.isSynced));
  if (!usable) {
    destroy(document);
    return open(pageId, accountId, canWrite);
  }
  document.canWrite = canWrite;
  document.setAside(false);
  if (provider.isSynced) {
    // An exchange as on opening a page. If the connection is gone without a word, nothing answers: it is opened again.
    if (!provider.hasUnsyncedChanges) provider.forceSync();
    const heard = () => {
      clearTimeout(silent);
      provider.off("message", heard);
      provider.off("close", heard);
    };
    const silent = setTimeout(() => (heard(), document.reconnect()), PATIENCE);
    provider.on("message", heard);
    provider.on("close", heard);
  }
  return document;
}

/** The editor is closed. Without a working connection, or with text the server won't take, nothing is kept open. */
export function release(document: PooledDocument) {
  const { provider } = document;
  if (!document.isLive() || (provider.authorizedScope === "readonly" && provider.hasUnsyncedChanges)) return destroy(document);
  document.setAside(true);
  put(document, true);
}

/**
 * Opens a page's document before anyone asked for it. Settles when it is there, or won't be. Nothing of it is kept on
 * this device, others don't see it, and a refusal means nothing (`aside` in authorized-collab.ts).
 */
export async function warm(pageId: string, accountId: string) {
  const now = Date.now();
  ahead = ahead.filter((at) => now - at < 60_000);
  if (unused.has(pageId) || now < pausedUntil || ahead.length >= AHEAD_PER_MINUTE) return;
  ahead.push(now);
  await new Promise<void>((resolve) => {
    const document = open(pageId, accountId, undefined, true);
    const settle = (lost?: boolean) => {
      clearTimeout(patience);
      if (lost) pausedUntil = Date.now() + PAUSE;
      resolve();
    };
    const patience = setTimeout(() => {
      const entry = unused.get(pageId);
      settle(true);
      if (entry?.document === document) drop(entry);
    }, PATIENCE);
    document.provider.on("synced", () => settle());
    put(document, false, settle);
  });
}
