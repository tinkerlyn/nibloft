import { describe, expect, it } from "vitest";
import { InkUpdateQueue, NativeFeed, rebaseInkEdits, sameItems } from "./feed";
import type { Affine, InkCommit, InkEdit, InkUpdate, SurfaceInkItem } from "./store";

const stroke = (n: number, transform?: Affine): SurfaceInkItem => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  payload: { data: "TkkBQAABKAABAAAA", ...(transform ? { transform } : {}) },
});
const ids = (items: readonly { id: string }[]) => items.map(({ id }) => Number(id.slice(-12)));

let counter = 0;
const commit = (edits: InkEdit[], kind: InkCommit["kind"] = "stroke"): InkCommit => ({
  id: `commit-${++counter}`,
  endedAtMs: 0,
  kind,
  edits,
  scripted: false,
});
/** A feed over a mutable engine: `engine.items` is what the engine has journalled (and published) so far. */
const feedWith = (initial: SurfaceInkItem[]) => {
  let n = 0;
  const engine = { items: initial as readonly SurfaceInkItem[] };
  const feed = new NativeFeed(
    () => `update-${++n}`,
    () => engine.items,
  );
  feed.refresh();
  return { feed, engine };
};
const shown = (update: InkUpdate | undefined) => (update?.clear ? ids(update.edits[0]!.items) : undefined);

describe("rebaseInkEdits", () => {
  it("appends new items once", () => {
    const edits = [{ items: [stroke(2)] }];
    expect(ids(rebaseInkEdits([stroke(1)], edits))).toEqual([1, 2]);
    expect(ids(rebaseInkEdits([stroke(1), stroke(2)], edits))).toEqual([1, 2]);
  });

  it("replaces in place and skips an edit whose target is gone", () => {
    const erase = [{ replace: stroke(2).id, items: [stroke(4), stroke(5)] }];
    expect(
      ids(
        rebaseInkEdits(
          [1, 2, 3].map((n) => stroke(n)),
          erase,
        ),
      ),
    ).toEqual([1, 4, 5, 3]);
    // Someone else already removed stroke 2: the fragments must not bring part of it back.
    expect(ids(rebaseInkEdits([stroke(1), stroke(3)], erase))).toEqual([1, 3]);
    // The snapshot already has the fragments: nothing changes.
    expect(
      ids(
        rebaseInkEdits(
          [1, 4, 5, 3].map((n) => stroke(n)),
          erase,
        ),
      ),
    ).toEqual([1, 4, 5, 3]);
  });
});

describe("NativeFeed", () => {
  it("does not send a snapshot that lacks a stroke the view is still journalling (fast second stroke)", () => {
    const { feed, engine } = feedWith([stroke(1)]);
    const a = commit([{ items: [stroke(2)] }]);
    const b = commit([{ items: [stroke(3)] }]);
    feed.committed(a);
    feed.committed(b);
    // The engine has journalled A but not yet B. Before the fix this sent [1, 2] and stroke 3 vanished.
    engine.items = [stroke(1), stroke(2)];
    expect(feed.refresh()).toBeUndefined();
    expect(feed.settle(a.id, false)).toMatchObject({ edits: [], seen: b.id, settled: [a.id] });
    engine.items = [stroke(1), stroke(2), stroke(3)];
    expect(feed.refresh()).toBeUndefined();
    expect(feed.settle(b.id, false)).toMatchObject({ edits: [], seen: b.id, settled: [b.id] });
  });

  it("reads the engine's items when a commit settles, not the last rendered ones", () => {
    // A and B are drawn; A finishes journalling and the engine publishes before React renders that snapshot. The
    // page used to settle against the items of the previous render ([1]): the update then held only B while `seen`
    // covered both, and the native view dropped A.
    const { feed, engine } = feedWith([stroke(1)]);
    const a = commit([{ items: [stroke(2)] }]);
    const b = commit([{ items: [stroke(3)] }]);
    feed.committed(a);
    feed.committed(b);
    engine.items = [stroke(1), stroke(2)];
    const update = feed.settle(a.id, false);
    expect(update.clear).toBeUndefined();
    expect(update.seen).toBe(b.id);
    engine.items = [1, 2, 3].map((n) => stroke(n));
    expect(feed.settle(b.id, false).clear).toBeUndefined();

    // The same order against the last rendered items, as the page did: A is gone from the view.
    const rendered: readonly SurfaceInkItem[] = [stroke(1)];
    const stale = new NativeFeed(
      () => "stale",
      () => rendered,
    );
    stale.refresh();
    stale.committed(commit([{ items: [stroke(2)] }]));
    stale.committed(commit([{ items: [stroke(3)] }]));
    expect(shown(stale.settle(stale.inFlight[0]!.id, false))).toEqual([1, 3]);
  });

  it("merges a remote stroke with local strokes in flight and names the last commit it saw", () => {
    const { feed, engine } = feedWith([stroke(1)]);
    const a = commit([{ items: [stroke(2)] }]);
    feed.committed(a);
    // A pull brings stroke 9 from the web before A is journalled.
    engine.items = [stroke(1), stroke(9)];
    const update = feed.refresh();
    expect(shown(update)).toEqual([1, 9, 2]);
    expect(update).toMatchObject({ clear: true, seen: a.id });
    // The engine orders the journalled stroke after the remote one: nothing to send but the acknowledgement.
    engine.items = [stroke(1), stroke(9), stroke(2)];
    expect(feed.settle(a.id, false)).toMatchObject({ edits: [], settled: [a.id] });
  });

  it("keeps an erase in flight applied over a snapshot that still has the erased stroke", () => {
    const { feed, engine } = feedWith([1, 2, 3].map((n) => stroke(n)));
    feed.committed(commit([{ replace: stroke(2).id, items: [stroke(4)] }], "erase"));
    expect(feed.refresh()).toBeUndefined();
    engine.items = [1, 2, 3, 8].map((n) => stroke(n));
    expect(shown(feed.refresh())).toEqual([1, 4, 3, 8]);
  });

  it("takes back a commit the engine refused and names it", () => {
    const { feed } = feedWith([stroke(1)]);
    const a = commit([{ items: [stroke(2)] }]);
    feed.committed(a);
    const update = feed.settle(a.id, true);
    expect(shown(update)).toEqual([1]);
    expect(update).toMatchObject({ seen: a.id, refused: [a.id] });
  });

  it("acknowledges every settled commit, so the view can forget it, during a long run of local strokes", () => {
    const { feed, engine } = feedWith([]);
    const acks: InkUpdate[] = [];
    for (let n = 1; n <= 1000; n++) {
      const next = commit([{ items: [stroke(n)] }]);
      feed.committed(next);
      engine.items = [...engine.items, stroke(n)];
      expect(feed.refresh()).toBeUndefined();
      acks.push(feed.settle(next.id, false));
    }
    expect(acks).toHaveLength(1000);
    expect(acks.every((ack) => ack.edits.length === 0 && ack.seen === ack.settled?.[0])).toBe(true);
    expect(feed.inFlight).toEqual([]);
  });

  it("sends a remote change to a stroke's content under the same ID", () => {
    const { feed, engine } = feedWith([stroke(1)]);
    engine.items = [stroke(1, [1, 0, 0, 1, 20, 0])];
    expect(feed.refresh()?.edits[0]!.items).toEqual([stroke(1, [1, 0, 0, 1, 20, 0])]);
    expect(sameItems([stroke(1)], [stroke(1)])).toBe(true);
    expect(sameItems([stroke(1)], [stroke(1, [1, 0, 0, 1, 20, 0])])).toBe(false);
  });

  it("sends the first snapshot even when it is empty, and numbers updates", () => {
    const feed = new NativeFeed(
      () => "first",
      () => [],
    );
    const first = feed.refresh();
    expect(first).toMatchObject({ id: "first", clear: true, edits: [{ items: [] }] });
    expect(feed.refresh()).toBeUndefined();
    const second = new NativeFeed(
      () => "second",
      () => [],
    ).refresh();
    expect(second!.seq!).toBeGreaterThan(first!.seq!);
  });
});

