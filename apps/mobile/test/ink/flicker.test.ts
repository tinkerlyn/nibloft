import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import type { SurfaceItem, SurfaceItemsPage, SurfaceManifest, SurfaceOperation, SurfaceOpResult } from "../../src/reuse/surface";
import { NativeFeed } from "../../src/ink/feed";
import { applyInkUpdate, type InkCommit, type InkItem, type InkUpdate, type SurfaceInkItem } from "../../src/ink/store";
import { applyMutations, type LocalItem, strokeItems, SurfaceInkSync } from "../../src/ink/sync/surface";
import { ReplicaManager } from "../../src/storage/manager";
import { nodeFiles, nodeSql } from "../storage/node-driver";

/**
 * The owner's Whiteboard on TestFlight build 5 (main): ink flashed while writing, and an erased letter disappeared and
 * came back from sync. The page sent the native view every engine snapshot whose stroke IDs differed from what the
 * view showed, and a snapshot published before the view's latest gesture was journalled lacked that gesture. The view
 * replaced its drawing with it: a new stroke vanished for a moment, an erased one came back.
 *
 * Here the real surface engine runs on a real SQLite replica against a small in-memory server. The page's feed
 * (`NativeFeed`, what pages.tsx uses) must keep the view's own gestures winning until the engine has journalled them,
 * and the engine's queued operations win over the server until it confirms them. No update may replace the view's
 * drawing while the user writes and erases.
 */

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(bytes) }));

const boardId = "0190a0a0-0000-7000-8000-0000000000b0";
const stroke = (n: number): SurfaceInkItem => ({ id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, payload: { data: "TkkBQAABKAABAAAA" } });
const ids = (items: readonly InkItem[]) => items.map(({ id }) => Number(id.slice(-12)));
const commit = (id: string, kind: InkCommit["kind"], edits: InkCommit["edits"]): InkCommit => ({ id, endedAtMs: 0, kind, edits, scripted: false });

/** A board on a tiny server: items, a sequence, and a switch for whether operations get through. */
function server() {
  const items = new Map<string, LocalItem>();
  let seq = 1;
  const state = { online: false };
  const manifest = (): SurfaceManifest =>
    ({
      pageId: "page",
      pageType: "whiteboard",
      schemaVersion: 1,
      epoch: { incarnation: "i", generation: 1 },
      seq,
      lowWater: 0,
      scopes: [{ id: boardId, kind: "board", order: "a0", rev: 1, seq, itemSeq: seq, itemCount: items.size, createdAt: "", updatedAt: "", deletedAt: null }],
      itemTypes: ["stroke"],
      limits: { opsPerRequest: 200, mutationsPerOperation: 2000, mutationsPerRequest: 5000 },
      actions: { edit: true },
    }) as unknown as SurfaceManifest;
  const transport = {
    manifest: vi.fn(async () => ({ notModified: false as const, manifest: manifest(), etag: String(seq) })),
    items: vi.fn(
      async (): Promise<SurfaceItemsPage> =>
        ({
          scopeId: boardId,
          epoch: { incarnation: "i", generation: 1 },
          mode: "full",
          items: [...items.values()].map((item) => ({ ...item }) as unknown as SurfaceItem),
          deleted: [],
          next: null,
          cursor: seq,
        }) as unknown as SurfaceItemsPage,
    ),
    ops: vi.fn(async (_page: string, operations: SurfaceOperation[]): Promise<SurfaceOpResult[]> => {
      if (!state.online) throw new Error("offline");
      return operations.map((operation) => {
        applyMutations(items, operation.mutations);
        seq += 1;
        const targets = operation.mutations.flatMap((mutation) =>
          mutation.op === "create" ? [{ id: mutation.item.id, rev: 1 }] : mutation.op === "delete" ? [{ id: mutation.id, rev: 2, deleted: true as const }] : [],
        );
        return { opId: operation.opId, outcome: "applied", status: 200, replayed: false, items: targets, scopes: [] };
      });
    }),
  };
  return { items, state, transport };
}

type Feed = { committed(commit: InkCommit): void; refresh(): InkUpdate | undefined; settle(id: string, refused: boolean): InkUpdate | undefined };

