import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import type { SurfaceItemsPage, SurfaceManifest } from "../../src/reuse/surface";
import { NativeFeed } from "../../src/ink/feed";
import type { InkCommit, InkItem, InkUpdate, SurfaceInkItem } from "../../src/ink/store";
import { strokeItems, SurfaceInkSync } from "../../src/ink/sync/surface";
import { ReplicaManager } from "../../src/storage/manager";
import { catalog, generation, page } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(bytes) }));

const scopeId = "0190a0a0-0000-7000-8000-000000000001";
const stroke = (n: number): SurfaceInkItem => ({ id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, payload: { data: "TkkBQAABKAABAAAA" } });
const ids = (items: readonly InkItem[]) => items.map(({ id }) => Number(id.slice(-12)));

const manifest = (seq: number): SurfaceManifest =>
  ({
    pageId: "page",
    pageType: "notebook",
    schemaVersion: 1,
    epoch: { incarnation: generation, generation: 1 },
    seq,
    lowWater: 0,
    scopes: [
      {
        id: scopeId,
        kind: "sheet",
        order: "a0",
        height: 1414.2,
        paper: null,
        rev: 1,
        seq,
        itemSeq: seq,
        itemCount: 0,
        createdAt: "",
        updatedAt: "",
        deletedAt: null,
      },
    ],
    itemTypes: ["stroke"],
    limits: { opsPerRequest: 200 },
    actions: { edit: true },
  }) as unknown as SurfaceManifest;

type Feed = {
  committed(commit: InkCommit): void;
  refresh(): InkUpdate | undefined;
  settle(id: string, refused: boolean): InkUpdate | undefined;
};

/** The feed before the fast-stroke fix: send the items whenever their IDs differ from the view's. */
function legacyFeed(source: () => readonly InkItem[]): Feed {
  let shown: readonly InkItem[] = [];
  let sent = false;
  let n = 0;
  const next = () => {
    const items = source();
    if (sent && ids(shown).join() === ids(items).join()) return undefined;
    sent = true;
    shown = items;
    return { id: `legacy${++n}`, clear: true, edits: [{ items }] };
  };
  return {
    committed: (commit) => {
      shown = [...shown, ...commit.edits.flatMap((edit) => edit.items)];
    },
    refresh: next,
    settle: () => undefined,
  };
}

/**
 * The page's wiring of native commits, the journal and the native feed (pages.tsx), with the real surface engine on
 * a real SQLite replica. Strokes drawn in quick succession while a pull lands are journalled in drawing order, and no
 * update sent to the native view lacks a stroke it already shows.
 *
 * `render`: what the feed reads. "engine" reads the engine's current items (the page now); "rendered" reads the
 * items of the last React render, which catches up with the engine only after a macrotask (the page before).
 */
async function drawFast(makeFeed: (source: () => readonly InkItem[]) => Feed, render: "engine" | "rendered" = "engine") {
  const root = await mkdtemp(join(tmpdir(), "ink-feed-"));
  const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open({
    canonicalOrigin: "https://nibloft.example.test",
    instanceId: "0123456789abcdef0123456789abcdef",
    accountId: "owner",
  });
  const remote = { ...stroke(90), scopeId, type: "stroke", order: "Zz", rev: 1 };
  const transport = {
    manifest: vi.fn(async () => ({ notModified: false as const, manifest: manifest(1), etag: "1" })),
    items: vi.fn(
      async (): Promise<SurfaceItemsPage> =>
        ({
          scopeId,
          epoch: { incarnation: generation, generation: 1 },
          mode: "full",
          items: [remote],
          deleted: [],
          next: null,
          cursor: 1,
        }) as unknown as SurfaceItemsPage,
    ),
    ops: vi.fn(async () => {
      throw new Error("offline");
    }),
  };
  try {
    await catalog(replica, [{ ...page("page"), pageType: "notebook" }]);
    await replica.write(tx => tx.run({ table: "surface_ink_heads" }, "INSERT INTO surface_ink_heads VALUES ('page', ?, NULL)", [JSON.stringify(manifest(0))]));
    const engine = new SurfaceInkSync(replica, "page", transport);
    await engine.load();
    const current = () => strokeItems(engine.getSnapshot().items, scopeId);
    let rendered = current();
    const feed = makeFeed(render === "engine" ? current : () => rendered);
    // The strokes drawn so far: the native view shows each from the moment the Pencil lifts.
    const drawn: number[] = [];
    const violations: string[] = [];
    let native: InkItem[] = [];
    const deliver = (update: InkUpdate | undefined) => {
      if (!update?.clear) return;
      native = [...update.edits[0]!.items];
      const missing = drawn.filter((n) => !ids(native).includes(n));
      if (missing.length) violations.push(`update ${update.id} drops ${missing.join(", ")}`);
    };
    const detach = engine.subscribe(() => {
      if (render === "engine") return deliver(feed.refresh());
      // React renders the published snapshot a little later.
      setTimeout(() => {
        rendered = current();
        deliver(feed.refresh());
      }, 0);
    });
    deliver(feed.refresh());

    const draw = (item: SurfaceInkItem): Promise<unknown> => {
      const commit: InkCommit = { id: `c${item.id}`, endedAtMs: 0, kind: "stroke", edits: [{ items: [item] }], scripted: false };
      drawn.push(Number(item.id.slice(-12)));
      native = [...native, item];
      feed.committed(commit);
      return engine.commit(scopeId, commit.edits).then(() => deliver(feed.settle(commit.id, false)));
    };

    // Three strokes in quick succession, a pull landing between them, then one more stroke.
    const first = draw(stroke(1));
    const second = draw(stroke(2));
    const pull = engine.pull();
    const third = draw(stroke(3));
    await Promise.all([first, second, pull, third]);
    await draw(stroke(4));
    await new Promise((resolve) => setTimeout(resolve, 10));
    detach();
    return { violations, native: ids(native), journalled: ids(strokeItems(engine.getSnapshot().items, scopeId)), pending: engine.getSnapshot().pending };
  } finally {
    await replica.close();
    await removeTestTempDir(root);
  }
}

const nativeFeed = (source: () => readonly InkItem[]) => {
  let n = 0;
  return new NativeFeed(() => `u${++n}`, source);
};

it("never drops a fast stroke from the native view while journalling and pulling", async () => {
  const result = await drawFast(nativeFeed);
  expect(result.violations).toEqual([]);
  expect(result.native).toEqual([90, 1, 2, 3, 4]);
  expect(result.journalled).toEqual([90, 1, 2, 3, 4]);
  expect(result.pending).toBe(4);
});

it("drops a fast stroke when the feed reads a React render that lags the engine (why the feed reads the engine)", async () => {
  // A commit settles after the engine published but before React rendered that snapshot. Settling against the
  // rendered items, as the page did, sent an update without the stroke that had just been journalled.
  const lagging = await drawFast(nativeFeed, "rendered");
  expect(lagging.violations.length).toBeGreaterThan(0);
  expect(lagging.journalled).toEqual([90, 1, 2, 3, 4]);
});

it("reproduces the old feed hiding a fast stroke behind a stale snapshot", async () => {
  const result = await drawFast(legacyFeed);
  // The journal still has every stroke; the view was told to show a list without the newest one.
  expect(result.journalled).toEqual([90, 1, 2, 3, 4]);
  expect(result.violations.length).toBeGreaterThan(0);
});
