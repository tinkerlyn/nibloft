import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ConnectionError } from "../../src/connection/errors";
import { NotInBulk, type AssetIdentity, type Body, type BodyRequest } from "../../src/downloads/wire";
import { catalog, fixture, hash, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 25_000 });
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const ids = Array.from({ length: 100 }, (_, i) => "p" + String(i).padStart(3, "0"));
const body = (): Body => ({ version: "1", bytes: Uint8Array.of(0, 0), dependencies: [], requiredAssets: [] });

/** A kept space of 100 pages. `answer` decides about each bulk request for texts before it is answered. */
async function open(answer: (requests: readonly BodyRequest[], n: number, signal: AbortSignal) => Promise<Map<string, Body | Error> | void> | void = () => {}) {
  const root = makeTestTempDir("nibloft-bulk-");
  cleanup.push(() => removeTestTempDir(root));
  const texts: string[][] = [];
  const lists: string[][] = [];
  const f = await fixture(root, {
    wire: {
      bulk: {
        async documents(requests, signal, beforeSend) {
          await beforeSend?.();
          beforeSend?.checkAtDispatch?.();
          texts.push(requests.map(({ pageId }) => pageId));
          return (await answer(requests, texts.length, signal)) ?? new Map(requests.map(({ pageId }) => [pageId, body()]));
        },
        async manifests(requests, _signal, beforeSend) {
          await beforeSend?.();
          beforeSend?.checkAtDispatch?.();
          lists.push(requests.map(({ pageId }) => pageId));
          return new Map(requests.map(({ pageId }) => [pageId, [] as AssetIdentity[]]));
        },
      },
    },
  });
  cleanup.push(f.close);
  await catalog(f.replica, [space(), page("elsewhere", "other"), space("other"), ...ids.map((id) => page(id))]);
  const pin = async () => {
    await f.queue.pin({ kind: "space", id: "w" }, true);
    await f.queue.settled();
  };
  /** A second at a time, for ten minutes at most. */
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 600 && !done(); i++) {
      f.tick(1_000);
      await f.queue.settled();
    }
    expect(done()).toBe(true);
  };
  const statuses = () => new Set(ids.map((id) => f.queue.getStatuses().get(id)));
  return { ...f, texts, lists, pin, until, statuses };
}

it("asks for texts and file lists of kept pages together, each page once", async () => {
  const f = await open();
  await f.pin();
  expect(f.statuses()).toEqual(new Set(["ready"]));
  expect(f.texts.map(({ length }) => length)).toEqual([32, 32, 32, 4]);
  expect(f.texts.flat().sort()).toEqual(ids);
  expect(f.lists.flat().sort()).toEqual(ids);
  expect(f.calls.bodies).toEqual([]);
  expect(f.calls.manifests).toEqual([]);
});

it("lets a page that somebody opens go first, one that is kept too", async () => {
  for (const opened of ["elsewhere", ids[99]!]) {
    let pane: ReturnType<Awaited<ReturnType<typeof fixture>>["queue"]["openReader"]> | undefined;
    const before: number[] = [];
    const f = await open(async () => {
      if (pane) return;
      pane = f.queue.openReader(opened);
      pane.load();
    });
    const fetch = f.wire.bodies.get("document")!.fetch;
    f.wire.bodies.get("document")!.fetch = async (request) => {
      before.push(f.texts.length);
      return fetch(request);
    };
    await f.pin();
    // It went by itself, after the one bulk request that was on its way.
    expect(f.calls.bodies).toEqual([opened]);
    expect(before).toEqual([1]);
    expect(f.queue.getStatuses().get(opened)).toBe("ready");
    expect(f.statuses()).toEqual(new Set(["ready"]));
    pane!.close();
  }
});