describe("InkUpdateQueue", () => {
  it("passes on every update not yet delivered, so an acknowledgement never hides a snapshot", () => {
    const queue = new InkUpdateQueue();
    const snapshot: InkUpdate = { id: "s", seq: 1, clear: true, edits: [{ items: [stroke(1)] }] };
    const ack: InkUpdate = { id: "a", seq: 2, edits: [], settled: ["c"] };
    queue.push(snapshot);
    // Both arrive before React renders: the prop carries both, in order.
    expect(queue.push(ack).map(({ id }) => id)).toEqual(["s", "a"]);
    queue.delivered([snapshot]);
    expect(queue.pending.map(({ id }) => id)).toEqual(["a"]);
    queue.delivered([snapshot, ack]);
    expect(queue.pending).toEqual([]);
  });
});

describe("rebaseInkEdits at scale", () => {
  /** The rule as written before it was made linear: the reference for every result. */
  function reference(items: readonly SurfaceInkItem[], edits: readonly InkEdit[]) {
    const next = [...items];
    for (const edit of edits) {
      const present = new Set(next.map(({ id }) => id));
      const fresh = edit.items.filter((item) => !present.has(item.id) || item.id === edit.replace);
      if (edit.replace === undefined) {
        next.push(...(fresh as SurfaceInkItem[]));
        continue;
      }
      const index = next.findIndex(({ id }) => id === edit.replace);
      if (index >= 0) next.splice(index, 1, ...(fresh as SurfaceInkItem[]));
    }
    return next;
  }

  it("matches the rule on random erases, moves, pieces, appends and replays", () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let round = 0; round < 200; round++) {
      const items = Array.from({ length: random(12) }, (_, n) => stroke(n));
      const edits: InkEdit[] = [];
      for (let e = 0; e < random(10); e++) {
        const target = random(20);
        const kind = random(4);
        if (kind === 0) edits.push({ items: [stroke(100 + random(30))] });
        else if (kind === 1) edits.push({ replace: stroke(target).id, items: [] });
        else if (kind === 2) edits.push({ replace: stroke(target).id, items: [stroke(target, [1, 0, 0, 1, e, 0])] });
        else edits.push({ replace: stroke(target).id, items: [stroke(200 + random(30)), stroke(target), stroke(300 + random(30))] });
      }
      expect(rebaseInkEdits(items, edits)).toEqual(reference(items, edits));
    }
  });

  it("feeds a 2,000-stroke erase among 10,000 strokes in linear time", () => {
    const ink = Array.from({ length: 10_000 }, (_, n) => stroke(n));
    const feed = new NativeFeed(
      () => "update",
      () => ink,
    );
    feed.refresh();
    const erase = commit(
      ink.slice(0, 2_000).map((item, n) => ({ replace: item.id, items: [stroke(20_000 + n, [1, 0, 0, 1, 9, 0])] })),
      "erase",
    );
    const started = performance.now();
    feed.committed(erase);
    const update = feed.refresh();
    expect(performance.now() - started).toBeLessThan(150);
    // The view already shows its own erase: nothing to send.
    expect(update).toBeUndefined();
    expect(feed.inFlight).toHaveLength(1);
  });
});
