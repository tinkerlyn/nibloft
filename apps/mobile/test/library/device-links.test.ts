import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { expect, it, vi } from "vitest";
import { apiError, ConnectionError } from "../../src/connection/errors";
import { LibraryLinkSync, type LinkTransport } from "../../src/library/links";
import { DiscoveryReplica } from "../../src/library/replica";
import type { MobileLibraryLinksPage } from "../../src/reuse/discovery";
import { acknowledgeDocumentUpdate, appendDocumentUpdate } from "../../src/storage";
import { applyChanges, markReset, readFrames } from "../../src/sync/catalog";
import { catalog, fixture, generation, page } from "../downloads/fixtures";

const context = { session: "session", generation };
const treePage = (id: string) => ({
  ...page(id),
  tree: { section: "space" as const, parentId: null, createdAt: 0, spaceRow: null, sharedGrant: null },
});
const cursor = (position: number) => ({
  generation,
  stream: "libraryLinks" as const,
  position: String(position).padStart(22, "0") + "." + "s".repeat(43),
});
const edge = (id: number, source: string, target: string, graph: "child" | "link" | null = "link", backlink = true) => ({
  op: "upsert" as const,
  link: { id: String(id).padStart(43, "0"), source, target, graph, backlink },
});
const reply = (position: number, fields: Partial<MobileLibraryLinksPage> = {}): MobileLibraryLinksPage => ({
  cursor: cursor(position),
  changes: [],
  more: false,
  revalidating: false,
  ...fields,
});
const reset = (reason: string) => apiError(409, { error: "library_links_reset", reason, message: "Restart" });
const readState = (replica: Awaited<ReturnType<typeof fixture>>["replica"]) =>
  replica.read<{ phase: string; cursor: string | null; attempts: number; reset_attempts: number; retry_at: number }>(
    "SELECT phase, cursor, attempts, reset_attempts, retry_at FROM library_link_sync",
  );
const readEdges = (replica: Awaited<ReturnType<typeof fixture>>["replica"]) =>
  replica.read<{ id: string; source: string; target: string }>("SELECT id, source, target FROM library_links ORDER BY id");

/** Waits for the stream's work in the database, which is real: the fake clock neither drives it nor waits for it. */
async function until(done: () => unknown) {
  const end = performance.now() + 10_000;
  while (!(await done()) && performance.now() < end) await new Promise((resolve) => setImmediate(resolve));
}

async function scenario(
  run: (f: Awaited<ReturnType<typeof fixture>>, start: (page: LinkTransport["page"], supported?: () => boolean) => LibraryLinkSync) => Promise<void>,
) {
  const temp = makeTestTempDir("nibloft-library-device-");
  const f = await fixture(temp);
  let stream: LibraryLinkSync | undefined;
  try {
    await run(f, (page, supported = () => true) => {
      stream?.stop();
      stream = new LibraryLinkSync(f.replica, { supported, page }, () => true);
      stream.start(context);
      return stream;
    });
  } finally {
    stream?.stop();
    vi.useRealTimers();
    await f.close();
    await removeTestTempDir(temp);
  }
}

it("persists pages with their cursor, replays a lost reply and hides revalidating pages through the final operation", async () => {
  await scenario(async ({ replica }, start) => {
    await catalog(replica, ["a", "b", "c"].map(treePage));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const discovery = new DiscoveryReplica(
      replica,
      () => true,
      () => () => {},
      () => true,
    );
    let resolve!: (p: MobileLibraryLinksPage) => void;
    const steps = vi
      .fn<LinkTransport["page"]>()
      .mockResolvedValueOnce(reply(1, { changes: [edge(1, "a", "b")] }))
      .mockRejectedValueOnce(new ConnectionError("offline"))
      .mockResolvedValueOnce(reply(2, { more: true, revalidating: true, changes: [edge(2, "c", "b", "child", false)] }))
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
    const stream = start(steps);
    await vi.advanceTimersByTimeAsync(1);
    expect(await readState(replica)).toMatchObject([{ phase: "ready", cursor: JSON.stringify(cursor(1)) }]);
    expect((await discovery.graphLinks("b", 0, true)).rows).toEqual([{ source: "a", target: "b", kind: "link" }]);
    stream.start(context);
    await vi.advanceTimersByTimeAsync(1);
    expect(steps).toHaveBeenCalledTimes(2);
    expect(await readEdges(replica)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(998);
    expect(steps).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5);
    expect(steps.mock.calls.map(([mark]) => mark)).toEqual([undefined, cursor(1), cursor(1), cursor(2)]);
    expect(await readState(replica)).toMatchObject([{ phase: "revalidating", cursor: JSON.stringify(cursor(2)) }]);
    expect(await readState(replica)).toMatchObject([{ attempts: 0 }]);
    expect(await readEdges(replica)).toHaveLength(2);
    expect(await discovery.backlinks("b", 0)).toMatchObject({ status: "links-updating", rows: [] });
    expect(await discovery.graphLinks("b", 0, true)).toMatchObject({ status: "links-updating", rows: [] });
    resolve(reply(3, { revalidating: true, changes: [{ op: "remove", id: edge(1, "a", "b").link.id }] }));
    await vi.advanceTimersByTimeAsync(1);
    expect(await replica.read("SELECT attempts FROM library_link_sync")).toEqual([{ attempts: 0 }]);
    expect(await readEdges(replica)).toHaveLength(1);
    expect((await discovery.graphLinks("b", 0, true)).rows).toEqual([{ source: "c", target: "b", kind: "child" }]);
    expect((await discovery.graphLinks("b", 0, false)).rows).toEqual([]);
    expect((await discovery.backlinks("b", 0)).rows).toEqual([]);
  });
});