it("lets a page that somebody opens go before the files of kept pages", async () => {
  const f = await open();
  const file = (id: string) => new TextEncoder().encode("File of " + id);
  f.wire.bulk!.manifests = async (requests) =>
    new Map(requests.map(({ pageId }) => [pageId, [{ id: "file-" + pageId, hash: hash(file(pageId)), size: file(pageId).length, reason: null }]]));
  const files: string[] = [];
  let before: number | undefined;
  let pane: ReturnType<typeof f.queue.openReader> | undefined;
  f.wire.chunk = async ({ pageId }, _asset, offset, length) => {
    files.push(pageId);
    if (files.length === 5) {
      pane = f.queue.openReader("elsewhere");
      pane.load();
    }
    return { bytes: file(pageId).subarray(offset, offset + length), restart: false };
  };
  const fetch = f.wire.bodies.get("document")!.fetch;
  f.wire.bodies.get("document")!.fetch = async (request) => {
    before = files.length;
    return fetch(request);
  };
  await f.pin();
  // Only the files that were on their way.
  expect(before).toBeGreaterThanOrEqual(5);
  expect(before).toBeLessThan(10);
  expect(files.length).toBeGreaterThan(20);
  expect(f.queue.getStatuses().get("elsewhere")).toBe("ready");
  pane!.close();
});

it("stops asking when the server refuses, until the time it says, and shows no problem meanwhile", async () => {
  const f = await open((_requests, n) => {
    if (n === 2) throw new ConnectionError("throttled", { status: 429, retryAfterMs: 30_000 });
  });
  await f.pin();
  expect(f.texts).toHaveLength(2);
  expect(f.statuses()).toEqual(new Set(["ready", "queued"]));
  f.tick(29_000);
  await f.queue.settled();
  expect(f.texts).toHaveLength(2);
  f.tick(1_000);
  await f.queue.settled();
  expect(f.statuses()).toEqual(new Set(["ready"]));
  // No page was asked for again that had its text.
  const asked = f.texts.flatMap((batch, i) => (i === 1 ? [] : batch));
  expect(asked.sort()).toEqual(ids);
});

it("says that something is the matter after three failures in a row, and tries again when asked, or when the connection is back", async () => {
  let broken = true;
  const f = await open(() => {
    if (broken) throw new ConnectionError("server_error", { status: 503 });
  });
  await f.pin();
  expect(f.statuses()).toEqual(new Set(["queued"]));
  for (const wait of [2_000, 4_000]) {
    f.tick(wait);
    await f.queue.settled();
  }
  expect(f.texts).toHaveLength(3);
  expect(f.queue.getSnapshot().pages.get(ids[0]!)?.readiness).toEqual({ status: "incomplete", reason: "network" });
  // A tap on "Try again" doesn't wait for the time it had come to.
  await f.queue.retry(ids[0]!);
  await f.queue.settled();
  expect(f.texts).toHaveLength(4);
  broken = false;
  f.network("offline");
  await f.queue.settled();
  f.network("online");
  await f.queue.settled();
  expect(f.statuses()).toEqual(new Set(["ready"]));
});

it("asks for a page by itself when a bulk answer can't carry it, and keeps the others", async () => {
  const large = ids[5]!;
  const f = await open((requests) => Promise.resolve(new Map(requests.map(({ pageId }) => [pageId, pageId === large ? new NotInBulk() : body()]))));
  await f.pin();
  expect(f.statuses()).toEqual(new Set(["ready"]));
  expect(f.calls.bodies).toEqual([large]);
  expect(f.texts.flat().filter((id) => id === large)).toHaveLength(1);
});

it("takes a refused bulk request for a failure of the request, says so after three, and passes it on to no page", async () => {
  for (const [status, serverCode] of [[403, "forbidden"], [404, "not_found"]] as const) {
    const f = await open(() => {
      throw new ConnectionError("api_error", { status, serverCode });
    });
    await f.pin();
    expect(f.statuses()).toEqual(new Set(["queued"]));
    for (const wait of [2_000, 4_000]) {
      f.tick(wait);
      await f.queue.settled();
    }
    expect(f.texts).toHaveLength(3);
    expect(f.queue.getSnapshot().pages.get(ids[0]!)?.readiness).toEqual({ status: "incomplete", reason: "network" });
    // No page is asked for by itself, nor marked: such an answer to a page of its own locks its unsent text.
    expect(f.calls.bodies).toEqual([]);
    const marked = await f.replica.read<{ n: number }>("SELECT count(*) AS n FROM download_pages WHERE reason IS NOT NULL OR attempts > 0");
    expect(marked[0]!.n).toBe(0);
  }
});

