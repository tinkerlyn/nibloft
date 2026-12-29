import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ConnectionError } from "../../src/connection/errors";
import { NotInBulk, type AssetIdentity, type Body, type BodyRequest } from "../../src/downloads/wire";
import { catalog, fixture, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 25_000 });
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const ids = Array.from({ length: 100 }, (_, i) => "p" + String(i).padStart(3, "0"));
const body = (): Body => ({ version: "1", bytes: Uint8Array.of(0, 0), dependencies: [], requiredAssets: [] });

/** A kept space of 100 pages. `answer` decides about each bulk request for texts before it is answered. */
async function open(answer: (requests: readonly BodyRequest[], n: number) => Promise<Map<string, Body | Error> | void> | void = () => {}) {
  const root = makeTestTempDir("nibloft-bulk-");
  cleanup.push(() => removeTestTempDir(root));
  const texts: string[][] = [];
  const lists: string[][] = [];
  const f = await fixture(root, {
    wire: {
      bulk: {
        async documents(requests, _signal, beforeSend) {
          await beforeSend?.();
          beforeSend?.checkAtDispatch?.();
          texts.push(requests.map(({ pageId }) => pageId));
          return (await answer(requests, texts.length)) ?? new Map(requests.map(({ pageId }) => [pageId, body()]));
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
  const statuses = () => new Set(ids.map((id) => f.queue.getStatuses().get(id)));
  return { ...f, texts, lists, pin, statuses };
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

it("lets a page that somebody opens go first", async () => {
  let pane: ReturnType<Awaited<ReturnType<typeof fixture>>["queue"]["openReader"]> | undefined;
  const before: number[] = [];
  const f = await open(async () => {
    if (pane) return;
    pane = f.queue.openReader("elsewhere");
    pane.load();
  });
  const fetch = f.wire.bodies.get("document")!.fetch;
  f.wire.bodies.get("document")!.fetch = async (request) => {
    before.push(f.texts.length);
    return fetch(request);
  };
  await f.pin();
  // It went by itself, after the one bulk request that was on its way.
  expect(f.calls.bodies).toEqual(["elsewhere"]);
  expect(before).toEqual([1]);
  expect(f.queue.getStatuses().get("elsewhere")).toBe("ready");
  expect(f.statuses()).toEqual(new Set(["ready"]));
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

it("asks for each page by itself, slowly, when the server has no bulk route yet", async () => {
  const f = await open(() => {
    throw new ConnectionError("api_error", { status: 404, serverCode: "not_found" });
  });
  await f.pin();
  expect(f.texts).toHaveLength(1);
  // No page is taken for missing, and what typed text needs of the same allowance is left.
  expect(f.calls.bodies).toHaveLength(6);
  expect(f.statuses()).toEqual(new Set(["ready", "queued"]));
  f.tick(61_000);
  await f.queue.settled();
  expect(f.texts).toHaveLength(1);
  expect(f.calls.bodies).toHaveLength(12);
  // An open page doesn't wait for that pace.
  const pane = f.queue.openReader("elsewhere");
  pane.load();
  await f.queue.settled();
  expect(f.queue.getStatuses().get("elsewhere")).toBe("ready");
  pane.close();
});