it("retains data on 429, observes increasing delays, clears on reset and stops after the projection limit", async () => {
  await scenario(async ({ replica }, start) => {
    await catalog(replica, ["a", "b"].map(treePage));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const steps = vi
      .fn<LinkTransport["page"]>()
      .mockResolvedValueOnce(reply(1, { changes: [edge(1, "a", "b")] }))
      .mockRejectedValueOnce(apiError(429, { error: "too_many_requests" }, 3_000))
      .mockRejectedValueOnce(apiError(429, { error: "too_many_requests" }, 3_000))
      .mockRejectedValueOnce(reset("access_changed"))
      .mockRejectedValueOnce(reset("cursor_unavailable"))
      .mockRejectedValueOnce(reset("projection_limit"));
    const stream = start(steps);
    await vi.advanceTimersByTimeAsync(1);
    stream.start(context);
    await vi.advanceTimersByTimeAsync(1);
    expect(await readEdges(replica)).toHaveLength(1);
    expect((await readState(replica))[0]?.cursor).toBe(JSON.stringify(cursor(1)));
    // A replacement worker must read the persisted deadline before calling the server.
    start(steps);
    await vi.advanceTimersByTimeAsync(1);
    expect(steps).toHaveBeenCalledTimes(2);
    const firstDelay = (await readState(replica))[0]!.retry_at - Date.now();
    expect(firstDelay).toBeGreaterThanOrEqual(2_998);
    await vi.advanceTimersByTimeAsync(firstDelay - 1);
    expect(steps).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(steps).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5_999);
    expect(steps).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(steps).toHaveBeenCalledTimes(4);
    expect(await readEdges(replica)).toEqual([]);
    expect(await readState(replica)).toMatchObject([{ phase: "initial", cursor: null }]);
    await vi.advanceTimersByTimeAsync(999);
    expect(steps).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(steps).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(steps).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(steps.mock.calls.map(([mark]) => mark)).toEqual([undefined, cursor(1), cursor(1), cursor(1), undefined, undefined]);
    expect(await readState(replica)).toMatchObject([{ phase: "limit", cursor: null }]);
    stream.start(context);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(steps).toHaveBeenCalledTimes(6);
    expect(
      await new DiscoveryReplica(
        replica,
        () => true,
        () => () => {},
        () => true,
      ).backlinks("b", 0),
    ).toMatchObject({
      status: "links-limit",
      rows: [],
    });
  });
});

