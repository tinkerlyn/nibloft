// The PDF download (src/downloads/pdf.ts) and the File ink engine store annotation rows in the same form
// (src/ink/sync/stored.ts): ink as before, text marks with their note. Setup as in pdf.test.ts. (From the review of the
// text marks change, whose probes showed both problems below.)
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import type { ConnectionClient, RequestOptions } from "../../src/connection/client";
import { refreshAfter } from "../../src/downloads/model";
import { pdfDownloader, supportsPdf } from "../../src/downloads/pdf";
import { downloadWire } from "../../src/downloads/wire";
import { FileInkSync, type AnnotationTransport } from "../../src/ink/sync/annotations";
import { catalog, fixture, generation, hash, identity, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(bytes) }));
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const account = { issuer: identity.canonicalOrigin, instanceId: identity.instanceId, userId: identity.accountId };
const pin = { kind: "page", id: "slides" } as const;
const frames = [space(), { ...page(pin.id), pageType: "file" as const }];
const pdf = Buffer.from("%PDF-1.7 old");
const original = { id: "original", sha256: hash(pdf) };
const ink = (n: number, rev = 1) => ({
  id: "00000000-0000-0000-0000-" + String(n).padStart(12, "0"),
  rev,
  attachmentId: original.id,
  fileSha: original.sha256,
  deletedAt: null,
  kind: "ink",
  page: 0,
  color: "blue",
  comment: null,
  anchor: { v: 1, pages: [{ page: 0 }], strokes: [{ color: "red", tool: "pen", width: 0.01, points: [[0.1, 0.2]] }] },
});
const mark = (rev = 1) => ({
  id: "00000000-0000-0000-0000-0000000000aa",
  rev,
  attachmentId: original.id,
  fileSha: original.sha256,
  deletedAt: null,
  kind: "highlight",
  page: 0,
  color: "yellow",
  comment: "a note",
  anchor: { v: 1, pages: [{ page: 0, rects: [[0.1, 0.2, 0.3, 0.02]] }], text: { quote: "light" } },
});
const snapshot = (head: number, annotations: unknown[], mode = "full") => ({
  status: "page",
  incarnation: generation,
  head,
  mode,
  file: original,
  annotations,
  deleted: [],
  next: null,
  cursor: "done-" + head,
});
type Respond = (query: URLSearchParams, options: RequestOptions) => unknown;
async function setup(respond: Respond) {
  const root = makeTestTempDir("nibloft-pdf-text-marks-");
  cleanup.push(() => removeTestTempDir(root));
  const f = await fixture(root);
  cleanup.push(f.close);
  const remote = { respond };
  const request = vi.fn(async (path: string, options: RequestOptions) => {
    const route = new URL(path, account.issuer);
    await options.beforeSend?.();
    options.beforeSend?.checkAtDispatch?.();
    return { status: 200, notModified: false, data: await remote.respond(route.searchParams, options) };
  });
  const client = {
    getSnapshot: () => ({ profiles: [{ profile: { ...account, descriptor: { operations: { annotations: { reconcile: true } } } } }] }),
    pinAccount: async () => ({ request }),
  } as unknown as ConnectionClient;
  const adapter = pdfDownloader(f.replica, client, account);
  f.wire.bodies = downloadWire(client, account, supportsPdf(client, account) ? [adapter] : []).bodies;
  f.queue.wake();
  f.wire.manifest = async () => [{ id: original.id, hash: original.sha256, size: pdf.length, reason: null }];
  f.wire.chunk = vi.fn(async () => ({ bytes: pdf, restart: false }));
  await catalog(f.replica, frames);
  await f.queue.settled();
  return {
    ...f,
    remote,
    start: async () => {
      await f.queue.pin(pin, true);
      await f.queue.settled();
    },
    refresh: async () => {
      f.tick(refreshAfter + 1);
      await f.queue.settled();
    },
    state: () => f.queue.getSnapshot().pages.get(pin.id)?.readiness,
    rows: () => f.replica.read("SELECT id, revision, value FROM file_ink_annotations ORDER BY id"),
  };
}

it("a download refresh racing a foreground pull of the same read, with a highlight on the page, ends ready", async () => {
  const f = await setup(() => snapshot(1, [ink(1), mark(1)]));
  await f.start();
  expect(f.state()).toMatchObject({ status: "ready" });
  const foreground = new FileInkSync(f.replica, pin.id, {
    incarnation: async () => generation,
    read: async () => snapshot(2, [ink(1, 2), mark(1)]),
  } as unknown as AnnotationTransport);
  await foreground.load();
  // The download's GET returns while the foreground engine commits the exact same full snapshot.
  f.remote.respond = async () => {
    await foreground.pull();
    return snapshot(2, [ink(1, 2), mark(1)]);
  };
  await f.refresh();
  expect(f.state()).toMatchObject({ status: "ready" });
  // Ink exactly as before text marks; the highlight with its note.
  const rows = (await f.rows()) as { id: string; value: string }[];
  expect(JSON.parse(rows[0]!.value)).toStrictEqual({ id: ink(1).id, kind: "ink", color: "blue", anchor: ink(1).anchor, rev: 2, page: 0 });
  expect(JSON.parse(rows[1]!.value)).toStrictEqual({ id: mark().id, kind: "highlight", color: "yellow", anchor: mark().anchor, rev: 1, page: 0, comment: "a note" });
});

it("download refreshes keep the notes: the engine reads only what changed, and notes stay readable offline", async () => {
  let head = 1;
  const f = await setup(() => snapshot(head, [ink(1, head), mark(1)]));
  await f.start();
  const reads: unknown[] = [];
  const engine = new FileInkSync(f.replica, pin.id, {
    incarnation: async () => generation,
    read: async (_p: string, _i: string, query: { since?: string }) => {
      reads.push(query);
      return query.since === "done-" + head ? snapshot(head, [], "delta") : snapshot(head, [ink(1, head), mark(1)]);
    },
  } as unknown as AnnotationTransport);
  for (let round = 0; round < 3; round++) {
    await engine.load();
    await engine.pull();
    head++;
    await f.refresh();
    expect(f.state()).toMatchObject({ status: "ready" });
    // Offline after the refresh: the note is still there.
    const offline = new FileInkSync(f.replica, pin.id, { incarnation: async () => undefined } as unknown as AnnotationTransport);
    await offline.load();
    expect(offline.getMarks()).toMatchObject([{ id: mark().id, comment: "a note" }]);
  }
  expect(reads).toEqual([{ since: "done-1" }, { since: "done-2" }, { since: "done-3" }]);
});