/** main's `useNativeFeed`: the view's own commits applied to what it shows; engine items sent when their IDs differ. */
function mainFeed(source: () => readonly InkItem[]): Feed {
  let shown: readonly InkItem[] = [];
  let sent = false;
  let n = 0;
  return {
    committed: (made) => {
      shown = applyInkUpdate("board", shown, made);
    },
    refresh: () => {
      const items = source();
      if (sent && ids(shown).join() === ids(items).join()) return undefined;
      sent = true;
      shown = items;
      return { id: `main${++n}`, clear: true, edits: [{ items }] };
    },
    settle: () => undefined,
  };
}

async function writeAndErase(makeFeed: (source: () => readonly InkItem[]) => Feed) {
  const root = await mkdtemp(join(tmpdir(), "ink-flicker-"));
  const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open({
    canonicalOrigin: "https://nibloft.example.test",
    instanceId: "0123456789abcdef0123456789abcdef",
    accountId: "owner",
  });
  const remote = server();
  remote.items.set(stroke(90).id, { ...stroke(90), scopeId: boardId, type: "stroke", order: "Zz", rev: 1 });
  try {
    const engine = new SurfaceInkSync(replica, "page", remote.transport);
    await engine.load();
    await engine.pull();
    const feed = makeFeed(() => strokeItems(engine.getSnapshot().items, boardId));
    // What the native view shows, and every snapshot that replaced its drawing after it opened.
    let native: InkItem[] = [];
    const replaced: number[][] = [];
    /** Snapshots after the erase that showed the erased stroke again. */
    const reappeared: number[][] = [];
    let opened = false;
    let erased = false;
    const deliver = (update: InkUpdate | undefined) => {
      if (!update?.clear) return;
      native = [...update.edits[0]!.items];
      if (opened) replaced.push(ids(native));
      if (erased && ids(native).includes(2)) reappeared.push(ids(native));
    };
    engine.subscribe(() => deliver(feed.refresh()));
    deliver(feed.refresh());
    opened = true;

    const gesture = (made: InkCommit) => {
      native = applyInkUpdate("board", native, made);
      feed.committed(made);
      return engine.commit(boardId, made.edits).then(() => deliver(feed.settle(made.id, false)));
    };

    // Write a letter in two quick strokes; a pull lands while the second is being journalled.
    const first = gesture(commit("c1", "stroke", [{ items: [stroke(1)] }]));
    const second = gesture(commit("c2", "stroke", [{ items: [stroke(2)] }]));
    await Promise.all([first, second, engine.pull()]);
    // Erase the second stroke; a pull lands before the erase is journalled.
    erased = true;
    const erase = gesture(commit("c3", "erase", [{ replace: stroke(2).id, items: [] }]));
    const racing = engine.pull();
    const duringErase = ids(native);
    await Promise.all([erase, racing]);
    // Journalled but not confirmed: the server is still unreachable, and another pull lands.
    await engine.pull();
    const beforeConfirmation = ids(native);
    // The server confirms everything; the next pull reads it back.
    remote.state.online = true;
    await engine.sync();
    await engine.pull(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    return {
      replaced,
      reappeared,
      duringErase,
      beforeConfirmation,
      native: ids(native),
      engine: ids(strokeItems(engine.getSnapshot().items, boardId)),
      server: [...remote.items.keys()].map((id) => Number(id.slice(-12))),
      pending: engine.getSnapshot().pending,
    };
  } finally {
    await replica.close();
    await removeTestTempDir(root);
  }
}

it("keeps an erased stroke gone and never replaces the drawing while writing and erasing, with pulls racing every gesture", async () => {
  const result = await writeAndErase((source) => {
    let n = 0;
    return new NativeFeed(() => `u${++n}`, source);
  });
  expect(result.duringErase).toEqual([90, 1]);
  expect(result.beforeConfirmation).toEqual([90, 1]);
  // Not one snapshot replaced the view's drawing after it opened: what it drew was always what the engine had.
  expect(result.replaced).toEqual([]);
  expect(result.reappeared).toEqual([]);
  expect(result.native).toEqual([90, 1]);
  expect(result.engine).toEqual([90, 1]);
  expect(result.server.sort()).toEqual([1, 90]);
  expect(result.pending).toBe(0);
});

it("reproduces main's feed flashing ink and bringing an erased stroke back", async () => {
  const result = await writeAndErase(mainFeed);
  // The drawing was replaced while writing, and once with the erased stroke back in it.
  expect(result.replaced.length).toBeGreaterThan(0);
  expect(result.reappeared).toEqual([[90, 1, 2]]);
  // The journal and the server end right: the flashing was only what the view was told to draw.
  expect(result.engine).toEqual([90, 1]);
  expect(result.server.sort()).toEqual([1, 90]);
});