it("fences an in-flight reply across catalog removal, clears on reset or account scrub, and stops without the discovery flag", async () => {
  await scenario(async ({ replica, manager, account }, start) => {
    await catalog(replica, ["a", "b", "c"].map(treePage));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let resolve!: (p: MobileLibraryLinksPage) => void;
    const steps = vi
      .fn<LinkTransport["page"]>()
      .mockResolvedValueOnce(reply(1, { changes: [edge(1, "a", "b"), edge(2, "c", "a"), edge(3, "c", "b")] }))
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      )
      .mockRejectedValueOnce(reset("access_changed"));
    let supported = true;
    const stream = start(steps, () => supported);
    await vi.advanceTimersByTimeAsync(1);
    stream.start(context);
    await vi.advanceTimersByTimeAsync(1);
    expect(await readEdges(replica)).toHaveLength(3);
    await catalog(replica, ["b", "c"].map(treePage), "2");
    expect(await readState(replica)).toMatchObject([{ phase: "scope", cursor: JSON.stringify(cursor(1)) }]);
    expect(await readEdges(replica)).toEqual([{ id: edge(3, "c", "b").link.id, source: "c", target: "b" }]);
    resolve(reply(2, { changes: [edge(4, "a", "c")] }));
    await vi.advanceTimersByTimeAsync(1);
    expect(await readEdges(replica)).toHaveLength(1);
    expect((await readState(replica))[0]?.cursor).toBe(JSON.stringify(cursor(1)));
    const other = await manager.open({ ...account, accountId: "another" });
    try {
      expect(await readEdges(other)).toEqual([]);
      expect(await readState(other)).toEqual([]);
    } finally {
      await other.close();
    }
    await replica.write((tx) => markReset(tx, "generation_changed"));
    expect(await readEdges(replica)).toEqual([]);
    expect(await readState(replica)).toEqual([]);
    stream.stop();
    await catalog(replica, ["b", "c"].map(treePage), "3");
    steps.mockResolvedValueOnce(reply(3, { changes: [edge(5, "c", "b")] }));
    stream.start(context);
    await vi.advanceTimersByTimeAsync(5);
    // The restart was refused once, so the subsequent request uses the empty cursor.
    await vi.advanceTimersByTimeAsync(1_001);
    expect(await readEdges(replica)).toHaveLength(1);
    supported = false;
    stream.start(context);
    await vi.advanceTimersByTimeAsync(1);
    expect(await readEdges(replica)).toEqual([]);
    expect(await readState(replica)).toEqual([]);
    supported = true;
    steps.mockResolvedValueOnce(reply(4, { changes: [edge(6, "c", "b")] }));
    stream.start(context);
    await vi.advanceTimersByTimeAsync(1);
    expect(await readEdges(replica)).toHaveLength(1);
    await replica.write((tx) => tx.run({ table: "sync_catalog" }, "DELETE FROM sync_catalog"));
    expect(await readEdges(replica)).toEqual([]);
    expect(await readState(replica)).toEqual([]);
  });
});

it("clears both links and cursor when a catalog delta is committed under a new session", async () => {
  await scenario(async ({ replica }, start) => {
    await catalog(replica, ["a", "b"].map(treePage));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    start(vi.fn<LinkTransport["page"]>().mockResolvedValue(reply(1, { changes: [edge(1, "a", "b")] })));
    await vi.advanceTimersByTimeAsync(1);
    expect(await readEdges(replica)).toHaveLength(1);
    expect(await readState(replica)).toMatchObject([{ phase: "ready", cursor: JSON.stringify(cursor(1)) }]);

    const frames = await replica.readSnapshot(readFrames);
    await applyChanges(
      replica,
      "renewed-session",
      frames,
      {
        changes: [],
        watermark: { incarnation: generation, seq: "2", frameCount: frames.length, proof: "x".repeat(43) },
        cursor: { stream: "catalog", generation, position: "done" },
      },
      Date.now(),
    );
    expect(await replica.read("SELECT session FROM sync_catalog")).toEqual([{ session: "renewed-session" }]);
    expect(await readEdges(replica)).toEqual([]);
    expect(await readState(replica)).toEqual([]);
  });
});