const timedOut = () => new ConnectionError("timeout");

it("asks for half as many texts after a request that took too long, down to one, and for more again when answers come fast", async () => {
  let most = 3;
  const f = await open((requests) => {
    if (requests.length > most) throw timedOut();
    // Slow enough to stay with this size.
    f.advance(5_000);
  });
  await f.pin();
  await f.until(() => f.texts.length >= 8);
  expect(f.texts.slice(0, 8).map(({ length }) => length)).toEqual([32, 16, 8, 4, 2, 2, 2, 2]);
  most = 1;
  await f.until(() => f.texts.at(-1)!.length === 1);
  const before = f.statuses();
  expect(before).toEqual(new Set(["ready", "queued"]));
  await f.until(() => f.statuses().size === 1);
  expect(f.statuses()).toEqual(new Set(["ready"]));
  expect(f.calls.bodies).toEqual([]);
});

it("grows back to full requests on a connection that is fast again", async () => {
  const f = await open((_requests, n) => {
    if (n <= 3) throw timedOut();
  });
  await f.pin();
  await f.until(() => f.statuses().size === 1 && f.statuses().has("ready"));
  expect(f.texts.map(({ length }) => length)).toEqual([32, 16, 8, 4, 8, 16, 32, 32, 8]);
});

it("lets the others go on when one text takes too long even by itself", async () => {
  const heavy = ids[0]!;
  const f = await open((requests) => {
    if (requests.some(({ pageId }) => pageId === heavy)) throw timedOut();
  });
  await f.pin();
  await f.until(() => ids.slice(1).every((id) => f.queue.getStatuses().get(id) === "ready"));
  // It is asked for again, after longer and longer.
  expect(f.queue.getStatuses().get(heavy)).not.toBe("ready");
  expect(f.texts.filter((batch) => batch.includes(heavy)).length).toBeLessThan(20);
});

it("gives up a bulk request that takes long when somebody opens a page, and asks for its texts afterwards", async () => {
  let pane: ReturnType<Awaited<ReturnType<typeof fixture>>["queue"]["openReader"]> | undefined;
  const f = await open((_requests, n, signal) => {
    if (n > 1) return;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    pane = f.queue.openReader("elsewhere");
    pane.load();
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new ConnectionError("cancelled")));
      vi.advanceTimersByTime(3_000);
      vi.useRealTimers();
    });
  });
  await f.pin();
  expect(f.calls.bodies).toEqual(["elsewhere"]);
  expect(f.queue.getStatuses().get("elsewhere")).toBe("ready");
  expect(f.texts.map(({ length }) => length)).toEqual([32, 32, 32, 32, 4]);
  expect(f.statuses()).toEqual(new Set(["ready"]));
  pane!.close();
});

it("asks at once for what failed for want of a connection when that is back", async () => {
  const lost = ids[7]!;
  let away = true;
  const f = await open((requests) =>
    Promise.resolve(new Map(requests.map(({ pageId }) => [pageId, away && pageId === lost ? new ConnectionError("server_error", { status: 503 }) : body()]))),
  );
  await f.pin();
  // Its wait has grown to minutes.
  for (let i = 0; i < 6; i++) {
    f.tick(10 * 60_000);
    await f.queue.settled();
  }
  expect(f.queue.getSnapshot().pages.get(lost)?.readiness).toEqual({ status: "incomplete", reason: "network" });
  const asked = f.texts.length;
  away = false;
  f.queue.wake();
  await f.queue.settled();
  expect(f.texts).toHaveLength(asked);
  f.network("offline");
  await f.queue.settled();
  f.network("online");
  await f.queue.settled();
  expect(f.queue.getStatuses().get(lost)).toBe("ready");
});
