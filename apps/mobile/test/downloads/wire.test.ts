import { expect, it, vi } from "vitest";
import { downloadWire } from "../../src/downloads/wire";
import { DownloadFailure, NotInBulk } from "../../src/downloads/wire";
import type { RequestOptions } from "../../src/connection/client";

const size = 3 * 1024 * 1024 + 7;
const file = Buffer.alloc(size, 5);
const asset = { id: "a1", hash: "f".repeat(64), size, reason: null };
const request = { pageId: "p", generation: "b".repeat(32), signal: new AbortController().signal };
type Reply = { status: number; data?: { base64: string; contentType: string; contentRange?: string }; notModified?: boolean };
function wireWith(reply: (start: number, end: number) => Reply) {
  const account = {
    request: async () => ({ status: 200, data: null }),
    readAssetChunk: async (_id: string, _inc: string, start: number, end: number) => reply(start, end),
  };
  return downloadWire({ pinAccount: async () => account } as never, { issuer: "https://x", instanceId: "a".repeat(32), userId: "u" } as never);
}
const b64 = (b: Buffer) => b.toString("base64");

it("206 with the right range is accepted", async () => {
  const w = wireWith((s, e) => ({ status: 206, data: { base64: b64(file.subarray(s, e + 1)), contentType: "x", contentRange: `bytes ${s}-${e}/${size}` } }));
  const r = await w.chunk(request, asset, 1024 ** 2, 1024 ** 2);
  expect(r.restart).toBe(false);
  expect(r.bytes.length).toBe(1024 ** 2);
});

it("206 whose total differs from the manifest size is rejected", async () => {
  const w = wireWith((s, e) => ({
    status: 206,
    data: { base64: b64(file.subarray(s, e + 1)), contentType: "x", contentRange: `bytes ${s}-${e}/${size + 1}` },
  }));
  await expect(w.chunk(request, asset, 0, 1024 ** 2)).rejects.toBeInstanceOf(DownloadFailure);
});

it("206 for a different range than asked is rejected", async () => {
  const w = wireWith((s, e) => ({
    status: 206,
    data: { base64: b64(file.subarray(s + 1, e + 2)), contentType: "x", contentRange: `bytes ${s + 1}-${e + 1}/${size}` },
  }));
  await expect(w.chunk(request, asset, 0, 1024 ** 2)).rejects.toBeInstanceOf(DownloadFailure);
});

it("200 with a short body (server ignored Range on a smaller replacement) is rejected", async () => {
  const w = wireWith(() => ({ status: 200, data: { base64: b64(file.subarray(0, 1024 ** 2)), contentType: "x" } }));
  await expect(w.chunk(request, asset, 1024 ** 2, 1024 ** 2)).rejects.toBeInstanceOf(DownloadFailure);
});

it("200 with a whole small file at offset 0 is used as a restart-free full body", async () => {
  const small = Buffer.alloc(100, 1);
  const smallAsset = { ...asset, size: 100 };
  const w = wireWith(() => ({ status: 200, data: { base64: b64(small), contentType: "x" } }));
  const r = await w.chunk(request, smallAsset, 0, 100);
  expect(r).toMatchObject({ restart: false });
});

it("304 / notModified is rejected", async () => {
  const w = wireWith(() => ({ status: 304, notModified: true }));
  await expect(w.chunk(request, asset, 0, 1024 ** 2)).rejects.toBeInstanceOf(DownloadFailure);
});

import { Doc, encodeStateAsUpdate, encodeStateVector } from "yjs";
import { hash } from "./fixtures";
const identity = { issuer: "https://download.example", instanceId: "a".repeat(32), userId: "u" };
function jsonWire(json: unknown) {
  return downloadWire({ pinAccount: async () => ({ request: async () => ({ status: 200, data: json }) }) } as never, identity, [], undefined, async (bytes) =>
    hash(bytes),
  );
}

it.each(["id", "incarnation", "stateVector", "revision"] as const)("rejects an incorrect Document snapshot %s", async (field) => {
  const doc = new Doc();
  doc.getXmlFragment("default");
  const bytes = encodeStateAsUpdate(doc);
  const snapshot = {
    id: request.pageId,
    incarnation: request.generation,
    sequence: "1",
    revision: hash(bytes),
    update: Buffer.from(bytes).toString("base64url"),
    stateVector: Buffer.from(encodeStateVector(doc)).toString("base64url"),
  };
  doc.destroy();
  await expect(jsonWire(snapshot).bodies.get("document")!.fetch(request)).resolves.toMatchObject({ version: "1" });
  snapshot[field] = { id: "incorrect", incarnation: "c".repeat(32), stateVector: "AQ", revision: "0".repeat(64) }[field];
  await expect(jsonWire(snapshot).bodies.get("document")!.fetch(request)).rejects.toBeInstanceOf(DownloadFailure);
});