it("rejects a reply for a removed page when an initial pull keeps the same phase and cursor", async () => {
  await scenario(async ({ replica, queue }, start) => {
    await catalog(replica, ["a", "b", "c"].map(treePage));
    await queue.settled();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const timers = vi.spyOn(globalThis, "setTimeout");
    const set = (wait: number) => timers.mock.calls.filter(([, ms]) => ms === wait).length;
    const next = Promise.withResolvers<MobileLibraryLinksPage>();
    const steps = vi
      .fn<LinkTransport["page"]>()
      .mockResolvedValueOnce(reply(1, { more: true, changes: [edge(1, "c", "b")] }))
      .mockReturnValueOnce(next.promise)
      .mockResolvedValueOnce(reply(3));
    start(steps);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => set(0) > 1);
    await vi.advanceTimersByTimeAsync(4);
    await until(() => steps.mock.calls.length > 1);
    expect(steps).toHaveBeenCalledTimes(2);
    const pending = await readState(replica);
    expect(pending).toMatchObject([{ phase: "initial", cursor: JSON.stringify(cursor(1)) }]);

    await catalog(replica, ["b", "c"].map(treePage), "2");
    // The download queue rereads the new catalog on this replica. Its real file checks would hold the refused
    // reply's write, and so the retry it schedules, until after the fake clock has moved.
    await queue.settled();
    expect(await readState(replica)).toEqual(pending);
    next.resolve(reply(2, { changes: [edge(2, "a", "b")] }));
    // The stream refuses the reply and sets a timer to ask again.
    await until(() => set(100) > 0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await readEdges(replica)).toEqual([{ id: edge(1, "c", "b").link.id, source: "c", target: "b" }]);
    expect(await readState(replica)).toEqual(pending);
    await vi.advanceTimersByTimeAsync(100);
    await until(async () => (await readState(replica))[0]?.phase === "ready");
    expect(steps.mock.calls[2]?.[0]).toEqual(cursor(1));
    expect(await readState(replica)).toMatchObject([{ phase: "ready", cursor: JSON.stringify(cursor(3)) }]);
  });
});

it("polls until indexing finishes and overlays dirty document links with hierarchy precedence", async () => {
  await scenario(async ({ replica }, start) => {
    await catalog(replica, ["a", "b", "c", "d"].map(treePage));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const discovery = new DiscoveryReplica(
      replica,
      () => true,
      () => () => {},
      () => true,
    );
    const steps = vi
      .fn<LinkTransport["page"]>()
      .mockResolvedValueOnce(
        reply(1, {
          indexing: true,
          changes: [
            edge(1, "a", "b"),
            edge(2, "a", "c", "child", false),
            edge(3, "a", "c"),
            edge(4, "d", "b", null),
            edge(5, "a", "b", null),
            edge(6, "d", "c", "child", false),
            edge(7, "b", "b", null),
          ],
        }),
      )
      .mockResolvedValueOnce(reply(2));
    start(steps);
    await vi.advanceTimersByTimeAsync(1);
    expect(steps).toHaveBeenCalledTimes(1);
    expect((await discovery.graphLinks("a", 0, true)).rows).toEqual([
      { source: "a", target: "b", kind: "link" },
      { source: "a", target: "c", kind: "child" },
    ]);
    expect((await discovery.graphLinks("b", 0, true)).rows).toEqual([{ source: "a", target: "b", kind: "link" }]);
    expect((await discovery.backlinks("b", 0)).rows.map(({ page }) => page.id)).toEqual(["a", "d"]);
    await vi.advanceTimersByTimeAsync(999);
    expect(steps).toHaveBeenCalledTimes(2);
    expect(steps.mock.calls[1]?.[0]).toEqual(cursor(1));
    expect((await discovery.backlinks("c", 0)).rows.map(({ page }) => page.id)).toEqual(["a"]);
    await replica.write(function* (tx) {
      yield* tx.run(
        { table: "download_pages" },
        "INSERT INTO download_pages(page_id, kind, generation, version, body, bytes) VALUES ('a', 'document', ?, '1', x'0000', 2)",
        [generation],
      );
      yield* tx.run({ table: "discovery_links" }, "INSERT INTO discovery_links VALUES ('a', 'c'), ('a', 'd')");
      yield* appendDocumentUpdate(tx, { pageId: "a", operationId: "edit", origin: "local", bytes: Uint8Array.of(0, 0) });
    });
    expect((await discovery.graphLinks("a", 0, true)).rows).toEqual([
      { source: "a", target: "c", kind: "child" },
      { source: "a", target: "d", kind: "link" },
    ]);
    expect((await discovery.graphLinks("a", 0, false)).rows).toEqual([{ source: "a", target: "d", kind: "link" }]);
    expect((await discovery.backlinks("b", 0)).rows.map(({ page }) => page.id)).toEqual(["d"]);
    expect((await discovery.backlinks("d", 0)).rows.map(({ page }) => page.id)).toEqual(["a"]);
    await replica.write((tx) => acknowledgeDocumentUpdate(tx, "a", "edit"));
    expect((await discovery.backlinks("d", 0)).rows).toEqual([]);
  });
});

