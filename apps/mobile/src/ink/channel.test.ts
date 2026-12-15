import { afterEach, expect, it, vi } from "vitest";
import { claimInkCommit, DETACH_GRACE_MS, deliverDetached, inkChannelCount, newInkChannel, registerInkChannel } from "./channel";
import type { InkCommit } from "./store";

const commit: InkCommit = { id: "c1", endedAtMs: 0, kind: "erase", edits: [], scripted: false };

afterEach(() => {
  vi.useRealTimers();
});

it("keeps a commit flushed by a detached view: with the page while mounted, then with the journal alone", () => {
  const channel = newInkChannel();
  const journalled: string[] = [];
  const live: string[] = [];
  const unmount = registerInkChannel(
    channel,
    (c) => journalled.push(c.id),
    (c) => live.push(c.id),
  );
  expect(deliverDetached(channel, JSON.stringify(commit))).toBe(true);
  expect(live).toEqual(["c1"]);
  // The sheet was switched: React unmounted the view and its page handler; the journal still takes the commit.
  unmount();
  expect(deliverDetached(channel, JSON.stringify({ ...commit, id: "c2" }))).toBe(true);
  expect(journalled).toEqual(["c2"]);
  expect(deliverDetached("unknown", JSON.stringify(commit))).toBe(false);
});

it("gives each mounted view its own channel, so a detached view's commit never reaches another pane's feed as its own", () => {
  // Two panes show the same sheet of the same engine: each native view has its own channel.
  const left = newInkChannel();
  const right = newInkChannel();
  expect(left).not.toBe(right);
  const journalled: string[] = [];
  const rightLive: string[] = [];
  const unmountLeft = registerInkChannel(
    left,
    (c) => journalled.push(c.id),
    () => {
      throw new Error("the left view is gone");
    },
  );
  registerInkChannel(
    right,
    (c) => journalled.push(c.id),
    (c) => rightLive.push(c.id),
  );
  unmountLeft();
  // The left view flushes its erase while leaving: the journal keeps it (and the engine publishes it to the right
  // pane), instead of the right pane's feed taking it as already shown there.
  expect(deliverDetached(left, JSON.stringify(commit))).toBe(true);
  expect(journalled).toEqual(["c1"]);
  expect(rightLive).toEqual([]);
});

it("retires a channel once its detached view's events have drained", () => {
  vi.useFakeTimers();
  const before = inkChannelCount();
  const channel = newInkChannel();
  const journalled: string[] = [];
  const unmount = registerInkChannel(
    channel,
    (c) => journalled.push(c.id),
    () => undefined,
  );
  expect(inkChannelCount()).toBe(before + 1);
  unmount();
  vi.advanceTimersByTime(DETACH_GRACE_MS - 1);
  expect(deliverDetached(channel, JSON.stringify(commit))).toBe(true);
  vi.advanceTimersByTime(1);
  expect(inkChannelCount()).toBe(before);
  expect(deliverDetached(channel, JSON.stringify(commit))).toBe(false);
  expect(journalled).toEqual(["c1"]);
  // Registering again (a re-render with new handlers) before the grace ends keeps the channel.
  const again = newInkChannel();
  registerInkChannel(
    again,
    () => undefined,
    () => undefined,
  )();
  registerInkChannel(
    again,
    () => undefined,
    () => undefined,
  );
  vi.advanceTimersByTime(DETACH_GRACE_MS * 2);
  expect(deliverDetached(again, JSON.stringify(commit))).toBe(true);
});

/**
 * Review of PR #384, finding 3. React drops a view's events that arrive after it unmounted the view (`getListener`
 * finds no props on the detached fiber). A stroke finished just before the page closes was lost that way, on `main`
 * too. The view now sends every commit JavaScript has not confirmed again through its channel when it leaves the screen
 * (InkViewModel.swift `detach`); the page keeps each commit once, whichever path brings it first.
 */
it("keeps a stroke whose view event React dropped at unmount, once, from the view's resend", () => {
  const channel = newInkChannel();
  const journalled: string[] = [];
  const live: string[] = [];
  const onCommit = (c: InkCommit) => live.push(c.id);
  const unmount = registerInkChannel(channel, (c) => journalled.push(c.id), onCommit);
  // The page's handler for the view's own event, as pages.tsx wraps it.
  const viewEvent = (c: InkCommit) => {
    if (claimInkCommit(channel, c.id)) onCommit(c);
  };
  const stroke = { ...commit, id: "stroke", kind: "stroke" as const };
  // The view sent the stroke as its event; React unmounted the view before handling it, so the event never arrives.
  unmount();
  // Leaving the screen, the view sends it again through the channel: the journal keeps it.
  expect(deliverDetached(channel, JSON.stringify(stroke))).toBe(true);
  expect(journalled).toEqual(["stroke"]);
  // Had the event arrived after all, it is not kept twice.
  viewEvent(stroke);
  expect(live).toEqual([]);
  expect(journalled).toEqual(["stroke"]);
});

it("keeps a commit once when both the view's event and its resend arrive, in either order", () => {
  const channel = newInkChannel();
  const live: string[] = [];
  const onCommit = (c: InkCommit) => live.push(c.id);
  registerInkChannel(
    channel,
    () => {
      throw new Error("the view is still mounted");
    },
    onCommit,
  );
  const viewEvent = (c: InkCommit) => {
    if (claimInkCommit(channel, c.id)) onCommit(c);
  };
  // The event first (the view went off screen without unmounting), then the resend.
  viewEvent({ ...commit, id: "a" });
  expect(deliverDetached(channel, JSON.stringify({ ...commit, id: "a" }))).toBe(true);
  // The resend first, then the event that was still queued.
  expect(deliverDetached(channel, JSON.stringify({ ...commit, id: "b" }))).toBe(true);
  viewEvent({ ...commit, id: "b" });
  expect(live).toEqual(["a", "b"]);
  // Another view's channel takes its own commit IDs.
  expect(claimInkCommit(newInkChannel(), "a")).toBe(true);
});
