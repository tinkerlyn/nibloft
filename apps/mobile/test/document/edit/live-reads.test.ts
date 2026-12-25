import { afterEach, expect, it, vi } from "vitest";
import { ConnectionError } from "../../../src/connection/errors";
import { DocumentPoller, LIVE_READ_DELAY, LIVE_READ_INTERVAL, PROBE_INTERVAL, SessionRequests, type PolledPage, type RemoteWire } from "../../../src/document/edit/remote";
import { DocumentRequestBudget } from "../../../src/document/edit/send";
import { manualTime } from "./session-fixture";

/** The reads a live room asks for: how soon, how many, and what they leave of the 30 Document requests a minute. */

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

function setup() {
  const time = manualTime();
  const account = new DocumentRequestBudget(time.now);
  const requests = new SessionRequests(account, time.now);
  const log: { kind: "probe" | "read"; page?: string; at: number }[] = [];
  const state = { active: true, failure: undefined as Error | undefined };
  const wire: RemoteWire = {
    changes: async (_generation, _documents, beforeSend) => {
      beforeSend.checkAtDispatch?.();
      log.push({ kind: "probe", at: time.now() });
      return { changed: [], unavailable: [] };
    },
    snapshot: async () => {
      throw new Error("not used");
    },
  };
  const poller = new DocumentPoller({ wire, requests, active: () => state.active, timers: time.timers, clock: time.now });
  stops.push(() => poller.destroy());
  /** An open page that reads as a session does, and has what the server had then. */
  const page = (pageId: string) => {
    const server = { text: 0, shown: 0 };
    const polled: PolledPage = {
      pageId,
      position: () => ({ generation: "g", sequence: "1" }),
      changed: async () => {
        await poller.acquire();
        requests.beforeSend().checkAtDispatch!();
        log.push({ kind: "read", page: pageId, at: time.now() });
        if (state.failure) return;
        server.shown = server.text;
      },
      unavailable: () => undefined,
    };
    /** Someone else typed, and the room says so. */
    const typed = () => {
      const change = ++server.text;
      poller.ask(polled, () => server.shown < change);
    };
    return { polled, server, typed };
  };
  const reads = (name?: string) => log.filter(({ kind, page: id }) => kind === "read" && (!name || id === name)).map(({ at }) => at);
  const probes = () => log.filter(({ kind }) => kind === "probe").map(({ at }) => at);
  return { time, account, requests, log, state, poller, page, reads, probes };
}

it("reads a page a moment after the first change, and stays within the session's requests however much is typed", async () => {
  const f = setup();
  const a = f.page("a");
  f.poller.add(a.polled);
  await f.time.advance(1_000);
  expect(f.probes()).toHaveLength(1);
  const start = f.time.now();
  // Two minutes of typing, a change every 100 milliseconds, longest wait for a change included.
  let longest = 0;
  const waiting: number[] = [];
  for (let at = 0; at < 120_000; at += 100) {
    a.typed();
    waiting.push(f.time.now());
    await f.time.advance(100);
    while (waiting.length > a.server.text - a.server.shown) longest = Math.max(longest, f.time.now() - waiting.shift()!);
  }
  expect(f.reads()[0]).toBe(start + LIVE_READ_DELAY);
  expect(longest).toBeLessThanOrEqual(LIVE_READ_INTERVAL + 100);
  for (const from of f.reads()) expect(f.log.filter(({ at }) => at >= from && at < from + 60_000).length).toBeLessThanOrEqual(10);
  // A page read this often is not probed too, and the account keeps 20 requests a minute for the sender.
  expect(f.probes()).toHaveLength(1);
  expect(f.reads().length).toBe(18);
});

it("does not read for what the page has, and asks once for many changes", async () => {
  const f = setup();
  const a = f.page("a");
  const lacks = vi.fn(() => false);
  f.poller.ask(a.polled, lacks);
  await f.time.advance(PROBE_INTERVAL);
  expect(lacks).toHaveBeenCalledOnce();
  expect(f.reads()).toEqual([]);
  const more = vi.fn(() => true);
  a.typed();
  f.poller.ask(a.polled, more);
  await f.time.advance(LIVE_READ_DELAY);
  expect(more).not.toHaveBeenCalled();
  expect(f.reads()).toHaveLength(1);
});

it("takes the pages others type on in turn", async () => {
  const f = setup();
  const [a, b] = [f.page("a"), f.page("b")];
  for (let at = 0; at < 30_000; at += 500) {
    a.typed();
    b.typed();
    await f.time.advance(500);
  }
  expect(f.log.map(({ page }) => page)).toEqual(["a", "b", "a", "b", "a"]);
});

it("keeps what was asked for while the app is not active, and drops it with the page", async () => {
  const f = setup();
  const [a, b] = [f.page("a"), f.page("b")];
  f.state.active = false;
  a.typed();
  b.typed();
  f.poller.forget(b.polled);
  await f.time.advance(60_000);
  expect(f.log).toEqual([]);
  f.state.active = true;
  await f.time.advance(LIVE_READ_INTERVAL);
  expect(f.log.map(({ page }) => page)).toEqual(["a"]);
  a.typed();
  f.poller.destroy();
  a.typed();
  await f.time.advance(60_000);
  expect(f.log).toHaveLength(1);
});

it("probes a page again after a live read that failed, and at once when the connection returns", async () => {
  const f = setup();
  const a = f.page("a");
  f.poller.add(a.polled);
  await f.time.advance(0);
  f.state.failure = new ConnectionError("timeout");
  a.typed();
  await f.time.advance(PROBE_INTERVAL);
  expect(f.log.map(({ kind }) => kind)).toEqual(["probe", "read", "probe"]);
  // A read that worked stands in for a probe, until the connection returns.
  f.state.failure = undefined;
  a.typed();
  await f.time.advance(PROBE_INTERVAL - 1);
  expect(f.log.map(({ kind }) => kind)).toEqual(["probe", "read", "probe", "read"]);
  f.poller.wake();
  await f.time.advance(0);
  expect(f.log.at(-1)!.kind).toBe("probe");
});

it("lets the sender go first when the account's requests are used up", async () => {
  const f = setup();
  const a = f.page("a");
  // The sender and the downloads made 30 requests in this minute.
  for (let count = 0; count < 30; count++) f.account.take();
  a.typed();
  await f.time.advance(59_000);
  expect(f.reads()).toEqual([]);
  await f.time.advance(2_000);
  expect(f.reads()).toHaveLength(1);
});