it("pulls 50,000 links in 196 committed pages while yielding between transactions", async () => {
  await scenario(async ({ replica }, start) => {
    const pages = Array.from({ length: 5_000 }, (_, i) => treePage("p" + i));
    await catalog(replica, pages);
    const requests: { previous: Parameters<LinkTransport["page"]>[0]; yieldedAfter: number }[] = [];
    let yieldedAfter = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      start(async (previous) => {
        requests.push({ previous, yieldedAfter });
        const requestNumber = requests.length;
        // A timer queued here must run before the next page request. Check
        // order so host scheduling and synchronous SQLite cannot skew the result.
        timer = setTimeout(() => {
          yieldedAfter = requestNumber;
        }, 0);
        const first = (requestNumber - 1) * 256;
        const end = Math.min(50_000, first + 256);
        return reply(requestNumber, {
          more: end < 50_000,
          changes: Array.from({ length: end - first }, (_, index) => {
            const id = first + index;
            return edge(id, "p" + Math.floor(id / 10), "p" + ((Math.floor(id / 10) + 1 + (id % 10)) % 5000));
          }),
        });
      });
      const discovery = new DiscoveryReplica(
        replica,
        () => true,
        () => () => {},
        () => true,
      );
      const duringPull = await discovery.catalog();
      expect(duringPull.pages).toHaveLength(5_000);
      expect(requests.length).toBeLessThan(196);
      await vi.waitFor(async () => expect(await replica.read("SELECT count(*) AS count FROM library_links")).toEqual([{ count: 50_000 }]), {
        timeout: 25_000,
      });
      expect(requests).toEqual(
        Array.from({ length: 196 }, (_, i) => ({ previous: i ? cursor(i) : undefined, yieldedAfter: i })),
      );
      expect(await readState(replica)).toMatchObject([{ phase: "ready", cursor: JSON.stringify(cursor(196)) }]);
      expect((await discovery.graphLinks("p0", 0, true)).rows).toHaveLength(8);
    } finally {
      clearTimeout(timer);
    }
  });
});

it.each([
  apiError(401, { error: "unauthorized" }),
  apiError(403, { error: "forbidden" }),
  new ConnectionError("session_expired"),
  new ConnectionError("session_revoked"),
])("stops automatic link attempts on %s", async (failure) => {
  await scenario(async ({ replica }, start) => {
    await catalog(replica, ["a", "b"].map(treePage));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const steps = vi.fn<LinkTransport["page"]>().mockRejectedValue(failure);
    start(steps);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(steps).toHaveBeenCalledTimes(1);
    expect(await replica.read("SELECT attempts FROM library_link_sync")).toEqual([{ attempts: 0 }]);
  });
});

it("fences an outstanding reply when its committed cursor was replaced", async () => {
  await scenario(async ({ replica }, start) => {
    await catalog(replica, ["a", "b", "c"].map(treePage));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let resolve!: (p: MobileLibraryLinksPage) => void;
    const steps = vi
      .fn<LinkTransport["page"]>()
      .mockResolvedValueOnce(reply(1))
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      )
      .mockResolvedValueOnce(reply(6, { changes: [edge(2, "c", "b")] }));
    const stream = start(steps);
    await vi.advanceTimersByTimeAsync(1);
    stream.start(context);
    await vi.advanceTimersByTimeAsync(1);
    await replica.write((tx) => tx.run({ table: "library_link_sync" }, "UPDATE library_link_sync SET cursor = ?", [JSON.stringify(cursor(5))]));
    resolve(reply(2, { changes: [edge(1, "a", "b")] }));
    await vi.advanceTimersByTimeAsync(1);
    expect(await readEdges(replica)).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(steps.mock.calls[2]?.[0]).toEqual(cursor(5));
    expect((await readEdges(replica)).map(({ source }) => source)).toEqual(["c"]);
  });
});