it("rejects an asset manifest with backwards or duplicate IDs", async () => {
  const asset = { id: "f", size: 12, sha256: "a".repeat(64), mediaType: "text/plain", filename: "file.txt", downloadUrl: "/download" };
  for (const id of ["e", "f"]) {
    const wire = jsonWire({ incarnation: request.generation, pages: [{ pageId: request.pageId, assets: [asset, { ...asset, id }], nextAfter: null }] });
    await expect(wire.manifest(request)).rejects.toBeInstanceOf(DownloadFailure);
  }
});

it.each([
  { changed: [{ id: "outside", sequence: "2" }], unavailable: [] },
  { changed: [{ id: "p", sequence: "2" }], unavailable: ["p"] },
])("rejects a change set that leaves the requested ID set", async (result) => {
  const wire = jsonWire({ ...result, incarnation: request.generation });
  await expect(wire.changes(request.generation, [{ id: request.pageId, sequence: "1" }], request.signal)).rejects.toBeInstanceOf(DownloadFailure);
});

it("records each single Document snapshot in the account's budget as it leaves, retries included, and no change check", async () => {
  const doc = new Doc();
  doc.getXmlFragment("default");
  const bytes = encodeStateAsUpdate(doc);
  const snapshot = {
    id: request.pageId,
    incarnation: request.generation,
    sequence: "1",
    revision: hash(bytes),
    update: Buffer.from(bytes).toString("base64url"),
    stateVector: Buffer.from(encodeStateVector(doc)).toString("base64url"),
  };
  doc.destroy();
  const changes = { incarnation: request.generation, changed: [], unavailable: [request.pageId] };
  const manifest = { incarnation: request.generation, pages: [{ pageId: request.pageId, assets: [], nextAfter: null }] };
  const steps: string[] = [];
  let exchanges = 1;
  const account = {
    async request(url: string, options: RequestOptions) {
      // As the connection client does: the async check, then the last check right before each exchange.
      await options.beforeSend?.();
      for (let i = 0; i < exchanges; i++) {
        options.beforeSend?.checkAtDispatch?.();
        steps.push(url.split("?")[0]!.split("/").slice(-2).join("/"));
      }
      return { status: 200, data: url.includes("/documents/snapshot") ? snapshot : url.includes("/documents/changes") ? changes : manifest };
    },
  };
  const requests = { take: vi.fn(() => steps.push("take")) };
  const wire = downloadWire({ pinAccount: async () => account } as never, identity, [], undefined, async (value) => hash(value), requests);
  const beforeSend = Object.assign(async () => {}, { checkAtDispatch: () => steps.push("check") });
  const documents = [{ id: request.pageId, sequence: "1" }];
  await wire.bodies.get("document")!.fetch({ ...request, beforeSend });
  await wire.manifest({ ...request, beforeSend });
  await wire.changes(request.generation, documents, request.signal, beforeSend);
  // Recorded after the caller's last check. The check for changes and the file list have allowances of their own, so
  // they do not hold up a sender that shares only the single snapshots' allowance.
  expect(steps).toEqual(["check", "take", "documents/snapshot", "check", "assets/manifest", "check", "documents/changes"]);
  // A retry is another request to the route.
  exchanges = 2;
  await wire.bodies.get("document")!.fetch(request);
  expect(requests.take).toHaveBeenCalledTimes(3);
  // A request whose last check fails never leaves and is not recorded.
  exchanges = 1;
  const stale = Object.assign(async () => {}, {
    checkAtDispatch: () => {
      throw new Error("selection changed");
    },
  });
  await expect(wire.changes(request.generation, documents, request.signal, stale)).rejects.toThrow("selection changed");
  await expect(wire.bodies.get("document")!.fetch({ ...request, beforeSend: stale })).rejects.toThrow("selection changed");
  expect(requests.take).toHaveBeenCalledTimes(3);
});

