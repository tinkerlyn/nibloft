import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { holdLive, LiveCopies, liveTiming, type LiveViewer } from "../../src/database/model/live";
import type { DatabaseSelection } from "../../src/database/model/types";

const { interval, spacing, longest, stopped } = liveTiming;
const board = { databaseId: "board" };
const wiki = { databaseId: "wiki" };

beforeEach(() => void vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** Follows copies on a server that answers after `takes` milliseconds. `asks` holds when each was asked about. */
function setup() {
  let ready = true;
  const start = Date.now();
  const now = () => Date.now() - start;
  const server = { takes: 0, answer: (): "current" | "superseded" | "unavailable" => "current" };
  // To ten milliseconds: a timer of none takes one.
  const asks: [string, number][] = [];
  const running = { now: 0, most: 0 };
  const signals: AbortSignal[] = [];
  const allowed: boolean[] = [];
  const live = new LiveCopies({
    ready: () => ready,
    now,
    ask: async (selection: DatabaseSelection, { signal }, may) => {
      asks.push([selection.databaseId, Math.floor(now() / 10) * 10]);
      signals.push(signal);
      allowed.push(may(undefined as never));
      running.most = Math.max(running.most, ++running.now);
      try {
        if (server.takes)
          await new Promise<void>((done, fail) => {
            const timer = setTimeout(done, server.takes);
            signal.addEventListener("abort", () => (clearTimeout(timer), fail(new ConnectionError("cancelled"))));
          });
        return server.answer();
      } finally {
        running.now--;
      }
    },
  });
  const viewer = (may = true) => ({ allowed: () => may, lost: vi.fn() }) satisfies LiveViewer;
  const turn = (value: boolean) => {
    ready = value;
    live.changed();
  };
  /** When it was asked, in the time that passes now. */
  const during = async (ms: number) => {
    asks.length = 0;
    await vi.advanceTimersByTimeAsync(ms);
    return asks.map(([, at]) => at);
  };
  return { live, server, asks, running, signals, allowed, viewer, turn, during, now };
}

it("asks every four seconds, for as long as somebody looks, and leaves no timer behind", async () => {
  const { live, viewer, during } = setup();
  const stop = live.watch(board, viewer());
  expect(await during(3 * interval)).toEqual([interval, 2 * interval, 3 * interval]);
  stop();
  stop();
  expect(vi.getTimerCount()).toBe(0);
  expect(await during(longest)).toEqual([]);
});

it("asks once for all panes that show the same copy, as long as one is open", async () => {
  const { live, viewer, during, allowed } = setup();
  const first = live.watch(board, viewer(false));
  await vi.advanceTimersByTimeAsync(1_000);
  const second = live.watch({ ...board }, viewer(true));
  expect(await during(interval)).toEqual([interval]);
  // One pane that may see it is enough.
  expect(allowed).toEqual([true]);
  second();
  expect(await during(interval)).toEqual([2 * interval]);
  expect(allowed).toEqual([true, false]);
  first();
  expect(vi.getTimerCount()).toBe(0);
});

it("takes turns between copies, one request at a time and sixty a minute at most", async () => {
  const { live, viewer, server, asks, running, during } = setup();
  server.takes = 30;
  live.watch(board, viewer());
  live.watch(wiki, viewer());
  await during(interval + 100);
  expect(asks).toEqual([
    ["board", interval],
    ["wiki", interval + 30],
  ]);
  for (let i = 0; i < 6; i++) live.watch({ databaseId: "widget " + i }, viewer());
  await during(60_000);
  expect(asks.length).toBeLessThanOrEqual(60_000 / spacing);
  const counts = Map.groupBy(asks, ([id]) => id);
  expect(counts.size).toBe(8);
  for (const times of counts.values()) expect(times.length).toBeGreaterThanOrEqual(6);
  expect(running.most).toBe(1);
});

it("asks less often where an answer takes long", async () => {
  const { live, viewer, server, during } = setup();
  live.watch(board, viewer());
  server.takes = 2_000;
  expect(await during(interval + 2_000 + 8_000)).toEqual([interval, interval + 10_000]);
  server.takes = 30_000;
  await during(10_000 + 30_000);
  // Never more than fifteen seconds of pause on top.
  expect(await during(15_000)).toEqual([interval + 65_000]);
});

it("backs off while asking fails, up to a minute, and is back to normal after one answer", async () => {
  const { live, viewer, server, during, asks } = setup();
  const watched = viewer();
  live.watch(board, watched);
  server.answer = () => {
    throw new ConnectionError("offline");
  };
  await during(5 * 60_000);
  const pauses = asks.slice(1).map(([, at], i) => at - asks[i]![1]);
  expect(pauses).toEqual([8_000, 16_000, 32_000, longest, longest, longest, longest]);
  expect(watched.lost).not.toHaveBeenCalled();
  server.answer = () => "current";
  await during(longest);
  expect(await during(2 * interval)).toHaveLength(2);
});

it("waits as long as the server asks", async () => {
  const { live, viewer, server, during } = setup();
  live.watch(board, viewer());
  server.answer = () => {
    throw new ConnectionError("throttled", { retryAfterMs: 90_000 });
  };
  expect(await during(interval + 90_000)).toEqual([interval, interval + 90_000]);
});

it("asks about a copy over the limit again after five minutes only", async () => {
  const { live, viewer, server, during, asks } = setup();
  live.watch(board, viewer());
  server.answer = () => {
    throw new ConnectionError("api_error", { status: 413, serverCode: "database_projection_too_large" });
  };
  expect(await during(interval + stopped)).toEqual([interval, interval + stopped]);
  // The same when it was over the limit as it was opened.
  live.watch(wiki, viewer(), true);
  await during(stopped - 10);
  expect(asks.filter(([id]) => id === "wiki")).toEqual([]);
  await during(20);
  expect(asks.filter(([id]) => id === "wiki")).toHaveLength(1);
});

it("stops at once in the background or without a connection, and catches up once", async () => {
  const { live, viewer, server, signals, turn, during, now } = setup();
  live.watch(board, viewer());
  live.watch(wiki, viewer());
  server.takes = 500;
  await during(interval + 100);
  turn(false);
  expect(signals.at(-1)!.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
  expect(await during(10 * longest)).toEqual([]);
  server.takes = 0;
  const back = now();
  turn(true);
  turn(true);
  expect(await during(interval - 1)).toEqual([back, back]);
});

it("doesn't start in the background", async () => {
  const { live, viewer, turn, during, now } = setup();
  turn(false);
  live.watch(board, viewer());
  expect(vi.getTimerCount()).toBe(0);
  await during(1_000);
  turn(true);
  expect(await during(0)).toEqual([now()]);
});

it("drops the answer on its way when the last pane closes", async () => {
  const { live, viewer, server, signals, during } = setup();
  const watched = viewer();
  const stop = live.watch(board, watched);
  server.takes = 1_000;
  await during(interval);
  stop();
  expect(signals[0]!.aborted).toBe(true);
  expect(await during(longest)).toEqual([]);
  expect(watched.lost).not.toHaveBeenCalled();
});

it("changes nothing while something is dragged, and asks as soon as it is dropped", async () => {
  const { live, viewer, server, signals, during, now } = setup();
  live.watch(board, viewer());
  server.takes = 1_000;
  await during(interval + 10);
  const [drop, dropOther] = [holdLive(), holdLive()];
  expect(signals[0]!.aborted).toBe(true);
  expect(await during(longest)).toEqual([]);
  drop();
  drop();
  expect(await during(1_000)).toEqual([]);
  const dropped = now();
  dropOther();
  expect(await during(1_000)).toEqual([dropped]);
});

it("asks again soon when something else came between, and gives the copy up after the third time", async () => {
  const { live, viewer, server, during } = setup();
  const watched = viewer();
  live.watch(board, watched);
  const answers = ["superseded", "superseded", "current"] as const;
  let next = 0;
  server.answer = () => answers[next++] ?? "superseded";
  expect(await during(interval + 2 * spacing)).toEqual([interval, interval + spacing, interval + 2 * spacing]);
  expect(watched.lost).not.toHaveBeenCalled();
  expect(await during(longest)).toHaveLength(3);
  expect(watched.lost).toHaveBeenCalledOnce();
});

it("gives a copy up at once when it is no longer available, and follows it again when it is opened again", async () => {
  const { live, viewer, server, during } = setup();
  const watched = viewer();
  const stop = live.watch(board, watched);
  server.answer = () => "unavailable";
  expect(await during(longest)).toHaveLength(1);
  expect(watched.lost).toHaveBeenCalledOnce();
  server.answer = () => "current";
  live.watch(board, viewer());
  stop();
  expect(await during(interval)).toHaveLength(1);
});

it("asks at once about a database that changed just now, also once more when it was being asked about, and then as before", async () => {
  const { live, server, viewer, during, now } = setup();
  live.watch(board, viewer());
  live.watch(wiki, viewer());
  await during(1_000);
  live.soon("board");
  expect(await during(10)).toEqual([1_000]);
  expect(await during(interval - 20)).toHaveLength(1);
  server.takes = 200;
  live.soon("board");
  await during(100);
  live.soon("board");
  const asked = await during(1_000);
  expect(asked).toHaveLength(1);
  expect(asked[0]).toBeLessThanOrEqual(now() - 800);
});

it("leaves a copy that can't be asked about at rest when something of its database has changed", async () => {
  const { live, viewer, server, during } = setup();
  live.watch(board, viewer());
  server.answer = () => {
    throw new Error("offline");
  };
  expect(await during(interval)).toHaveLength(1);
  live.soon("board");
  expect(await during(100)).toEqual([]);
});