it("restarts an invalid continuation and pauses after repeated route failures until Retry", async () => {
  await scenario(async ({ replica }, start) => {
    await catalog(replica, ["a", "b"].map(treePage));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const steps = vi
      .fn<LinkTransport["page"]>()
      .mockResolvedValueOnce(reply(1, { changes: [edge(1, "a", "b")] }))
      .mockRejectedValueOnce(apiError(400, { error: "invalid_input" }))
      .mockRejectedValueOnce(apiError(500, { error: "server_error" }))
      .mockRejectedValueOnce(apiError(404, { error: "not_found" }))
      .mockRejectedValueOnce(apiError(500, { error: "server_error" }))
      .mockRejectedValueOnce(apiError(500, { error: "server_error" }))
      .mockResolvedValueOnce(reply(2, { changes: [edge(2, "a", "b")] }));
    const stream = start(steps);
    await vi.advanceTimersByTimeAsync(1);
    stream.start(context);
    await vi.advanceTimersByTimeAsync(1);
    expect(await readState(replica)).toMatchObject([{ phase: "initial", cursor: null }]);
    expect(await readEdges(replica)).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(steps.mock.calls.map(([mark]) => mark)).toEqual([undefined, cursor(1), undefined, undefined, undefined, undefined]);
    expect(
      await new DiscoveryReplica(
        replica,
        () => true,
        () => () => {},
        () => true,
      ).backlinks("b", 0),
    ).toMatchObject({
      status: "ready",
      linkNotice: "failed",
      rows: [],
    });
    stream.retry();
    await vi.advanceTimersByTimeAsync(1);
    expect(await readState(replica)).toMatchObject([{ phase: "ready", cursor: JSON.stringify(cursor(2)) }]);
  });
});

it("recovers isolated route failures, a timeout and a throttle throughout one long pull", async () => {
  await scenario(async ({ replica }, start) => {
    await catalog(replica, ["a", "b"].map(treePage));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const unavailable = apiError(503, { error: "server_error" });
    const steps = vi
      .fn<LinkTransport["page"]>()
      .mockRejectedValueOnce(unavailable)
      .mockResolvedValueOnce(reply(1, { more: true, changes: [edge(1, "a", "b")] }))
      .mockRejectedValueOnce(new ConnectionError("timeout"))
      .mockResolvedValueOnce(reply(2, { more: true, changes: [edge(2, "a", "b")] }))
      .mockRejectedValueOnce(apiError(429, { error: "too_many_requests" }, 3_000))
      .mockResolvedValueOnce(reply(3, { more: true, changes: [edge(3, "a", "b")] }))
      .mockRejectedValueOnce(unavailable)
      .mockResolvedValueOnce(reply(4, { changes: [edge(4, "a", "b")] }));
    start(steps);
    await vi.advanceTimersByTimeAsync(1);
    for (const [index, delay] of [1_000, 1_000, 3_000, 1_000].entries()) {
      const [state] = await readState(replica);
      expect(state).toMatchObject({ phase: "initial", attempts: 1, reset_attempts: 0 });
      const remaining = state!.retry_at - Date.now();
      expect(remaining).toBeGreaterThanOrEqual(delay - 5);
      expect(remaining).toBeLessThanOrEqual(delay);
      await vi.advanceTimersByTimeAsync(remaining - 1);
      expect(steps).toHaveBeenCalledTimes(index * 2 + 1);
      await vi.advanceTimersByTimeAsync(5);
    }
    expect(steps.mock.calls.map(([mark]) => mark)).toEqual([undefined, undefined, cursor(1), cursor(1), cursor(2), cursor(2), cursor(3), cursor(3)]);
    expect(await readState(replica)).toMatchObject([{ phase: "ready", attempts: 0, reset_attempts: 0 }]);
    expect(await readEdges(replica)).toHaveLength(4);
  });
});

it("retains the reset streak through a partial page, then clears it when a whole pull succeeds", async () => {
  await scenario(async ({ replica }, start) => {
    await catalog(replica, ["a", "b"].map(treePage));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const steps = vi
      .fn<LinkTransport["page"]>()
      .mockRejectedValueOnce(reset("access_changed"))
      .mockResolvedValueOnce(reply(1, { more: true, changes: [edge(1, "a", "b")] }))
      .mockRejectedValueOnce(reset("cursor_unavailable"))
      .mockResolvedValueOnce(reply(2, { changes: [edge(2, "a", "b")] }));
    start(steps);
    await vi.advanceTimersByTimeAsync(1);
    expect(await readState(replica)).toMatchObject([{ attempts: 0, reset_attempts: 1 }]);
    await vi.advanceTimersByTimeAsync(1_005);
    const [state] = await readState(replica);
    expect(state).toMatchObject({ cursor: null, attempts: 0, reset_attempts: 2 });
    const remaining = state!.retry_at - Date.now();
    expect(remaining).toBeGreaterThanOrEqual(1_995);
    await vi.advanceTimersByTimeAsync(remaining - 1);
    expect(steps).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(steps.mock.calls.map(([mark]) => mark)).toEqual([undefined, undefined, cursor(1), undefined]);
    expect(await readState(replica)).toMatchObject([{ phase: "ready", attempts: 0, reset_attempts: 0 }]);
  });
});
