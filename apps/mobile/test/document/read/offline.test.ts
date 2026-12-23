import { expect, it, vi } from "vitest";
import { encodeStateVectorFromUpdate } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { DatabaseReplica } from "../../../src/database/model/replica";
import { fakeProjection, row, selection } from "../../database/fixture";
import { loadDocument } from "../../../src/document/read/load";
import { imageAttachments } from "../../../src/document/read/model";
import { readerState } from "../../../src/document/read/state";
import { downloadWire, type BodyDownloader } from "../../../src/downloads/wire";
import { homeBlocks } from "../../../src/home/model";
import { readReferenceDocument } from "../../../src/library/document";
import { catalog, fixture, generation, hash, page, space } from "../../downloads/fixtures";
import { documentBytes, ids } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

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
    f.queue.openReader("notes").load();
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
    expect(readerState({ queue: true, document: loaded, readiness: { status: "ready" } })).toBe("blocks");
    // Signing out fences the stored copy, including the reader's cache.
    f.session(false);
    expect(await loadDocument(f.queue, "notes")).toBeNull();
    expect(await f.queue.readAsset("notes", ids.attachment)).toBeNull();
  } finally {
    await f.close();
    await removeTestTempDir(root);
  }
});

it("offline visits leave no work pending and offer an explicit load", async () => {
  const root = makeTestTempDir("nibloft-document-read-");
  const { f, offline } = await setup(root);
  try {
    offline();
    expect(await loadDocument(f.queue, "other")).toBeNull();
    await f.queue.recordOpen("notes");
    await f.queue.settled();
    expect(f.queue.getSnapshot().pages.has("notes")).toBe(false);
    expect(readerState({ queue: true, document: null, readiness: { status: "not_downloaded" } })).toBe("load");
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
  expect(readerState({ queue: false, document: undefined, readiness: { status: "not_downloaded" } })).toBe("otherwise");
  expect(readerState({ queue: true, document: undefined, readiness: { status: "ready" } })).toBe("pending");
  expect(readerState({ ...none, readiness: { status: "downloading", bytes: 1, total: 2 } })).toBe("loading");
  expect(readerState({ ...none, readiness: { status: "queued" } })).toBe("loading");
  expect(readerState({ ...none, readiness: { status: "queued", paused: "offline" } })).toBe("load");
  expect(readerState({ ...none, readiness: { status: "not_downloaded" } })).toBe("load");
  expect(readerState({ ...none, readiness: { status: "incomplete", reason: "body_unavailable" } })).toBe("load");
});

it.each([true, false])("reopens a row outside the catalog with only a child database offline (pin: %s)", async (pin) => {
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
    await f.queue.recordOpen("entry");
    await f.queue.settled();
    expect(await loadDocument(f.queue, "entry")).toBeNull();
    if (pin) await f.queue.pin({ kind: "page", id: "entry" }, true);
    else f.queue.openReader("entry").load();
    await f.queue.settled();
    expect(f.queue.getSnapshot().pages.get("entry")?.readiness.status).toBe("ready");
    expect(f.queue.getSnapshot().pages.has("unopened")).toBe(false);

    expect(await f.queue.canPreview("entry", "1")).toBe(true);
    f.network("offline");
    expect(await f.queue.canPreview("entry", "1")).toBe(false);
    expect((await loadDocument(f.queue, "entry"))?.blocks).toMatchObject([{ kind: "fallback", type: "database", pageId: ids.database }]);
    expect(await f.queue.readAsset("entry", ids.attachment)).toBeTruthy();

    // Losing the projection fences both reads immediately, even before eviction.
    await database.unfollow(selection);
    f.network("online");
    expect(await f.queue.canPreview("entry", "1")).toBe(false);
    expect(await loadDocument(f.queue, "entry")).toBeNull();
    expect(await f.queue.readAsset("entry", ids.attachment)).toBeNull();
    await f.queue.settled();
    expect(f.queue.getSnapshot().pages.has("entry")).toBe(false);
  } finally {
    await f.close();
    await removeTestTempDir(root);
  }
});

