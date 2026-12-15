import { expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { DatabaseReplica } from "../../../src/database/model/replica";
import { fakeProjection, row, selection } from "../../database/fixture";
import { loadDocument } from "../../../src/document/read/load";
import { imageAttachments } from "../../../src/document/read/model";
import { readerState } from "../../../src/document/read/state";
import type { BodyDownloader } from "../../../src/downloads/wire";
import { catalog, fixture, generation, hash, page, space } from "../../downloads/fixtures";
import { documentBytes, ids } from "./fixture";

const image = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

async function setup(root: string) {
  const bytes = documentBytes();
  let reachable = true;
  const document: BodyDownloader = {
    kind: "document",
    fetch: async () => {
      if (!reachable) throw new Error("offline");
      return { version: "7", bytes, dependencies: [], requiredAssets: [ids.attachment] };
    },
    verify: () => true,
    bytes: (body) => body.bytes.length,
  };
  const f = await fixture(root, {
    wire: {
      bodies: new Map([["document", document]]),
      async manifest({ pageId }) {
        if (!reachable) throw new Error("offline");
        return pageId === "notes" ? [{ id: ids.attachment, hash: hash(image), size: image.length, reason: null }] : [];
      },
      async chunk(_request, _asset, offset, length) {
        if (!reachable) throw new Error("offline");
        return { bytes: image.subarray(offset, offset + length), restart: false };
      },
    },
  });
  await catalog(f.replica, [space(), page("notes"), page("other")]);
  return { f, offline: () => ((reachable = false), f.network("offline")) };
}

it("reads a downloaded Document and its image with the network gone", async () => {
  const root = makeTestTempDir("nibloft-document-read-");
  const { f, offline } = await setup(root);
  try {
    // Opening a page records a visit; with automatic downloads on, the queue fetches its body and images.
    await f.queue.recordOpen("notes");
    await f.queue.settled();
    expect(f.queue.getSnapshot().pages.get("notes")?.readiness).toEqual({ status: "ready" });

    offline();
    const loaded = await loadDocument(f.queue, "notes");
    expect(loaded?.version).toBe("7");
    expect(loaded?.blocks[0]).toMatchObject({ kind: "heading", prose: { spans: [{ text: "Field notes" }] } });
    expect([...imageAttachments(loaded!.blocks)]).toEqual([ids.attachment]);
    const path = await f.queue.readAsset("notes", ids.attachment);
    expect(path).toBeTruthy();
    // The same version is parsed once.
    expect(await loadDocument(f.queue, "notes")).toBe(loaded);
    expect(readerState({ queue: true, document: loaded, readiness: { status: "ready" }, automatic: true })).toBe("blocks");
    // Signing out fences the stored copy, including the reader's cache.
    f.session(false);
    expect(await loadDocument(f.queue, "notes")).toBeNull();
    expect(await f.queue.readAsset("notes", ids.attachment)).toBeNull();
  } finally {
    await f.close();
    await removeTestTempDir(root);
  }
});

it("reads nothing for a page never downloaded, and shows the shell's message while offline", async () => {
  const root = makeTestTempDir("nibloft-document-read-");
  const { f, offline } = await setup(root);
  try {
    offline();
    expect(await loadDocument(f.queue, "other")).toBeNull();
    await f.queue.recordOpen("notes");
    await f.queue.settled();
    // Offline, the visit queues the page and pauses: the shell's "not downloaded" message shows.
    const readiness = f.queue.getSnapshot().pages.get("notes")!.readiness;
    expect(readiness).toMatchObject({ status: "queued", paused: "offline" });
    expect(readerState({ queue: true, document: null, readiness, automatic: true })).toBe("otherwise");
  } finally {
    await f.close();
    await removeTestTempDir(root);
  }
});

it("re-reads a newer version once the queue stores it", async () => {
  const root = makeTestTempDir("nibloft-document-read-");
  const { f } = await setup(root);
  try {
    await f.queue.pin({ kind: "page", id: "notes" }, true);
    await f.queue.settled();
    const first = await loadDocument(f.queue, "notes");
    const changed = documentBytes({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Rewritten" }] }] });
    await f.replica.write(function* (tx) {
      yield* tx.run({ table: "download_pages", key: "notes" }, "UPDATE download_pages SET version = '8', body = ? WHERE page_id = 'notes'", [changed]);
    });
    const second = await loadDocument(f.queue, "notes");
    expect(second).not.toBe(first);
    expect(second?.blocks).toMatchObject([{ kind: "paragraph", prose: { spans: [{ text: "Rewritten" }] } }]);
  } finally {
    await f.close();
    await removeTestTempDir(root);
  }
});

it("chooses what to show before a copy exists", () => {
  const none = { queue: true, document: null };
  expect(readerState({ queue: false, document: undefined, readiness: { status: "not_downloaded" }, automatic: true })).toBe("otherwise");
  expect(readerState({ queue: true, document: undefined, readiness: { status: "ready" }, automatic: true })).toBe("pending");
  expect(readerState({ ...none, readiness: { status: "downloading", bytes: 1, total: 2 }, automatic: true })).toBe("loading");
  expect(readerState({ ...none, readiness: { status: "queued" }, automatic: true })).toBe("loading");
  expect(readerState({ ...none, readiness: { status: "queued", paused: "wifi" }, automatic: true })).toBe("otherwise");
  expect(readerState({ ...none, readiness: { status: "not_downloaded" }, automatic: true })).toBe("loading");
  expect(readerState({ ...none, readiness: { status: "not_downloaded" }, automatic: false })).toBe("keep-offline");
  expect(readerState({ ...none, readiness: { status: "incomplete", reason: "body_unavailable" }, automatic: true })).toBe("otherwise");
});

it.each([true, false])("reopens a row outside the catalog with only a child database offline (automatic downloads: %s)", async (automatic) => {
  const root = makeTestTempDir("nibloft-row-read-");
  const bytes = documentBytes({ type: "doc", content: [{ type: "databaseBlock", attrs: { pageId: ids.database } }] });
  const document: BodyDownloader = {
    kind: "document",
    fetch: async () => ({ version: "1", bytes, dependencies: [], requiredAssets: [ids.attachment] }),
    verify: () => true,
    bytes: (body) => body.bytes.length,
  };
  const f = await fixture(root, {
    wire: {
      bodies: new Map([["document", document]]),
      manifest: async () => [{ id: ids.attachment, hash: hash(image), size: image.length, reason: null }],
      chunk: async () => ({ bytes: image, restart: false }),
    },
  });
  try {
    await catalog(f.replica, [space(), { ...page(selection.databaseId), kind: "database" }, { ...page(ids.database), kind: "database" }]);
    const source = fakeProjection([
      { type: "schema", databaseId: selection.databaseId, properties: [], role: "viewer" },
      row("entry", null, {}),
      row("unopened", "entry", {}),
    ]);
    source.generation(generation);
    const database = new DatabaseReplica(f.replica, { ...source.transport, session: async () => "session" });
    await database.follow(selection);
    expect(await database.refresh(selection)).toBe("current");
    await f.queue.settings({ automatic, wifiOnly: true, budget: null });
    await f.queue.recordOpen("entry");
    if (!automatic) {
      await f.queue.settled();
      expect(await loadDocument(f.queue, "entry")).toBeNull();
      await f.queue.pin({ kind: "page", id: "entry" }, true);
    }
    await f.queue.settled();
    expect(f.queue.getSnapshot().pages.get("entry")?.readiness.status).toBe("ready");
    expect(f.queue.getSnapshot().pages.has("unopened")).toBe(false);

    f.network("offline");
    expect((await loadDocument(f.queue, "entry"))?.blocks).toMatchObject([{ kind: "fallback", type: "database", pageId: ids.database }]);
    expect(await f.queue.readAsset("entry", ids.attachment)).toBeTruthy();

    // Losing the projection fences both reads immediately, even before eviction.
    await database.unfollow(selection);
    expect(await loadDocument(f.queue, "entry")).toBeNull();
    expect(await f.queue.readAsset("entry", ids.attachment)).toBeNull();
    await f.queue.settled();
    expect(f.queue.getSnapshot().pages.has("entry")).toBe(false);
  } finally {
    await f.close();
    await removeTestTempDir(root);
  }
});
