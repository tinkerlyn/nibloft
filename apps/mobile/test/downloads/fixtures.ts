import { createHash } from "node:crypto";
import { DownloadQueue, type DownloadServices } from "../../src/downloads/queue";
import type { BodyDownloader, DownloadWire } from "../../src/downloads/wire";
import { ReplicaManager } from "../../src/storage/manager";
import type { Replica } from "../../src/storage";
import { readFrames, replaceCatalog } from "../../src/sync/catalog";
import type { PageFrame, SpaceFrame } from "../../src/sync/types";
import { nodeFiles, nodeSql } from "../storage/node-driver";

export const generation = "b".repeat(32);
export const identity = { canonicalOrigin: "https://downloads.example", instanceId: "a".repeat(32), accountId: "owner" };
export const now = 1_800_000_000_000;
export const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const content = Buffer.alloc(2 * 1024 * 1024 + 30, 78);
export const space = (id = "w"): SpaceFrame => ({ type: "space", id, name: id, order: 0, icon: null, role: "owner", kind: "shared" });
export const page = (id: string, workspaceId = "w"): PageFrame => ({
  type: "page",
  id,
  title: id,
  workspaceId,
  parentId: null,
  kind: "page",
  pageType: null,
  icon: null,
  position: 0,
  role: "full",
  tree: null,
});
type Catalog = Parameters<typeof replaceCatalog>[3];
const replicaClocks = new WeakMap<Replica, () => number>();
export function catalog(replica: Replica, pages: Catalog, seq = "1") {
  const frames: Catalog = [{ type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null }, ...pages];
  return replaceCatalog(
    replica,
    "session",
    { incarnation: generation, seq, frameCount: frames.length, proof: "x".repeat(43) },
    frames,
    replicaClocks.get(replica)?.() ?? now,
  );
}
export const readCatalog = (replica: Replica) => replica.readSnapshot(readFrames);

export async function fixture(
  root: string,
  options: {
    accountId?: string;
    account?: typeof identity;
    at?: number;
    files?: ReturnType<typeof nodeFiles>;
    wire?: Partial<DownloadWire>;
    /** The IDs of rows a Document body write journals under unsent editor rows, as the app passes them. */
    newId?: () => string;
  } = {},
) {
  const files = options.files ?? nodeFiles(root);
  const manager = new ReplicaManager(nodeSql, files);
  const account = options.account ?? { ...identity, accountId: options.accountId ?? identity.accountId };
  const replica = await manager.open(account);
  let time = options.at ?? now;
  replicaClocks.set(replica, () => time);
  let version = "1";
  let free = 8 * 1024 ** 3;
  let connected: ReturnType<DownloadServices["network"]> = "online";
  let signedIn = true;
  const calls = { bodies: [] as string[], chunks: [] as number[], manifests: [] as string[], changes: [] as string[] };
  const bodies: BodyDownloader = {
    kind: "document",
    fetch: async ({ pageId }) => {
      calls.bodies.push(pageId);
      return {
        version,
        bytes: Uint8Array.of(0, 0),
        dependencies: pageId === "quote" ? ["source"] : [],
        requiredAssets: pageId === "embedded" ? ["expected"] : [],
      };
    },
    verify: () => true,
    bytes: (body) => body.bytes.length,
  };
  const wire: DownloadWire = {
    bodies: new Map([["document", bodies]]),
    async changes(_generation, items) {
      calls.changes.push(...items.map(({ id }) => id));
      return { changed: items.filter((item) => item.sequence !== version).map(({ id }) => ({ id, sequence: version })), unavailable: [] };
    },
    async manifest({ pageId }) {
      calls.manifests.push(pageId);
      if (pageId === "file") return [{ id: "file", hash: hash(content), size: content.length, reason: null }];
      if (pageId === "bad") return [{ id: "missing", hash: null, size: 15, reason: "object_unavailable" }];
      return [];
    },
    async chunk(_request, _asset, offset, length) {
      calls.chunks.push(offset);
      return { bytes: content.subarray(offset, offset + length), restart: false };
    },
    ...options.wire,
  };
  const queue = new DownloadQueue(replica, {
    wire,
    now: () => time,
    freeBytes: async () => free,
    randomId: files.randomId,
    network: () => connected,
    account: () => signedIn,
    digest: (path) => files.digest(path),
    fingerprint: files.fingerprint,
    newId: options.newId,
  });
  return {
    replica,
    manager,
    account,
    queue,
    calls,
    wire,
    files,
    network: (type: typeof connected) => {
      connected = type;
      queue.environmentChanged();
    },
    /** Lets time pass without waking the queue. */
    advance: (ms: number) => {
      time += ms;
    },
    tick: (ms: number) => {
      time += ms;
      queue.wake();
    },
    disk: (bytes: number) => {
      free = bytes;
    },
    setVersion: (value: string) => {
      version = value;
    },
    session: (value: boolean) => {
      signedIn = value;
      queue.environmentChanged();
    },
    close: async () => {
      queue.stop();
      await queue.settled();
      await replica.close();
    },
  };
}

// Seed the same verified, evictable state as an upgraded account. The upgrade
// itself is tested separately against the released migration prefix.
export async function cacheCopy(f: Awaited<ReturnType<typeof fixture>>, pageId: string, at = now) {
  await f.queue.recordOpen(pageId, at);
  const pane = f.queue.openReader(pageId);
  pane.load();
  await f.queue.settled();
  await f.replica.write((tx) => tx.run({ table: "download_pages" }, "UPDATE download_pages SET cached = 1 WHERE page_id = ?", [pageId]));
  pane.close();
  await f.queue.settled();
}