it.each(["pin", "load"])("reads a card-only snapshot offline after %s without automatic requests or cross-page asset access", async (intent) => {
  const identity = { issuer: "https://downloads.example", instanceId: "a".repeat(32), userId: "owner" };
  const cards = [
    { href: "https://course.example", image: identity.issuer + "/api/attachments/" + ids.attachment },
    { href: "https://other.example", image: "https://other.example/file/offsite" },
    { href: "https://pasted.example", image: "https://cdn.example/banner.jpg" },
  ];
  const bytes = documentBytes({ type: "doc", content: [{ type: "linkCards", attrs: { cards } }] });
  const snapshot = {
    id: "notes",
    incarnation: generation,
    sequence: "1",
    revision: hash(bytes),
    update: Buffer.from(bytes).toString("base64url"),
    stateVector: Buffer.from(encodeStateVectorFromUpdate(bytes)).toString("base64url"),
  };
  const request = vi.fn(async () => ({ status: 200, data: snapshot }));
  const wire = downloadWire({ pinAccount: async () => ({ request }) } as never, identity, [], undefined, async (body) => hash(body));
  const chunk = vi.fn(async () => ({ bytes: image, restart: false }));
  const root = makeTestTempDir("nibloft-link-cards-");
  const f = await fixture(root, {
    wire: {
      bodies: wire.bodies,
      manifest: async () => [{ id: ids.attachment, hash: hash(image), size: image.length, reason: null }],
      chunk,
    },
  });
  try {
    await catalog(f.replica, [space(), page("notes"), page("other")]);
    await f.queue.settings({ budget: null });
    const home = f.queue.openReader("notes");
    await f.queue.recordOpen("notes");
    await f.queue.settled();
    expect(request).not.toHaveBeenCalled();
    expect(chunk).not.toHaveBeenCalled();
    if (intent === "pin") await f.queue.pin({ kind: "page", id: "notes" }, true);
    else home.load();
    await f.queue.settled();
    const second = f.queue.openReader("notes");
    home.close();
    await f.queue.settled();
    expect(f.queue.getSnapshot().pages.get("notes")?.readiness.status).toBe("ready");
    expect(await f.queue.canPreview("notes", "1")).toBe(true);
    expect(await f.queue.canPreview("notes", "2")).toBe(false);
    expect(await f.queue.canPreview("other", "1")).toBe(false);
    f.network("offline");
    expect(await f.queue.canPreview("notes", "1")).toBe(false);
    f.network("offline");
    expect(await f.queue.canPreview("notes", "1")).toBe(false);
    const doc = await loadDocument(f.queue, "notes", identity.issuer);
    expect([...imageAttachments(doc!.blocks)]).toEqual([ids.attachment]);
    const body = readReferenceDocument((await f.queue.readDocument("notes"))!.body);
    const block = doc!.blocks[0];
    if (block?.kind !== "linkCards") throw new Error("Missing Document cards");
    expect(homeBlocks(body, identity.issuer)).toMatchObject([{ kind: "linkCards", cards: block.cards }]);
    expect(homeBlocks(body, "https://another.example")[0]).toMatchObject({ cards: [{ attachmentId: null }, { attachmentId: null }, { attachmentId: null }] });
    expect(await f.queue.readAsset("notes", ids.attachment)).toBeTruthy();
    expect(await f.queue.readAsset("other", ids.attachment)).toBeNull();
    expect(await f.queue.readAsset("notes", "offsite")).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    expect(chunk).toHaveBeenCalledTimes(1);
    second.close();
    await f.queue.settled();
    expect(!!(await f.queue.readAsset("notes", ids.attachment))).toBe(intent === "pin");
    expect(!!(await loadDocument(f.queue, "notes", identity.issuer))).toBe(intent === "pin");
    f.session(false);
    f.network("online");
    expect(await f.queue.canPreview("notes", "1")).toBe(false);
    expect(await f.queue.readAsset("notes", ids.attachment)).toBeNull();
  } finally {
    await f.close();
    await removeTestTempDir(root);
  }
});
