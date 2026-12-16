import { useEffect, useState } from "react";
import type { InkCommit } from "./store";

/**
 * Where a commit goes when its native view is leaving the screen.
 *
 * A view flushes a finished eraser change or a stroke not yet captured when it is detached (a sheet switch, closing
 * the page, a PDF page scrolled away). Once React has unmounted the view, its own `onCommit` events no
 * longer reach JavaScript, so the view sends such a commit through the module's `onDetachedCommit` event with the
 * channel it was given.
 *
 * Each mounted native view has its own channel. Two panes showing the same sheet, or a view mounted again, never share
 * one: a commit from a detached view is never taken by another view's feed as if that view already showed it. Once
 * the view is unmounted its commits go to the journal alone; the engine then publishes them to every other view. The
 * registration is retired when the detached view's events have drained (`DETACH_GRACE_MS` after unmounting).
 *
 * React drops a view's events that arrive after it unmounted the view. So a view leaving the screen also sends again,
 * through its channel, every commit JavaScript has not confirmed seeing: a stroke finished just before the page closed
 * is kept. A commit can therefore arrive twice (as the view's event and through the channel); each channel takes a
 * commit ID once (`claimInkCommit`).
 */

type Handler = (commit: InkCommit) => void;
export type RetainInkChannel = () => () => void;
type Channel = { journal: Handler; live?: Handler; release?: () => void; retire?: ReturnType<typeof setTimeout> };

/** How long a channel keeps taking commits after its view unmounted: a detached view flushes while it is removed. */
export const DETACH_GRACE_MS = 30_000;

const channels = new Map<string, Channel>();
/** Commit IDs each channel has taken, by either path. */
const claimed = new Map<string, Set<string>>();
let created = 0;
let listening = false;

/** A channel name for one mounted native view. */
export function newInkChannel(): string {
  created += 1;
  return `ink-${Date.now().toString(36)}-${created.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Channels still registered, for tests. */
export function inkChannelCount() {
  return channels.size;
}

/** Whether the channel takes this commit now: false when it already took it, as the view's event or through the channel. */
export function claimInkCommit(channel: string, commitId: string): boolean {
  let ids = claimed.get(channel);
  if (!ids) claimed.set(channel, (ids = new Set()));
  if (ids.has(commitId)) return false;
  ids.add(commitId);
  return true;
}

/**
 * Delivers a commit sent through the channel: to its own view's page handler while that is mounted, else straight to
 * the journal. A commit the channel already took is skipped (still `true`: it is kept).
 */
export function deliverDetached(channel: string, json: string): boolean {
  const entry = channels.get(channel);
  if (!entry) return false;
  let commit: InkCommit;
  try {
    commit = JSON.parse(json) as InkCommit;
  } catch {
    return false;
  }
  if (claimInkCommit(channel, commit.id)) (entry.live ?? entry.journal)(commit);
  return true;
}

function listen() {
  if (listening) return;
  listening = true;
  // Loaded lazily: the native module exists only in the app.
  void import("../../modules/study-ink").then(({ studyInk }) => {
    studyInk.addListener("onDetachedCommit", ({ channel, json }) => {
      if (!deliverDetached(channel, json)) console.warn("Ink from a closed view arrived after its page was gone");
    });
  });
}

/**
 * Registers a view's channel: `journal` keeps a commit without the page, `live` is the page's own commit handler while
 * the view is mounted. The returned function unmounts: the journal keeps taking commits until the grace period ends.
 * Release any retained inputs only after delivery stops. A replacement registration acquires its own hold first.
 */
export function registerInkChannel(channel: string, journal: Handler, live?: Handler, retain?: RetainInkChannel): () => void {
  const previous = channels.get(channel);
  if (previous?.retire) clearTimeout(previous.retire);
  const entry: Channel = { journal, live, release: retain?.() };
  previous?.release?.();
  channels.set(channel, entry);
  return () => {
    entry.live = undefined;
    entry.retire = setTimeout(() => {
      if (channels.get(channel) !== entry) return;
      channels.delete(channel);
      claimed.delete(channel);
      entry.release?.();
    }, DETACH_GRACE_MS);
  };
}

/** A channel for this mounted view; pass it to the native view. */
export function useInkChannel(journal: Handler, live: Handler, retain?: RetainInkChannel): string {
  const [channel] = useState(newInkChannel);
  useEffect(() => {
    listen();
    return registerInkChannel(channel, journal, live, retain);
  }, [channel, journal, live, retain]);
  return channel;
}