/** A wire whose requests are answered by `answer`, with what was asked. */
function bulkWire(answer: (path: string, body: any) => unknown) {
  const asked: { path: string; body: any; timeoutMs?: number }[] = [];
  const account = {
    async request(url: string, options: RequestOptions) {
      await options.beforeSend?.();
      options.beforeSend?.checkAtDispatch?.();
      const path = url.split("/").slice(-2).join("/");
      asked.push({ path, body: options.body, timeoutMs: options.timeoutMs });
      return { status: 200, data: answer(path, options.body) };
    },
  };
  const wire = downloadWire({ pinAccount: async () => account } as never, identity, [], undefined, async (bytes) => hash(bytes));
  return { asked, bulk: wire.bulk! };
}
const signal = request.signal;
const pageRequest = (pageId: string, extra = {}) => ({ ...request, pageId, ...extra });

it("reads many Documents in one request, each with its own answer", async () => {
  const doc = new Doc();
  doc.getXmlFragment("default");
  const bytes = encodeStateAsUpdate(doc);
  const good = (id: string) => ({
    id,
    sequence: "4",
    revision: hash(bytes),
    update: Buffer.from(bytes).toString("base64url"),
    stateVector: Buffer.from(encodeStateVector(doc)).toString("base64url"),
  });
  doc.destroy();
  const refusal = (id: string, status: number, error: string) => ({ id, status, error, message: error });
  let documents: unknown[] = [good("a"), { ...good("damaged"), revision: "0".repeat(64) }, refusal("gone", 404, "not_found"), refusal("big", 413, "document_batch_too_large")];
  const { asked, bulk } = bulkWire(() => ({ incarnation: request.generation, documents, later: ["later"] }));
  const ids = ["a", "damaged", "gone", "big", "later"];
  // A copy here makes it a difference; an unreadable one is replaced whole and keeps back no other page.
  const requests = ids.map((id) => pageRequest(id, id === "a" ? { previous: bytes } : id === "gone" ? { previous: Uint8Array.of(9, 9, 9) } : {}));
  const answers = await bulk.documents(requests, signal);
  expect(asked).toHaveLength(1);
  // An answer can be megabytes.
  expect(asked[0]!.timeoutMs).toBe(60_000);
  expect(asked[0]!.body.documents.map((entry: { id: string; stateVector?: string }) => [entry.id, !!entry.stateVector])).toEqual(ids.map((id) => [id, id === "a"]));
  expect(answers.get("a")).toMatchObject({ version: "4", dependencies: [], requiredAssets: [] });
  // Asked for by itself, it is read whole or says what is the matter.
  expect(answers.get("damaged")).toBeInstanceOf(NotInBulk);
  expect(answers.get("big")).toBeInstanceOf(NotInBulk);
  expect(answers.get("gone")).toMatchObject({ details: { status: 404 } });
  expect(answers.has("later")).toBe(false);
  // Pages nobody asked for, or twice the same: not an answer to this request.
  for (const wrong of [[good("other")], [good("a"), good("a")]]) {
    documents = wrong;
    await expect(bulk.documents(requests, signal)).rejects.toBeInstanceOf(DownloadFailure);
  }
});

it("goes on with a long list of files in the next request, and starts again when the page has changed", async () => {
  const file = (id: string) => ({ id, size: 1, sha256: "a".repeat(64), mediaType: "text/plain", filename: id, downloadUrl: "/d" });
  let busy = false;
  const { asked, bulk } = bulkWire((_path, body: { pages: { pageId: string; after?: string }[] }) => ({
    incarnation: request.generation,
    pages: body.pages.map(({ pageId, after }) => {
      if (pageId === "short") return { pageId, assets: [file("s")], nextAfter: null };
      if (busy) return { pageId, error: "too_many_requests", message: "Wait", status: 429, retryAfter: 9 };
      return after ? { pageId, assets: [file("f2")], nextAfter: null } : { pageId, assets: [file("f1")], nextAfter: "f1" };
    }),
  }));
  const ids = (list?: unknown) => (list as { id: string }[]).map(({ id }) => id);
  const long = (state: string) => pageRequest("long", { state });
  const first = await bulk.manifests([long("v1"), pageRequest("short")], signal);
  expect(ids(first.get("short"))).toEqual(["s"]);
  expect(first.has("long")).toBe(false);
  // A page the server still works on keeps its place in the list.
  busy = true;
  expect((await bulk.manifests([long("v1")], signal)).get("long")).toMatchObject({ details: { status: 429 } });
  busy = false;
  expect(ids((await bulk.manifests([long("v1")], signal)).get("long"))).toEqual(["f1", "f2"]);
  expect((await bulk.manifests([long("v1")], signal)).has("long")).toBe(false);
  expect((await bulk.manifests([long("v2")], signal)).has("long")).toBe(false);
  expect(asked.map(({ body }) => body.pages[0].after)).toEqual([undefined, "f1", "f1", undefined, undefined]);
});
