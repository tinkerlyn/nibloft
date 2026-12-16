import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { act, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ConnectionClient } from "../../src/connection/client";
import type { WireTransport } from "../../src/connection/http";
import type { AccountIdentity, ServerProfile } from "../../src/connection/types";
import { refreshAfter } from "../../src/downloads/model";
import { pdfDownloader } from "../../src/downloads/pdf";
import { DownloadFenced } from "../../src/downloads/store";
import { surfaceDownloaders } from "../../src/downloads/surfaces";
import { downloadWire } from "../../src/downloads/wire";
import { DETACH_GRACE_MS, deliverDetached } from "../../src/ink/channel";
import { FileInkPage, SurfaceInkPage } from "../../src/ink/pages";
import type { InkCommit, InkUpdate } from "../../src/ink/store";
import { FileInkSync, type AnnotationTransport } from "../../src/ink/sync/annotations";
import { drainInk, fileInkSync, INK_POLL_MS, surfaceSync } from "../../src/ink/sync/runtime";
import { SurfaceInkSync, SurfaceUnavailable, type SurfaceTransport } from "../../src/ink/sync/surface";
import { keyBetween, SURFACE_LIMITS, type SurfaceItemsPage, type SurfaceManifest, type SurfaceMutation, type SurfaceOpResult } from "../../src/reuse/surface";
import type { Replica } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { fileRetryMigration } from "../../src/file/migration";
import { replicaMigrations } from "../../src/storage/migrations";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { applyChanges, readFrames, replaceCatalog } from "../../src/sync/catalog";
import { cacheCopy, catalog, content, fixture, generation, hash, identity, page, space } from "../downloads/fixtures";

type Canvas = { channel: string; localFile?: string; palette?: string; update: readonly InkUpdate[]; onGestureCommit(commit: InkCommit): void };
type Kind = "notebook" | "whiteboard" | "file";
type Fixture = Awaited<ReturnType<typeof fixture>>;
const native = vi.hoisted(() => ({
  currentState: "active",
  listeners: new Set<(state: string) => void>(),
  fixtures: new Map<string, Fixture>(),
  owners: new Map<string, AccountIdentity>(),
  transports: new Map<string, { surfaces: SurfaceTransport; annotations: AnnotationTransport }>(),
  buttons: new Map<string, Set<() => void>>(),
  canvases: new Map<string, Canvas>(),
  queue: undefined as Fixture["queue"] | undefined,
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  StyleSheet: { create: (rules: unknown) => rules },
  Text: () => null,
  ActivityIndicator: () => null,
  View: ({ children }: { children: ReactNode }) => children,
  Pressable: (props: { children: { props: { children: string } }; onPress: () => void }) => button({ ...props, label: props.children.props.children }),
  AppState: {
    get currentState() {
      return native.currentState;
    },
    addEventListener(_: string, listener: (state: string) => void) {
      native.listeners.add(listener);
      return { remove: () => native.listeners.delete(listener) };
    },
  },
}));
vi.mock("expo", () => ({ uuid: { v4: () => crypto.randomUUID() } }));
vi.mock("expo-crypto", () => ({ getRandomValues: (b: Uint8Array<ArrayBuffer>) => crypto.getRandomValues(b) }));
vi.mock("../../modules/study-ink", () => ({ studyInk: { addListener() {} } }));
vi.mock("../../src/design/PageAction", () => ({ PageAction: (props: Parameters<typeof button>[0]) => button(props) }));
vi.mock("../../src/ink/views", () => ({ SurfaceInkView: (props: Canvas) => canvas(props), PDFInkView: (props: Canvas) => canvas(props) }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ t: (key: string) => key, scheme: "light" }) }));
vi.mock("../../src/downloads/context", async () => {
  const { useSyncExternalStore } = await import("react");
  const missing = { status: "not_downloaded" };
  return {
    useDownloadQueue: () => native.queue,
    usePageReadiness: (id: string) => {
      const queue = native.queue!;
      return useSyncExternalStore(queue.subscribe, () => queue.getSnapshot().pages.get(id)?.readiness ?? missing);
    },
  };
});
vi.mock("../../src/connection/runtime", () => ({
  connection: {
    subscribe: () => () => {},
    getSnapshot: () => ({ accounts: [...native.owners.values()].map((identity) => ({ identity, state: "online" })) }),
  },
}));
vi.mock("../../src/sync/native", () => ({
  openAccountSync: async () => ({ personalDataAvailable: () => true, subscribe: () => () => {} }),
}));
vi.mock("../../src/storage/expo", () => ({
  replicaStorage: { registerUnsentWork() {}, open: async ({ accountId }: { accountId: string }) => native.fixtures.get(accountId)!.replica },
}));
vi.mock("../../src/ink/sync/transport", () => ({
  inkTransports: (_: unknown, { userId }: { userId: string }) => native.transports.get(userId),
}));

function button({ label, onPress, disabled }: { label: string; onPress: () => void; disabled?: boolean }) {
  useLayoutEffect(() => {
    if (disabled) return;
    const actions = native.buttons.get(label) ?? new Set();
    native.buttons.set(label, actions);
    actions.add(onPress);
    return () => {
      actions.delete(onPress);
      if (!actions.size) native.buttons.delete(label);
    };
  });
  return null;
}
function canvas(props: Canvas) {
  useLayoutEffect(() => {
    native.canvases.set(props.channel, props);
    return () => {
      native.canvases.delete(props.channel);
    };
  });
  return null;
}

const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};
let root: ReturnType<typeof createRoot>;
const dirs: string[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
    textContent: "",
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  for (const f of native.fixtures.values()) await f.close();
  for (const dir of dirs.splice(0)) await removeTestTempDir(dir);
  native.currentState = "active";
  native.fixtures.clear();
  native.owners.clear();
  native.transports.clear();
  native.queue = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const t = (key: string) => key;
const load = "documentReader.load";
const refresh = "mobileTracker.refresh";
const empty = { bodies: [], manifests: [], chunks: [], changes: [] };
const count = () => native.canvases.size;
async function flush() {
  await act(async () => {
    await new Promise<void>((done) => setImmediate(done));
    await native.queue?.settled();
  });
}
async function until(done: () => boolean) {
  const start = Date.now();
  do {
    await flush();
    if (Date.now() - start > 3000) throw new Error("Unsettled pane: " + [...native.buttons.keys()] + " canvases=" + count());
  } while (!done());
  await flush();
}
const buttons = (label: string) => [...(native.buttons.get(label) ?? [])];
async function tap(label: string) {
  expect(native.buttons.has(label)).toBe(true);
  await act(async () => buttons(label).at(-1)!());
  await flush();
}
function app(state: string) {
  native.currentState = state;
  for (const listener of native.listeners) listener(state);
}
async function poll() {
  await act(async () => {
    app("background");
    vi.advanceTimersByTime(INK_POLL_MS);
    app("active");
    vi.advanceTimersByTime(INK_POLL_MS * 3);
  });
  await flush();
}
async function setup(kind: Kind, pageId: string = kind) {
  const dir = makeTestTempDir("mounted-ink-");
  dirs.push(dir);
  const userId = randomUUID();
  const account = { issuer: identity.canonicalOrigin, instanceId: identity.instanceId, userId };
  native.owners.set(userId, account);
  const f = await fixture(dir, { accountId: userId });
  native.fixtures.set(userId, f);
  f.wire.bodies = downloadWire(
    {
      pinAccount: async () => {
        throw new Error("unexpected connection");
      },
    },
    account,
  ).bodies;
  await catalog(f.replica, [space(), { ...page(pageId), pageType: kind }]);
  await f.queue.settled();
  const scopes = [{ id: "scope", kind: kind === "notebook" ? "sheet" : "board", order: "a0", itemSeq: 1, deletedAt: null }];
  const epoch = { incarnation: generation, generation: 1 };
  let online = true;
  const manifest = vi.fn<SurfaceTransport["manifest"]>(async () => {
    if (!online) throw new SurfaceUnavailable("offline");
    return {
      notModified: false,
      etag: null,
      manifest: {
        pageId: kind,
        pageType: kind,
        epoch,
        seq: 1,
        lowWater: 0,
        scopes: structuredClone(scopes),
        actions: { edit: true },
        limits: { opsPerRequest: 50 },
      } as unknown as SurfaceManifest,
    };
  });
  const items = vi.fn<SurfaceTransport["items"]>(
    async (_id, scopeId) => ({ scopeId, epoch, cursor: 1, items: [], deleted: [], next: null }) as unknown as SurfaceItemsPage,
  );
  const ops = vi.fn<SurfaceTransport["ops"]>(async (_, batch) =>
    batch.map(({ opId, mutations }) => {
      for (const m of mutations) if (m.op === "addScope") scopes.push({ ...m.scope, itemSeq: 1, deletedAt: null });
      return {
        opId,
        outcome: "applied",
        status: 200,
        replayed: false,
        items: mutations.flatMap((m) => (m.op === "create" ? [{ id: m.item.id, rev: 1 }] : [])),
        scopes: mutations.flatMap((m) => (m.op === "addScope" ? [{ id: m.scope.id, rev: 1 }] : [])),
      } satisfies SurfaceOpResult;
    }),
  );
  const file = { id: "file", sha256: hash(content) };
  const read = vi.fn<AnnotationTransport["read"]>(async () => {
    if (!online) throw new SurfaceUnavailable("offline");
    return { status: "page", incarnation: generation, file, mode: "full", annotations: [], deleted: [], cursor: "1", next: null };
  });
  const write = vi.fn<AnnotationTransport["write"]>(async (_id, _generation, _file, batch) =>
    batch.map(({ id, annotationId, type }) => ({ id, annotationId, outcome: "applied", revision: 1, deleted: type === "delete" })),
  );
  const surfaces = { manifest, items, ops };
  const annotations = { incarnation: async () => generation, read, write };
  native.transports.set(userId, { surfaces, annotations });
  const props = { identity: account, pageId, t, scheme: "light" as const };
  const pane = kind === "file" ? <FileInkPage {...props} /> : <SurfaceInkPage {...props} board={kind === "whiteboard"} />;
  async function render(panes: number | "second only" = 1) {
    native.queue = f.queue;
    await act(async () =>
      root.render(
        <>
          {panes !== "second only" && panes >= 1 && pane}
          {(panes === "second only" || panes >= 2) && pane}
        </>,
      ),
    );
    await flush();
  }
  async function network(path: Parameters<typeof f.network>[0]) {
    online = path !== "offline";
    await act(async () => f.network(path));
    await flush();
  }
  const engine = () => (kind === "file" ? fileInkSync(account, pageId) : surfaceSync(account, pageId));
  return { ...f, owner: account, engine, render, network, surfaces, annotations, manifest, items, ops, read, write, file };
}

it.each(["notebook", "whiteboard", "file"] as const)("restores a missing %s passively and performs only one read per gesture", async (kind) => {
  const f = await setup(kind);
  const reads = kind === "file" ? f.read : f.manifest;
  await f.render();
  await until(() => native.buttons.has(load));
  await poll();
  await f.network("offline");
  await tap(load);
  await f.network("metered");
  await tap(load);
  await f.network("wifi");
  await poll();
  expect(reads).not.toHaveBeenCalled();
  expect(f.calls).toEqual(empty);
  await tap(load);
  await until(() => count() === 1 && native.buttons.has(refresh));
  expect(reads).toHaveBeenCalledTimes(1);
  expect(f.items).toHaveBeenCalledTimes(kind === "file" ? 0 : 1);
  if (kind === "file") {
    expect(f.calls.manifests).toEqual(["file"]);
    expect(f.calls.chunks).toHaveLength(3);
  } else expect(f.calls).toEqual(empty);
  const calls = structuredClone(f.calls);
  await f.render(2);
  await until(() => count() === 2);
  await poll();
  await f.network("metered");
  await tap(refresh);
  await f.network("wifi");
  await poll();
  expect(reads).toHaveBeenCalledTimes(1);
  await tap(refresh);
  await until(() => reads.mock.calls.length === 2);
  await poll();
  expect(reads).toHaveBeenCalledTimes(2);
  expect(f.calls).toEqual(calls);
  await f.render(0);
  await poll();
  expect(reads).toHaveBeenCalledTimes(2);
  expect(f.ops).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
});

it.each(["notebook", "whiteboard", "file"] as const)("hydrates cached %s on a cold engine and after closing both panes", async (kind) => {
  const f = await setup(kind);
  if (kind === "file") {
    await cacheCopy(f, kind);
    await new FileInkSync(f.replica, kind, f.annotations).pull();
  } else await new SurfaceInkSync(f.replica, kind, f.surfaces).pull();
  const calls = structuredClone(f.calls);
  vi.clearAllMocks();
  for (const panes of [2, 0, 1]) {
    await f.render(panes);
    await until(() => count() === panes);
    await poll();
  }
  expect(f.read).not.toHaveBeenCalled();
  expect(f.manifest).not.toHaveBeenCalled();
  expect(f.items).not.toHaveBeenCalled();
  expect(f.calls).toEqual(calls);
});

async function pdfReader() {
  const f = await setup("file");
  const mark = {
    id: randomUUID(),
    attachmentId: f.file.id,
    fileSha: f.file.sha256,
    deletedAt: null,
    rev: 2,
    kind: "ink",
    color: "red",
    page: 0,
    anchor: { v: 1, pages: [{ page: 0 }], strokes: [{ color: "red", tool: "pen", width: 0.01, points: [[0.1, 0.2]] }] },
  };
  const page = { status: "page", incarnation: generation, mode: "full", file: f.file, head: 2, annotations: [mark], deleted: [], cursor: "new", next: null };
  const request = vi.fn(async () => ({ status: 200, notModified: false, data: page }));
  const client = {
    getSnapshot: () => ({ profiles: [{ profile: { ...f.owner, descriptor: { operations: { annotations: { reconcile: true } } } } }] }),
    pinAccount: async () => ({ request }),
  } as unknown as ConnectionClient;
  f.wire.bodies = downloadWire(client, f.owner, [pdfDownloader(f.replica, client, f.owner)]).bodies;
  const engine = await fileInkSync(f.owner, "file");
  await f.render(2);
  await until(() => buttons(load).length === 2);
  expect(f.calls).toEqual(empty);
  expect(request).not.toHaveBeenCalled();
  expect(f.read).not.toHaveBeenCalled();
  return { ...f, engine, mark, request, page };
}

it.each(["mounted", "reopened"])("hydrates both %s PDF panes from a pin even when the shared engine was empty", async (mode) => {
  const f = await pdfReader();
  const closed = mode === "reopened";
  if (closed) await f.render(0);
  const held = Promise.withResolvers<void>();
  const read = f.read.getMockImplementation()!;
  f.read.mockImplementationOnce(async (...args) => {
    await held.promise;
    return read(...args);
  });
  try {
    await act(async () => f.queue.pin(closed ? { kind: "space", id: "w" } : { kind: "page", id: "file" }, true));
    await flush();
    expect(f.queue.getSnapshot().pages.get("file")?.readiness.status).toBe("ready");
    await f.network("offline");
    if (closed) await f.render(2);
    await until(() => count() === 2);
    expect(f.engine.getSnapshot()).toMatchObject({ file: f.file, items: [{ id: f.mark.id, color: "red" }], pending: 0 });
    await poll();
    expect(f.read.mock.calls.length).toBeLessThanOrEqual(closed ? 0 : 1);
    expect(f.request).toHaveBeenCalledOnce();
    expect(f.write).not.toHaveBeenCalled();
  } finally {
    await act(async () => held.resolve());
  }
});

it("keeps a completed PDF Load when its older foreground response arrives last", async () => {
  const f = await pdfReader();
  const held = Promise.withResolvers<void>();
  const read = f.read.getMockImplementation()!;
  f.read.mockImplementationOnce(async (...args) => {
    await held.promise;
    return read(...args);
  });
  await tap(load);
  await until(() => f.read.mock.calls.length === 1 && f.queue.getSnapshot().pages.get("file")?.readiness.status === "ready");
  await act(async () => held.resolve());
  await until(() => count() === 2 && buttons(refresh).length === 2);
  expect(f.queue.getSnapshot().pages.get("file")?.readiness.status).toBe("ready");
  expect(await f.replica.read("SELECT cursor FROM file_ink_reads")).toEqual([{ cursor: "new" }]);
  expect(await f.replica.read("SELECT id, revision FROM file_ink_annotations")).toEqual([{ id: f.mark.id, revision: 2 }]);
  expect(f.engine.getSnapshot().items).toMatchObject([{ id: f.mark.id, color: "red" }]);
  expect(f.read).toHaveBeenCalledOnce();
  expect(f.request).toHaveBeenCalledOnce();
});

async function loadUnpinnedPdf(panes: number) {
  const f = await pdfReader();
  if (panes === 1) await f.render();
  // Give the download sole ownership of the checkpoint.
  f.read.mockRejectedValueOnce(new SurfaceUnavailable("offline"));
  await tap(load);
  await until(() => count() === panes && f.queue.getSnapshot().pages.get("file")?.readiness.status === "ready");
  await f.network("offline");
  app("background");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  return f;
}

it.each([
  ["mounted", "erase"],
  ["mounted", "stroke"],
  ["detached", "erase"],
  ["detached", "stroke"],
] as const)("keeps a %s PDF %s through last close and a slow journal write", async (delivery, kind) => {
  const f = await loadUnpinnedPdf(1);
  const [canvas] = [...native.canvases.values()];
  const base = f.engine.view()[0]!;
  const added = { ...base, id: randomUUID() };
  const edits = kind === "erase" ? [{ replace: base.id, base, items: [] }] : [{ items: [added] }];
  const gesture: InkCommit = { id: randomUUID(), kind, endedAtMs: 1, scripted: false, edits };
  const held = Promise.withResolvers<void>();
  if (delivery === "detached") {
    await f.render(0);
    vi.advanceTimersByTime(DETACH_GRACE_MS - 1);
  }
  // Pause before the transaction enters the writer. Cleanup is free to run.
  const write = vi.spyOn(f.replica, "write").mockImplementationOnce(async (work) => {
    await held.promise;
    return f.replica.write(work);
  });
  try {
    if (delivery === "mounted") {
      await act(async () => canvas!.onGestureCommit(gesture));
      await f.render(0);
    }
    const resend = () => deliverDetached(canvas!.channel, JSON.stringify(gesture));
    expect(resend()).toBe(true);
    expect(resend()).toBe(true);
    await flush();
    vi.advanceTimersByTime(DETACH_GRACE_MS);
    await flush();
    expect(resend()).toBe(false);
    expect(write).toHaveBeenCalled();
    expect(await f.replica.read("SELECT file_id, file_sha256 FROM file_ink_reads")).toEqual([{ file_id: f.file.id, file_sha256: f.file.sha256 }]);
    expect(await f.replica.read("SELECT id, revision FROM file_ink_annotations")).toEqual([{ id: base.id, revision: 2 }]);
    expect(await f.queue.readAsset("file", f.file.id, f.file.sha256)).toBeTruthy();
  } finally {
    held.resolve();
    await flush();
    write.mockRestore();
  }
  await until(() => f.engine.getSnapshot().pending === 1);
  expect(await f.replica.read("SELECT type, annotation_id FROM file_ink_commands")).toEqual([
    kind === "erase" ? { type: "delete", annotation_id: base.id } : { type: "create", annotation_id: added.id },
  ]);
  expect(f.engine.view()).toEqual(kind === "erase" ? [] : [base, added]);
  expect(f.write).not.toHaveBeenCalled();
  expect(f.read).toHaveBeenCalledOnce();
});

it("releases a clean unpinned PDF only after both channels drain, without another download", async () => {
  const f = await loadUnpinnedPdf(2);
  const calls = structuredClone(f.calls);
  const checkpoint = await f.replica.read("SELECT * FROM file_ink_reads");
  expect(checkpoint).toMatchObject([{ cursor: "new", file_id: f.file.id, file_sha256: f.file.sha256 }]);
  await f.render("second only");
  vi.advanceTimersByTime(DETACH_GRACE_MS / 2);
  await f.render(0);
  await f.network("wifi");
  vi.advanceTimersByTime(DETACH_GRACE_MS / 2);
  await flush();
  expect(await f.queue.readAsset("file", f.file.id, f.file.sha256)).toBeTruthy();
  expect(await f.replica.read("SELECT * FROM file_ink_reads")).toEqual(checkpoint);
  expect(await f.replica.read("SELECT id, revision FROM file_ink_annotations")).toEqual([{ id: f.mark.id, revision: 2 }]);
  vi.advanceTimersByTime(DETACH_GRACE_MS / 2);
  await flush();
  expect(await f.replica.read("SELECT * FROM download_pages")).toEqual([]);
  expect(await f.replica.read("SELECT * FROM file_ink_reads")).toEqual([]);
  expect(await f.replica.read("SELECT * FROM file_ink_annotations")).toEqual([]);
  expect(await f.replica.originalPath(f.file.sha256)).toBeNull();
  expect(f.calls).toEqual(calls);
  expect(f.request).toHaveBeenCalledOnce();
  expect(f.read).toHaveBeenCalledOnce();
  expect(f.write).not.toHaveBeenCalled();
});

it.each(["revoke", "sign out"] as const)("never uses a draining PDF channel as authority after %s", async (boundary) => {
  const f = await loadUnpinnedPdf(1);
  const [canvas] = [...native.canvases.values()];
  const item = { ...f.engine.view()[0]!, id: randomUUID() };
  await f.render(0);
  if (boundary === "revoke") {
    await catalog(f.replica, [space()], "2");
    expect(await f.replica.read("SELECT * FROM file_ink_reads")).toEqual([]);
  } else {
    await f.replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'sign_out', 'purge')"));
  }
  await f.queue.settled();
  expect(await f.queue.readAsset("file", f.file.id, f.file.sha256)).toBeNull();
  const refused = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const gesture: InkCommit = { id: randomUUID(), kind: "stroke", endedAtMs: 1, scripted: false, edits: [{ items: [item] }] };
    expect(deliverDetached(canvas!.channel, JSON.stringify(gesture))).toBe(true);
    await flush();
    expect(await f.replica.read("SELECT * FROM file_ink_commands")).toEqual([]);
    expect(refused).toHaveBeenCalledWith("Ink flushed by a closed view was not kept", expect.any(String));
    expect(f.write).not.toHaveBeenCalled();
  } finally {
    refused.mockRestore();
    vi.advanceTimersByTime(DETACH_GRACE_MS);
  }
});

it("keeps both panes' gestures in journal order and retains the original for a failed command after retirement", async () => {
  const f = await loadUnpinnedPdf(2);
  const [first, second] = [...native.canvases.values()];
  const base = f.engine.view()[0]!;
  const added = { ...base, id: randomUUID() };
  const stroke: InkCommit = { id: randomUUID(), kind: "stroke", endedAtMs: 1, scripted: false, edits: [{ items: [added] }] };
  const erase: InkCommit = { ...stroke, id: randomUUID(), kind: "erase", edits: [{ replace: base.id, base, items: [] }] };
  await f.render("second only");
  expect(deliverDetached(first!.channel, JSON.stringify(erase))).toBe(true);
  await until(() => f.engine.getSnapshot().pending === 1);
  await f.render(0);
  expect(deliverDetached(second!.channel, JSON.stringify(stroke))).toBe(true);
  vi.advanceTimersByTime(DETACH_GRACE_MS);
  await until(() => f.engine.getSnapshot().pending === 2);
  expect(f.engine.view()).toEqual([added]);
  f.read.mockResolvedValue({ status: "page", incarnation: generation, file: f.file, mode: "delta", annotations: [], deleted: [], cursor: "new", next: null });
  f.write.mockImplementationOnce(async (_page, _generation, _file, [a, b]) => [
    { id: a!.id, annotationId: a!.annotationId, outcome: "applied", revision: 3, deleted: true },
    { id: b!.id, outcome: "refused", reason: "read_only" },
  ]);
  await f.network("wifi");
  await f.engine.sync();
  await f.queue.settled();
  expect(f.write).toHaveBeenCalledOnce();
  expect(f.write.mock.calls[0]![3]).toMatchObject([
    { type: "delete", annotationId: base.id, baseRev: 2 },
    { type: "create", annotationId: added.id },
  ]);
  expect(await f.replica.read("SELECT state, annotation_id FROM file_ink_commands")).toEqual([{ state: "failed", annotation_id: added.id }]);
  expect(await f.queue.readAsset("file", f.file.id, f.file.sha256)).toBeTruthy();
  expect(f.engine.getSnapshot()).toMatchObject({ file: f.file, pending: 0, failed: 1 });
});

it("keeps a detached canvas gesture on the displayed PDF when both download and foreground see a replacement", async () => {
  const f = await pdfReader();
  await f.render(0);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  await f.network("offline");
  await f.render();
  await until(() => count() === 1);
  const [canvas] = [...native.canvases.values()];
  const item = { ...f.engine.view()[0]!, id: randomUUID() };
  await f.render(0);
  const replacement = { id: "replacement", sha256: hash(Buffer.from("different")) };
  f.request.mockResolvedValue({ status: 200, notModified: false, data: { ...f.page, file: replacement, annotations: [] } });
  f.read.mockResolvedValue({
    status: "page",
    mode: "full",
    incarnation: generation,
    file: replacement,
    annotations: [],
    deleted: [],
    cursor: "other",
    next: null,
  });
  await f.network("wifi");
  f.tick(refreshAfter + 1);
  await f.queue.settled();
  expect(f.queue.getSnapshot().pages.get("file")?.readiness.status).toBe("incomplete");
  expect(f.request).toHaveBeenCalledTimes(2);
  const gesture: InkCommit = { id: randomUUID(), kind: "stroke", endedAtMs: 1, scripted: false, edits: [{ items: [item] }] };
  expect(deliverDetached(canvas!.channel, JSON.stringify(gesture))).toBe(true);
  await until(() => f.engine.access.retired);
  await drainInk(f.owner);
  expect(f.write).not.toHaveBeenCalled();
  expect(f.engine.getSnapshot()).toMatchObject({ file: null, pending: 0 });
  expect(await f.replica.read("SELECT file_id, file_sha256 FROM file_ink_reads")).toEqual([]);
  expect(await f.replica.read("SELECT proof FROM ink_recovery")).toMatchObject([
    { proof: expect.stringContaining(f.file.sha256) },
  ]);
  expect(await f.replica.read("SELECT annotation_id, state FROM file_ink_commands")).toEqual([{ annotation_id: item.id, state: "queued" }]);
});

it("shares an uncached PDF Load across two panes and waits for identity even after the original is verified", async () => {
  const f = await setup("file");
  const response = await f.read("file", generation, {});
  const identity = Promise.withResolvers<typeof response>();
  f.read.mockClear().mockReturnValueOnce(identity.promise);
  await f.render(2);
  await until(() => buttons(load).length === 2);
  await act(async () => {
    for (const press of buttons(load)) press();
  });
  await until(() => f.read.mock.calls.length === 1 && f.calls.chunks.length === 3);
  const path = await f.queue.readAsset("file", f.file.id, f.file.sha256);
  expect(path).toBeTruthy();
  expect(count()).toBe(0);
  expect(buttons(load)).toHaveLength(0);
  await act(async () => {
    await emptyDelta(f);
    identity.resolve(response);
  });
  await until(() => count() === 2);
  expect([...native.canvases.values()].map((pane) => pane.localFile)).toEqual(Array(2).fill("file://" + encodeURI(path!)));
  expect(f.queue.getSnapshot().pages.get("file")).toMatchObject({ selected: false, readiness: { status: "incomplete", reason: "body_unavailable" } });
  await f.network("offline");
  await f.network("wifi");
  await poll();
  expect(f.read).toHaveBeenCalledOnce();
  expect(f.calls.manifests).toEqual(["file"]);
  expect(f.calls.chunks).toHaveLength(3);
});

it("requires a separate identity read for a cached original and never guesses from the manifest", async () => {
  const f = await setup("file");
  await cacheCopy(f, "file");
  const calls = structuredClone(f.calls);
  await f.render();
  await until(() => native.buttons.has(load));
  await poll();
  expect(count()).toBe(0);
  expect(f.read).not.toHaveBeenCalled();
  await tap(load);
  await until(() => count() === 1);
  expect(f.read).toHaveBeenCalledOnce();
  expect(f.calls).toEqual(calls);
});

it.each(["notebook", "whiteboard", "file"] as const)("refreshes only an effective %s pin while mounted and allowed", async (kind) => {
  const f = await setup(kind);
  const target = kind === "notebook" ? { kind: "space" as const, id: "w" } : { kind: "page" as const, id: kind };
  const reads = kind === "file" ? f.read : f.manifest;
  await f.render();
  await until(() => native.buttons.has(load));
  await f.network("metered");
  await act(async () => f.queue.pin(target, true));
  await poll();
  expect(reads).not.toHaveBeenCalled();
  await f.network("wifi");
  await until(() => count() === 1);
  expect(reads).toHaveBeenCalledOnce();
  await poll();
  await until(() => reads.mock.calls.length >= 2);
  await act(async () => f.queue.pin(target, false));
  await flush();
  const afterUnpin = reads.mock.calls.length;
  await poll();
  await f.network("offline");
  await f.network("wifi");
  expect(reads).toHaveBeenCalledTimes(afterUnpin);
  await f.render(0);
  await act(async () => f.queue.pin(target, true));
  await poll();
  expect(reads).toHaveBeenCalledTimes(afterUnpin);
});

it("drops a removed workspace grant between manifest and scopes, even after the page returns", async () => {
  const f = await setup("whiteboard");
  const pending = Promise.withResolvers<Awaited<ReturnType<SurfaceTransport["manifest"]>>>();
  const response = await f.manifest("whiteboard", null);
  f.manifest.mockClear().mockReturnValueOnce(pending.promise);
  await f.render();
  await until(() => native.buttons.has(load));
  await tap(load);
  await until(() => f.manifest.mock.calls.length === 1);
  await act(async () => {
    await catalog(f.replica, [space()], "2");
    await f.queue.settled();
    await catalog(f.replica, [space(), { ...page("whiteboard"), pageType: "whiteboard" }], "3");
    await f.queue.settled();
    pending.resolve(response);
  });
  await poll();
  expect(f.manifest).toHaveBeenCalledOnce();
  expect(f.items).not.toHaveBeenCalled();
  expect((await f.engine()).getSnapshot().items).toHaveLength(0);
  expect(count()).toBe(0);
});

it("does not follow a pending PDF cursor or a stale Load callback across accounts with the same page ID", async () => {
  const first = await setup("file");
  const second = await setup("file");
  const pending = Promise.withResolvers<Awaited<ReturnType<AnnotationTransport["read"]>>>();
  first.read.mockReturnValueOnce(pending.promise);
  await first.render();
  await until(() => native.buttons.has(load));
  const stale = buttons(load).at(-1)!;
  await tap(load);
  await until(() => first.read.mock.calls.length === 1);
  await second.render();
  await until(() => native.buttons.has(load));
  await act(async () => {
    stale();
    pending.resolve({ status: "page", incarnation: generation, file: first.file, mode: "full", annotations: [], deleted: [], cursor: null, next: "next" });
  });
  await poll();
  expect(first.read).toHaveBeenCalledOnce();
  expect(second.read).not.toHaveBeenCalled();
  expect(second.calls).toEqual(empty);
  expect(count()).toBe(0);
  expect((await fileInkSync(first.owner, "file")).getSnapshot().file).toBeNull();
});

it("does not repeat a failed one-shot action on reconnect and respects an explicit change to metered policy", async () => {
  const f = await setup("notebook");
  f.manifest.mockRejectedValueOnce(new SurfaceUnavailable("offline"));
  await f.render();
  await until(() => native.buttons.has(load));
  await tap(load);
  await until(() => native.buttons.has(load));
  await f.network("offline");
  await f.network("metered");
  await act(async () => f.queue.settings({ wifiOnly: false, budget: null }));
  await poll();
  expect(f.manifest).toHaveBeenCalledOnce();
  await tap(load);
  await until(() => count() === 1);
  expect(f.manifest).toHaveBeenCalledTimes(2);
});

it.each(["reconnect", "restart"])("journals rapid offline strokes, undo and detached delivery once, then drains the closed board on %s", async (resume) => {
  const f = await setup("whiteboard");
  await new SurfaceInkSync(f.replica, "whiteboard", f.surfaces).pull();
  await f.network("offline");
  await f.render(2);
  await until(() => count() === 2);
  const engine = await f.engine();
  const [left, right] = [...native.canvases.values()];
  const stroke = (id: string): InkCommit => ({
    id,
    kind: "stroke",
    endedAtMs: 1,
    scripted: false,
    edits: [{ items: [{ id, payload: { data: "TkkBQAABKAABAAAA" } }] }],
  });
  const a = stroke(randomUUID()),
    b = stroke(randomUUID()),
    c = stroke(randomUUID());
  await act(async () => {
    left!.onGestureCommit(a);
    right!.onGestureCommit(b);
    left!.onGestureCommit({ ...a, id: randomUUID(), kind: "undo", edits: [{ replace: a.id, items: [] }] });
  });
  await until(() => engine.getSnapshot().pending === 3);
  expect(engine.getSnapshot().items.map((item) => item.id)).toEqual([b.id]);
  expect(f.ops).not.toHaveBeenCalled();
  await f.render(0);
  expect(deliverDetached(right!.channel, JSON.stringify(b))).toBe(true);
  expect(deliverDetached(right!.channel, JSON.stringify(c))).toBe(true);
  await until(() => engine.getSnapshot().pending === 4);
  expect(engine.getSnapshot().items.map((item) => item.id)).toEqual([b.id, c.id]);
  expect(await f.replica.read("SELECT op_id FROM surface_ink_ops")).toHaveLength(4);
  await f.network("wifi");
  if (resume === "restart") {
    await f.close();
    native.fixtures.delete(f.owner.userId);
    const reopened = await f.manager.open(f.account);
    try {
      const cold = new SurfaceInkSync(reopened, "whiteboard", f.surfaces);
      await cold.load();
      expect(cold.getSnapshot().items.map((item) => item.id)).toEqual([b.id, c.id]);
      expect(cold.getSnapshot().pending).toBe(4);
      await cold.sync();
      expect(f.ops).toHaveBeenCalledOnce();
      expect(f.ops.mock.calls[0]![1]).toHaveLength(4);
      expect(cold.getSnapshot().pending).toBe(0);
      expect(await reopened.read("SELECT * FROM surface_ink_ops")).toHaveLength(0);
    } finally {
      await reopened.close();
    }
    return;
  }
  await drainInk(f.owner);
  expect(f.ops).toHaveBeenCalledOnce();
  expect(f.ops.mock.calls[0]![1]).toHaveLength(4);
  expect(engine.getSnapshot().pending).toBe(0);
  const reads = f.manifest.mock.calls.length;
  await f.render();
  await until(() => count() === 1);
  await poll();
  expect(f.manifest).toHaveBeenCalledTimes(reads);
});

it("reconciles an accepted sheet without leaving the clean notebook polling", async () => {
  const f = await setup("notebook");
  await new SurfaceInkSync(f.replica, "notebook", f.surfaces).pull();
  await f.render();
  await until(() => native.buttons.has("notebook.addSheet"));
  await tap("notebook.addSheet");
  const engine = await surfaceSync(f.owner, "notebook");
  await until(() => engine.getSnapshot().scopes.length === 2 && engine.getSnapshot().pending === 0);
  expect(f.ops).toHaveBeenCalledOnce();
  const reads = f.manifest.mock.calls.length;
  await poll();
  expect(f.manifest).toHaveBeenCalledTimes(reads);
});

it("sends a journalled PDF gesture immediately under its known identity and goes quiet after acknowledgement", async () => {
  const f = await setup("file");
  await cacheCopy(f, "file");
  await new FileInkSync(f.replica, "file", f.annotations).pull();
  await f.render();
  await until(() => count() === 1);
  const engine = await f.engine();
  await act(async () => {
    [...native.canvases.values()][0]!.onGestureCommit({
      id: randomUUID(),
      kind: "stroke",
      scripted: false,
      endedAtMs: 1,
      edits: [{ items: [{ id: randomUUID(), color: "blue", anchor: { v: 1, pages: [{ page: 1 }], strokes: [] } }] }],
    });
  });
  await until(() => f.write.mock.calls.length === 1 && engine.getSnapshot().pending === 0);
  expect(f.write.mock.calls[0]!.slice(0, 3)).toEqual(["file", generation, f.file]);
  await poll();
  expect(f.read).toHaveBeenCalledTimes(2);
});

it.each(["close", "unpin", "interrupt"] as const)("fences a delayed pin response on %s before the next request or commit", async (why) => {
  const f = await setup("notebook");
  const pending = Promise.withResolvers<Awaited<ReturnType<SurfaceTransport["manifest"]>>>();
  const response = await f.manifest("notebook", null);
  f.manifest.mockClear().mockReturnValueOnce(pending.promise);
  const target = { kind: "page" as const, id: "notebook" };
  await f.queue.pin(target, true);
  await f.queue.settled();
  await f.render();
  await until(() => f.manifest.mock.calls.length === 1);
  const beforeSend = f.manifest.mock.calls[0]![2]!;
  if (why === "close") await f.render(0);
  if (why === "unpin") await act(async () => f.queue.pin(target, false));
  if (why === "interrupt") {
    await f.network("offline");
    await f.network("wifi");
  }
  await flush();
  expect(() => beforeSend()).toThrow();
  await act(async () => pending.resolve(response));
  await flush();
  expect(f.items).not.toHaveBeenCalled();
  expect(await f.replica.read("SELECT * FROM surface_ink_heads")).toHaveLength(0);
});

it("keeps a gesture durable when its pane closes in the middle of a refresh", async () => {
  const f = await setup("whiteboard");
  await new SurfaceInkSync(f.replica, "whiteboard", f.surfaces).pull();
  const response = await f.manifest("whiteboard", null);
  const pending = Promise.withResolvers<typeof response>();
  f.manifest.mockClear().mockReturnValueOnce(pending.promise);
  await f.render();
  await until(() => count() === 1);
  await tap(refresh);
  await until(() => f.manifest.mock.calls.length === 1);
  const engine = await f.engine();
  await act(async () => {
    [...native.canvases.values()][0]!.onGestureCommit({
      id: randomUUID(),
      kind: "stroke",
      scripted: false,
      endedAtMs: 1,
      edits: [{ items: [{ id: randomUUID(), payload: { data: "TkkBQAABKAABAAAA" } }] }],
    });
  });
  await until(() => engine.getSnapshot().pending === 1);
  expect(await f.replica.read("SELECT * FROM surface_ink_ops")).toHaveLength(1);
  await f.render(0);
  // A new pane can join the authored pass waiting behind the cancelled read.
  // Closing that pane must neither start another pull nor cancel the send.
  await f.render();
  await until(() => native.buttons.has(refresh));
  await tap(refresh);
  await f.render(0);
  expect(f.manifest).toHaveBeenCalledOnce();
  await act(async () => pending.resolve(response));
  await until(() => engine.getSnapshot().pending === 0);
  expect(f.ops).toHaveBeenCalledOnce();
  expect(f.manifest).toHaveBeenCalledTimes(2);
});

it.each(["changed", "absent"] as const)("never borrows a new original for a queued command with %s PDF identity", async (base) => {
  const f = await setup("file");
  const previous = new FileInkSync(f.replica, "file", f.annotations);
  await previous.pull();
  await previous.commit([{ items: [{ id: randomUUID(), color: "red", anchor: { v: 1, pages: [{ page: 1 }], strokes: [] } }] }]);
  if (base === "absent") await f.replica.write((tx) => tx.run({ table: "file_ink_reads" }, "DELETE FROM file_ink_reads"));
  f.read.mockClear().mockResolvedValue({
    status: "page",
    incarnation: generation,
    file: { ...f.file, id: "replacement" },
    mode: "full",
    annotations: [],
    deleted: [],
    cursor: "2",
    next: null,
  });
  await f.render();
  await until(() => native.buttons.has(load));
  await poll();
  await f.render(0);
  await drainInk(f.owner);
  expect(f.write).not.toHaveBeenCalled();
  expect((await f.engine()).getSnapshot()).toMatchObject({ pending: 0, file: null });
  expect(await f.replica.read("SELECT kind, page_id FROM ink_recovery")).toEqual([{ kind: "file", page_id: "file" }]);
  expect(f.calls).toEqual(empty);
});

it("does not display verified bytes with the same attachment ID and a different digest", async () => {
  const f = await setup("file");
  await cacheCopy(f, "file");
  f.read.mockResolvedValue({
    status: "page",
    incarnation: generation,
    file: { ...f.file, sha256: "1".repeat(64) },
    mode: "full",
    annotations: [],
    deleted: [],
    cursor: "2",
    next: null,
  });
  await f.render();
  await until(() => native.buttons.has(load));
  await tap(load);
  await until(() => f.read.mock.calls.length === 1 && native.buttons.has(load));
  await poll();
  expect(count()).toBe(0);
});

it("loads an evicted original through the reader when the PDF identity is already local", async () => {
  const f = await setup("file");
  await new FileInkSync(f.replica, "file", f.annotations).pull();
  f.read.mockClear();
  await f.render();
  await until(() => native.buttons.has(load));
  await poll();
  expect(f.calls).toEqual(empty);
  expect(f.read).not.toHaveBeenCalled();
  await tap(load);
  await until(() => count() === 1);
  await poll();
  expect(f.calls.manifests).toEqual(["file"]);
  expect(f.calls.chunks).toHaveLength(3);
  expect(f.read).toHaveBeenCalledOnce();
});

it("resumes a cold pending PDF without acquiring its missing original and stops once clean", async () => {
  const f = await setup("file");
  const previous = new FileInkSync(f.replica, "file", f.annotations);
  await previous.pull();
  await previous.commit([{ items: [{ id: randomUUID(), color: "red", anchor: { v: 1, pages: [{ page: 1 }], strokes: [] } }] }]);
  await f.network("offline");
  await f.render();
  await until(() => native.buttons.has(load));
  const engine = await f.engine();
  expect(engine.getSnapshot().pending).toBe(1);
  expect(f.write).not.toHaveBeenCalled();
  await f.network("wifi");
  await poll();
  await until(() => engine.getSnapshot().pending === 0);
  const reads = f.read.mock.calls.length;
  await poll();
  expect(f.read).toHaveBeenCalledTimes(reads);
  expect(f.write).toHaveBeenCalledOnce();
  expect(f.calls).toEqual(empty);
});

it("drops a workspace pin when a page moves and refuses a stale Load after its grant is removed", async () => {
  const f = await setup("whiteboard");
  await f.queue.pin({ kind: "space", id: "w" }, true);
  await f.queue.settled();
  await f.render();
  await until(() => count() === 1);
  await act(async () => {
    await catalog(f.replica, [space(), space("other"), { ...page("whiteboard", "other"), pageType: "whiteboard" }], "2");
    await f.queue.settled();
  });
  const reads = f.manifest.mock.calls.length;
  await poll();
  expect(f.manifest).toHaveBeenCalledTimes(reads);
  const stale = buttons(refresh).at(-1)!;
  await act(async () => {
    await catalog(f.replica, [space()], "3");
    await f.queue.settled();
    stale();
  });
  await poll();
  expect(f.manifest).toHaveBeenCalledTimes(reads);
});

it.each(["drawn", "blank", "partial", "items"] as const)("keeps an accepted sheet offline if reconciliation fails (%s)", async (mode) => {
  const f = await setup("notebook");
  await new SurfaceInkSync(f.replica, "notebook", f.surfaces).pull();
  await f.network("offline");
  await f.render();
  await until(() => native.buttons.has("notebook.addSheet"));
  await tap("notebook.addSheet");
  const engine = await surfaceSync(f.owner, "notebook");
  await until(() => engine.getSnapshot().pending === 1 && native.buttons.has("notebook.moveUp"));
  const sheets = engine.scopes().map(({ id, order, paper, height }) => ({ id, order, paper, height }));
  const id = randomUUID();
  if (mode !== "blank") {
    await act(async () =>
      [...native.canvases.values()][0]!.onGestureCommit({
        id,
        kind: "stroke",
        endedAtMs: 1,
        scripted: false,
        edits: [{ items: [{ id, payload: { data: "TkkBQAABKAABAAAA" } }] }],
      }),
    );
    await until(() => engine.getSnapshot().pending === 2);
  }
  const ops = f.ops.getMockImplementation()!;
  f.ops.mockImplementationOnce(async (page, batch, beforeSend) => {
    const results = await ops(page, mode === "partial" ? batch.slice(0, 1) : batch, beforeSend);
    if (mode === "items") f.items.mockRejectedValueOnce(new SurfaceUnavailable("offline"));
    else f.manifest.mockRejectedValueOnce(new SurfaceUnavailable("offline"));
    return results;
  });
  const published: string[][] = [];
  const stop = engine.subscribe(() => published.push(engine.scopes().map((s) => s.id)));
  await f.network("wifi");
  await act(async () => drainInk(f.owner));
  stop();
  await f.network("offline");
  expect(f.ops).toHaveBeenCalledOnce();
  const cold = new SurfaceInkSync(f.replica, "notebook", f.surfaces);
  await cold.load();
  for (const sync of [cold, engine]) {
    expect(sync.getSnapshot()).toMatchObject({ pending: mode === "partial" ? 1 : 0, failed: 0, editable: true });
    expect(sync.getSnapshot().items.map((i) => [i.scopeId, i.id])).toEqual(mode === "blank" ? [] : [[sheets[1]!.id, id]]);
    expect(sync.scopes().map(({ id, order, paper, height }) => ({ id, order, paper, height }))).toEqual(sheets);
  }
  expect(published.every((ids) => ids.length === 2)).toBe(true);
  expect(await f.replica.read("SELECT scope_id FROM surface_ink_cursors")).toEqual([{ scope_id: "scope" }]);
  expect(native.buttons.has("notebook.moveUp")).toBe(true);
  await f.render(0);
  if (mode === "partial") {
    await f.network("wifi");
    await drainInk(f.owner);
    expect(f.ops.mock.calls[1]![1].map((op) => op.opId)).toEqual([f.ops.mock.calls[0]![1][1]!.opId]);
    expect(engine.getSnapshot()).toMatchObject({ pending: 0, failed: 0, items: [{ id }] });
  } else {
    const before = f.manifest.mock.calls.length;
    await f.network("wifi");
    await f.render();
    await poll();
    expect(f.manifest).toHaveBeenCalledTimes(before);
  }
});

async function emptyDelta(f: Fixture, session = "session", incarnation = generation) {
  const frames = await f.replica.readSnapshot(readFrames);
  await applyChanges(
    f.replica,
    session,
    frames,
    {
      changes: [],
      watermark: { incarnation, seq: "2", frameCount: frames.length, proof: "x".repeat(43) },
      cursor: { stream: "catalog", generation: incarnation, position: "done" },
    },
    Date.now(),
  );
}

it("finishes an explicit notebook Load across an empty catalog delta", async () => {
  const f = await setup("notebook");
  const pending = Promise.withResolvers<SurfaceItemsPage>();
  const response = await f.items("notebook", "scope", {});
  const id = randomUUID();
  f.items.mockClear().mockReturnValueOnce(pending.promise);
  await f.render();
  await until(() => native.buttons.has(load));
  await tap(load);
  await until(() => f.items.mock.calls.length === 1);
  await act(async () => {
    await emptyDelta(f);
    await f.items.mock.calls[0]![3]!();
    await emptyDelta(f);
    pending.resolve({
      ...response,
      items: [{ id, scopeId: "scope", rev: 1, order: "a0", type: "stroke", payload: { data: "TkkBQAABKAABAAAA" } } as SurfaceItemsPage["items"][number]],
    });
  });
  await until(() => native.buttons.has(load) || native.buttons.has(refresh));
  const cold = new SurfaceInkSync(f.replica, "notebook", f.surfaces);
  await cold.load();
  expect(await f.replica.read("SELECT scope_id, cursor FROM surface_ink_cursors")).toEqual([{ scope_id: "scope", cursor: 1 }]);
  expect(cold.getSnapshot().items.map((item) => item.id)).toEqual([id]);
  expect(count()).toBe(1);
  await poll();
  expect(f.items).toHaveBeenCalledOnce();
});

it("does not present a manifest-only notebook as an editable blank on restart", async () => {
  const f = await setup("notebook");
  f.items.mockRejectedValueOnce(new SurfaceUnavailable("offline"));
  await expect(new SurfaceInkSync(f.replica, "notebook", f.surfaces).pull()).rejects.toBeInstanceOf(SurfaceUnavailable);
  await f.render();
  await until(() => native.buttons.has(load) || count() > 0);
  await poll();
  expect(count()).toBe(0);
  expect(native.buttons.has("notebook.addSheet")).toBe(false);
  expect((await f.engine()).getSnapshot()).toMatchObject({ scopes: [], editable: false });
  expect(f.items).toHaveBeenCalledOnce();
  await tap(load);
  await until(() => count() === 1);
  expect(f.items).toHaveBeenCalledTimes(2);
});

const build6Migrations = replicaMigrations.slice(
  0,
  replicaMigrations.indexOf(fileRetryMigration) + 1,
);

// Persist the Build 6 state after fourth-sheet acknowledgements and an
// interrupted item read. The saved sibling cursors can predate the new sheet.
async function seedInterruptedBuild6(
  replica: Replica,
  head: Extract<Awaited<ReturnType<SurfaceTransport["manifest"]>>, { notModified: false }>,
  cursors: readonly SurfaceItemsPage[],
  confirmed: readonly Pick<SurfaceItemsPage["items"][number], "id" | "scopeId" | "order" | "type" | "rev" | "payload">[],
  queued: SurfaceMutation[],
) {
  const { pageId, epoch } = head.manifest;
  await replica.write(function* (tx) {
    yield* tx.run({ table: "surface_ink_heads" }, "INSERT INTO surface_ink_heads VALUES (?, ?, ?)", [pageId, JSON.stringify(head.manifest), head.etag]);
    for (const { scopeId, cursor } of cursors) {
      yield* tx.run({ table: "surface_ink_cursors" }, "INSERT INTO surface_ink_cursors VALUES (?, ?, ?, ?, ?)", [
        pageId,
        scopeId,
        cursor,
        epoch.incarnation,
        epoch.generation,
      ]);
    }
    for (const item of confirmed)
      yield* tx.run({ table: "surface_ink_items" }, "INSERT INTO surface_ink_items VALUES (?, ?, ?, ?, ?, ?, ?)", [
        pageId,
        item.id,
        item.scopeId,
        item.type,
        item.order,
        item.rev,
        JSON.stringify(item.payload),
      ]);
    if (queued.length)
      yield* tx.run({ table: "surface_ink_ops" }, "INSERT INTO surface_ink_ops(op_id, page_id, mutations, created_at) VALUES (?, ?, ?, ?)", [
        randomUUID(),
        pageId,
        JSON.stringify(queued),
        Date.now(),
      ]);
  });
}

it.each([fileRetryMigration.id, 303, 304, 305, 3])("recovers interleaved Build 6 sheets offline from migration %i and verifies only completed reads", async (last) => {
  const dir = makeTestTempDir("ink-build6-local-");
  dirs.push(dir);
  const owner = { issuer: identity.canonicalOrigin, instanceId: identity.instanceId, userId: randomUUID() };
  const account = { ...identity, accountId: owner.userId };
  const pageId = randomUUID();
  const epoch = { incarnation: generation, generation: 1 };
  const date = new Date(0).toISOString();
  const repeatedSibling = last === 3;
  const seq = repeatedSibling ? 10 : 9;
  type Scope = SurfaceManifest["scopes"][number];
  const scope = (index: number, itemSeq: number, itemCount: number): Scope => ({
    id: randomUUID(),
    kind: "sheet" as const,
    order: "a" + index,
    height: 1414.2,
    paper: { kind: "blank" as const },
    rev: 1,
    seq: index + 1,
    itemSeq,
    itemCount,
    createdBy: owner.userId,
    createdAt: date,
    updatedAt: date,
    deletedAt: null,
  });
  const first = scope(0, 0, 0);
  const second = scope(1, repeatedSibling ? 8 : 6, repeatedSibling ? 2 : 1);
  const third = scope(2, 7, 1);
  const fourth = scope(3, seq, 3);
  const payload = { data: "TkkBAAABPIiZpuW3MwIoFAAAZFAnDw==" };
  const manifest: SurfaceManifest = {
    pageId,
    pageType: "notebook",
    schemaVersion: 1,
    epoch,
    seq,
    lowWater: 0,
    scopes: [first, second, third, fourth],
    itemTypes: ["stroke"],
    actions: { edit: true },
    limits: SURFACE_LIMITS,
  };
  const items = (scope: Scope) => Array.from({ length: scope.itemCount }, (_, index) => ({
    id: randomUUID(), scopeId: scope.id, order: "a" + index, type: "stroke" as const, rev: 1, payload,
    bounds: [0, 0, 1, 1] as [number, number, number, number], createdAt: date, updatedAt: date,
  }));
  const saved = items(fourth);
  const older = [first, second, third].map((scope): SurfaceItemsPage => ({
    scopeId: scope.id, mode: "full", epoch, items: items(scope), deleted: [], next: null, cursor: scope.itemSeq || 1,
  }));
  const head = { notModified: false, manifest, etag: "build6" } as const;
  const prefix = replicaMigrations.slice(0, replicaMigrations.findIndex(({ id }) => id === last) + 1);
  const old = await new ReplicaManager(nodeSql, nodeFiles(dir), prefix).open(account);
  try {
    await catalog(old, [space(), { ...page(pageId), pageType: "notebook" }]);
    await seedInterruptedBuild6(old, head, older, [...older.flatMap((part) => part.items), ...saved], []);
  } finally {
    await old.close();
  }

  const f = await fixture(dir, { account });
  f.network("offline");
  native.owners.set(owner.userId, owner);
  native.fixtures.set(owner.userId, f);
  native.queue = f.queue;
  const final: SurfaceItemsPage = { scopeId: fourth.id, mode: "full", epoch, items: saved, deleted: [], next: null, cursor: seq };
  const surfaces = {
    manifest: vi.fn<SurfaceTransport["manifest"]>(async () => head),
    items: vi.fn<SurfaceTransport["items"]>(async () => final),
    ops: vi.fn<SurfaceTransport["ops"]>(async (_, batch) => batch.map(({ opId, mutations }) => ({
      opId, outcome: "applied", status: 200, replayed: false,
      items: mutations.flatMap((m) => m.op === "create" ? [{ id: m.item.id, rev: 1 }] : []),
      scopes: [],
    }))),
  };
  native.transports.set(owner.userId, { surfaces, annotations: { incarnation: vi.fn(), read: vi.fn(), write: vi.fn() } });
  await act(async () => root.render(<SurfaceInkPage identity={owner} pageId={pageId} t={t} scheme="light" board={false} />));
  await until(() => count() === 1);
  for (let i = 0; i < 3; i++) await tap("notebook.moveDown");
  const canvas = [...native.canvases.values()][0]!;
  expect(canvas.update[0]!.edits[0]!.items).toEqual(saved.map(({ id, payload }) => ({ id, payload })));
  expect(surfaces.manifest).not.toHaveBeenCalled();
  expect(surfaces.items).not.toHaveBeenCalled();
  await act(async () => app("background"));
  const stroke = { id: randomUUID(), payload };
  await act(async () => canvas.onGestureCommit({ id: randomUUID(), kind: "stroke", endedAtMs: 1, scripted: false, edits: [{ items: [stroke] }] }));
  const engine = await surfaceSync(owner, pageId);
  await until(() => engine.getSnapshot().pending === 1);
  await act(async () => root.render(null));

  surfaces.items.mockResolvedValueOnce({ ...final, items: saved.slice(0, 1), next: "second", cursor: null });
  surfaces.items.mockRejectedValueOnce(new SurfaceUnavailable("offline"));
  await expect(engine.pull()).rejects.toBeInstanceOf(SurfaceUnavailable);
  const cursor = () => f.replica.read("SELECT cursor FROM surface_ink_cursors WHERE scope_id = ?", [fourth.id]);
  expect(await cursor()).toEqual([]);
  expect(engine.scopes().map(({ id }) => id)).toContain(fourth.id);
  expect(surfaces.items.mock.calls.map((call) => call[2])).toEqual([{}, { next: "second" }]);
  expect(surfaces.ops).not.toHaveBeenCalled();

  await engine.sync();
  expect(await cursor()).toEqual([{ cursor: seq }]);
  expect(surfaces.ops).toHaveBeenCalledOnce();
  expect(await f.replica.read("SELECT manifest->'authoredSheets' AS authored FROM surface_ink_heads WHERE page_id = ?", [pageId])).toEqual([{ authored: null }]);
  await f.close();
  native.fixtures.delete(owner.userId);
  const cold = await f.manager.open(account);
  try {
    const reopened = new SurfaceInkSync(cold, pageId, surfaces);
    await reopened.load();
    expect(reopened.getSnapshot().items.filter((item) => item.scopeId === fourth.id).map(({ id }) => id)).toEqual([...saved, stroke].map(({ id }) => id));
    expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  } finally {
    await cold.close();
  }
});

it.each([
  { history: "one stroke", pending: false, switches: [], priorErase: false, newSibling: false },
  { history: "one stroke and a pending gesture", pending: true, switches: [], priorErase: false, newSibling: false },
  { history: "interleaved ink after an earlier erase", pending: false, switches: [[2]], priorErase: true, newSibling: false },
  { history: "repeated switches after an earlier erase", pending: true, switches: [[2], [1, 2]], priorErase: true, newSibling: false, incomplete: true },
  { history: "repeated switches across two siblings", pending: true, switches: [[2], [1], [2]], priorErase: false, newSibling: false },
  { history: "two newly authored sheets", pending: false, switches: [[3], [2], [3]], priorErase: false, newSibling: true },
])(
  "opens the acknowledged fourth sheet after a disconnected Build 6 upgrade with $history",
  async ({ pending, switches, priorErase, newSibling, incomplete = false }) => {
    // @ts-expect-error The loopback server fixture is a plain ESM script.
    const { fixture: loopback, ok } = await import("../sync/cell-edit-fixture.mjs");
    const { inkTransports } = await vi.importActual<typeof import("../../src/ink/sync/transport")>("../../src/ink/sync/transport");
    const cleanup: (() => Promise<void>)[] = [];
    try {
      const { browser, connect } = await loopback(cleanup);
      const { client, identity: owner } = await connect();
      const account = { canonicalOrigin: owner.issuer, accountId: owner.userId, instanceId: owner.instanceId };
      const api = inkTransports(client, owner, async () => undefined);
      ok(await browser.put("/api/admin/settings", { pageTypes: { notebook: true } }));
      const workspaceId = await browser.personalWorkspace();
      const pageId: string = ok(await browser.post("/api/pages", { workspaceId, pageType: "notebook", title: "Build 6 upgrade" })).page.id;
      async function manifest() {
        const head = await api.surfaces.manifest(pageId, null);
        if (head.notModified) throw new Error("Expected an unconditional manifest");
        return head;
      }
      async function apply(head: SurfaceManifest, mutations: SurfaceMutation[]) {
        const [result] = await api.surfaces.ops(pageId, [{ opId: randomUUID(), ...head.epoch, baseSeq: head.seq, mutations }], async () => (start) => start());
        if (result?.outcome !== "applied") throw new Error(JSON.stringify(result));
        return result;
      }
      const initial = (await manifest()).manifest;
      const first = initial.scopes[0]!;
      const firstRead = await api.surfaces.items(pageId, first.id, {});
      const sheet = (after: string) => ({
        id: randomUUID(),
        kind: "sheet" as const,
        order: keyBetween(after, null),
        height: first.height!,
        paper: first.paper!,
      });
      const second = sheet(first.order),
        third = sheet(second.order),
        fourth = sheet(third.order);
      const fifth = newSibling ? sheet(fourth.order) : undefined;
      await apply(initial, [
        { op: "addScope", scope: second },
        { op: "addScope", scope: third },
      ]);
      const previousSheets = [first, second, third];
      const newSheets = fifth ? [fourth, fifth] : [fourth];
      const expectedSheets = [...previousSheets, ...newSheets].map(({ id }) => id);
      const siblingSheets = fifth ? [...previousSheets, fifth] : previousSheets;
      const ink = () => ({ id: randomUUID(), payload: { data: "TkkBAAABPIiZpuW3MwIoFAAAZFAnDw==" } });
      const queued = ink(),
        drawn = ink(),
        late = ink();
      const create = (item: ReturnType<typeof ink>, scopeId: string, order: string): SurfaceMutation => ({
        op: "create", item: { ...item, scopeId, type: "stroke", order },
      });
      if (priorErase) {
        const earlier = ink();
        await apply((await manifest()).manifest, [create(earlier, second.id, "a0")]);
        await apply((await manifest()).manifest, [{ op: "delete", id: earlier.id, baseRev: 1 }]);
      }
      const middleReads = await Promise.all([second, third].map(({ id }) => api.surfaces.items(pageId, id, {})));
      const orders = new Map<string, string>();
      const append = (item: ReturnType<typeof ink>, scopeId: string) => {
        const order = keyBetween(orders.get(scopeId) ?? null, null);
        orders.set(scopeId, order);
        return create(item, scopeId, order);
      };
      const saved = [ink()];
      const mutations: SurfaceMutation[] = [{ op: "addScope", scope: fourth }, append(saved[0]!, fourth.id)];
      if (fifth) mutations.push({ op: "addScope", scope: fifth });
      for (const visits of switches) {
        const next = ink();
        saved.push(next);
        for (const index of visits) mutations.push(append(ink(), siblingSheets[index]!.id));
        mutations.push(append(next, fourth.id));
      }
      const receipt = await apply((await manifest()).manifest, mutations);
      const interrupted = await manifest();
      // Build 6 journals the receipt's revisions before the fourth sheet's
      // first item read. Seed those acknowledged rows directly from the ops.
      const acknowledged = mutations.flatMap((mutation) => {
        if (mutation.op !== "create" || mutation.item.scopeId !== fourth.id) return [];
        return [{ ...mutation.item, rev: receipt.items.find(({ id }) => id === mutation.item.id)!.rev }];
      });
      const siblings = await Promise.all([...new Set(switches.flat())].map((index) => api.surfaces.items(pageId, siblingSheets[index]!.id, {})));
      const cursors = [firstRead, ...middleReads].map((read) => siblings.find(({ scopeId }) => scopeId === read.scopeId) ?? read);
      const queuedCreate = append(queued, fourth.id);
      const dir = makeTestTempDir("ink-build6-");
      dirs.push(dir);
      const legacy = await new ReplicaManager(nodeSql, nodeFiles(dir), build6Migrations).open(account);
      try {
        const frames = [
          { type: "sidebar" as const, hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null },
          space(workspaceId),
          { ...page(pageId, workspaceId), pageType: "notebook" as const },
        ];
        await replaceCatalog(
          legacy,
          "session",
          {
            incarnation: initial.epoch.incarnation,
            seq: "1",
            frameCount: frames.length,
            proof: "x".repeat(43),
          },
          frames,
          Date.now(),
        );
        await seedInterruptedBuild6(
          legacy,
          interrupted,
          cursors,
          [...acknowledged, ...siblings.flatMap(({ items }) => items)],
          pending ? [queuedCreate] : [],
        );
      } finally {
        await legacy.close();
      }

      const f = await fixture(dir, { account });
      native.owners.set(owner.userId, owner);
      native.fixtures.set(owner.userId, f);
      native.queue = f.queue;
      f.network("offline");
      const pin = { kind: "page" as const, id: pageId };
      await f.queue.pin(pin, true);
      await f.queue.settled();
      const ops = vi.fn(api.surfaces.ops);
      const items = vi.fn(api.surfaces.items);
      const manifests: boolean[] = [];
      let online = false;
      const surfaces: SurfaceTransport = {
        ...api.surfaces,
        ops,
        items,
        async manifest(...args) {
          if (!online) throw new SurfaceUnavailable("offline");
          const result = await api.surfaces.manifest(...args);
          manifests.push(result.notModified);
          return result;
        },
      };
      native.transports.set(owner.userId, { ...api, surfaces });
      await act(async () => root.render(<SurfaceInkPage identity={owner} pageId={pageId} t={t} scheme="light" board={false} />));
      await until(() => count() === 1);
      const sync = await surfaceSync(owner, pageId);
      expect(await f.replica.read("SELECT id FROM surface_ink_items WHERE scope_id = ? ORDER BY ord", [fourth.id])).toEqual(saved.map(({ id }) => ({ id })));
      expect(sync.scopes().map(({ id }) => id)).toEqual(expectedSheets);
      expect(await f.replica.read("SELECT scope_id FROM surface_ink_cursors")).toHaveLength(3);
      const readiness = f.queue.getSnapshot().pages.get(pageId)?.readiness;
      expect(readiness).toBeDefined();
      expect(readiness?.status).not.toBe("ready");
      for (let i = 0; i < 3; i++) await tap("notebook.moveDown");
      if (fifth) {
        await tap("notebook.moveDown");
        const fifthInk = siblings.find(({ scopeId }) => scopeId === fifth.id)!.items.map(({ id, payload }) => ({ id, payload }));
        expect([...native.canvases.values()][0]!.update[0]!.edits[0]!.items).toEqual(fifthInk);
        expect(native.buttons.has("notebook.moveDown")).toBe(false);
        await tap("notebook.moveUp");
      }
      const canvas = [...native.canvases.values()][0]!;
      const original = pending ? [...saved, queued] : saved;
      expect(canvas.update[0]!.edits[0]!.items).toEqual(original);
      expect(JSON.parse(canvas.palette!)).toMatchObject({ editable: !incomplete });
      expect(sync.getSnapshot().incompleteSheets).toEqual(incomplete ? [fourth.id] : []);
      expect(native.buttons.has("notebook.addSheet")).toBe(true);
      const gesture: InkCommit = { id: randomUUID(), kind: "stroke", endedAtMs: 1, scripted: false, edits: [{ items: [drawn] }] };
      if (incomplete) {
        expect(native.buttons.has(load)).toBe(true);
        await expect(sync.commit(fourth.id, gesture.edits)).rejects.toMatchObject({ reason: "read_only" });
        await expect(sync.commit(fourth.id, [{ replace: saved[0]!.id, items: [] }])).rejects.toMatchObject({ reason: "read_only" });
        expect(sync.getSnapshot().pending).toBe(Number(pending));
      } else {
        await act(async () => canvas.onGestureCommit(gesture));
        await until(() => sync.getSnapshot().pending === Number(pending) + 1);
      }
      await act(async () => f.queue.pin(pin, false));
      await tap("notebook.moveUp");
      const newStrokes = incomplete ? [] : [drawn, late];
      if (!incomplete) {
        const event = JSON.stringify({ ...gesture, id: randomUUID(), edits: [{ items: [late] }] });
        await act(async () => {
          expect(deliverDetached(canvas.channel, event)).toBe(true);
          deliverDetached(canvas.channel, event);
        });
        await until(() => sync.getSnapshot().pending === Number(pending) + 2);
      }
      await act(async () => root.render(null));
      expect(ops).not.toHaveBeenCalled();

      await f.close();
      native.fixtures.delete(owner.userId);
      const resumed = await fixture(dir, { account });
      native.fixtures.set(owner.userId, resumed);
      native.queue = resumed.queue;
      const reopened = new SurfaceInkSync(resumed.replica, pageId, surfaces);
      await reopened.load();
      expect(reopened.scopes().map(({ id }) => id)).toEqual(expectedSheets);
      const fourthInk = (engine: SurfaceInkSync) => engine.getSnapshot().items.filter(({ scopeId }) => scopeId === fourth.id).map(({ id }) => id);
      expect(fourthInk(reopened)).toEqual([...original, ...newStrokes].map(({ id }) => id));
      // The pending variant also exercises a server deletion before the first
      // complete item read. The queued creates must leave the deletion intact.
      if (pending) await apply(interrupted.manifest, [{ op: "delete", id: saved[0]!.id, baseRev: 1 }]);
      online = true;
      if (incomplete) {
        items.mockRejectedValueOnce(new SurfaceUnavailable("offline"));
        await expect(reopened.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
        expect(reopened.getSnapshot().incompleteSheets).toEqual([fourth.id]);
        expect(await resumed.replica.read("SELECT cursor FROM surface_ink_cursors WHERE scope_id = ?", [fourth.id])).toEqual([]);
        expect(ops).not.toHaveBeenCalled();
        items.mockClear();
        manifests.length = 0;
      }
      await reopened.sync();
      expect(manifests).toEqual([incomplete || !pending]);
      expect(items.mock.calls.map((call) => [call[1], call[2]])).toEqual(newSheets.map(({ id }) => [id, {}]));
      expect(reopened.getSnapshot().incompleteSheets).toEqual([]);
      await reopened.sync();
      expect(ops).toHaveBeenCalledOnce();
      expect(ops.mock.calls[0]![1]).toHaveLength(Number(pending) + newStrokes.length);
      expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
      const expected = [...(pending ? [...saved.slice(1), queued] : saved), ...newStrokes].map(({ id }) => id);
      expect((await api.surfaces.items(pageId, fourth.id, {})).items.map(({ id }) => id)).toEqual(expected);
      for (const { scopeId, items: before } of siblings) {
        expect((await api.surfaces.items(pageId, scopeId, {})).items).toEqual(before);
      }
      const cold = new SurfaceInkSync(resumed.replica, pageId, surfaces);
      await cold.load();
      expect(fourthInk(cold)).toEqual(expected);
      expect(cold.getSnapshot().pending).toBe(0);
      expect(await resumed.replica.read(
        "SELECT manifest->'authoredSheets' AS authored, manifest->'incompleteSheets' AS incomplete FROM surface_ink_heads WHERE page_id = ?", [pageId],
      )).toEqual([{ authored: null, incomplete: null }]);
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  },
  90_000,
);

it("keeps remote sheets hidden and offers only a preview for unverified Build 6 drawings", async () => {
  const dir = makeTestTempDir("ink-build6-unverified-");
  dirs.push(dir);
  const pageId = randomUUID();
  const epoch = { incarnation: generation, generation: 1 };
  const scope = (order: string, seq: number, itemSeq: number, itemCount: number, createdBy = identity.accountId) => ({
    id: randomUUID(),
    kind: "sheet" as const,
    order,
    height: 1414.2,
    paper: { kind: "ruled" as const, spacing: 33.33 },
    rev: 1,
    seq,
    itemSeq,
    itemCount,
    createdBy,
    deletedAt: null,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  });
  const first = scope("a0", 1, 0, 0);
  const blank = scope("a1", 2, 0, 0);
  const partial = scope("a2", 3, 5, 2);
  const otherAuthor = scope("a3", 6, 7, 1, "another-account");
  // An erase and replacement can leave the same live count as the local rows.
  const replaced = scope("a4", 8, 11, 1);
  // The sibling addition explains just one of the two extra sequences. The
  // other could be a remote update of the locally stored first revision.
  const revised = scope("a5", 12, 15, 1);
  const interleaved = scope("a6", 14, 0, 0, "another-account");
  const pendingOnly = scope("a7", 16, 0, 0, "another-account");
  const stroke = (scopeId: string): SurfaceItemsPage["items"][number] => ({
    scopeId,
    id: randomUUID(),
    type: "stroke",
    order: "a0",
    rev: 1,
    payload: { data: "TkkBAAABPIiZpuW3MwIoFAAAZFAnDw==" },
    bounds: [0, 0, 1, 1],
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  });
  const cached = [partial, otherAuthor, replaced, revised].map(({ id }) => stroke(id));
  const queued = stroke(pendingOnly.id);
  const old = await new ReplicaManager(nodeSql, nodeFiles(dir), build6Migrations).open(identity);
  try {
    await catalog(old, [{ ...page(pageId), pageType: "notebook" }]);
    await seedInterruptedBuild6(
      old,
      {
        notModified: false,
        etag: null,
        manifest: {
          pageId,
          pageType: "notebook",
          schemaVersion: 1,
          epoch,
          seq: 16,
          lowWater: 0,
          scopes: [first, blank, partial, otherAuthor, replaced, revised, interleaved, pendingOnly],
          itemTypes: ["stroke"],
          actions: { edit: true },
          limits: SURFACE_LIMITS,
        },
      },
      [{ mode: "full", scopeId: first.id, epoch, cursor: 1, next: null, items: [], deleted: [] }],
      cached,
      [{ op: "create", item: { id: queued.id, scopeId: pendingOnly.id, type: "stroke", order: queued.order, payload: queued.payload } }],
    );
  } finally {
    await old.close();
  }
  const replica = await new ReplicaManager(nodeSql, nodeFiles(dir)).open(identity);
  try {
    const newStroke = stroke(replaced.id);
    const updatedStroke = { ...cached[3]!, rev: 2 };
    const current = new Map<string, SurfaceItemsPage["items"]>([
      [partial.id, [cached[0]!, { ...stroke(partial.id), order: "a1" }]],
      [otherAuthor.id, [cached[1]!]],
      [replaced.id, [newStroke]],
      [revised.id, [updatedStroke]],
    ]);
    const api: SurfaceTransport = {
      manifest: async () => ({ notModified: true }),
      items: async (_, scopeId) => ({ scopeId, epoch, mode: "full", items: current.get(scopeId) ?? [], deleted: [], next: null, cursor: 16 }),
      ops: vi.fn(),
    };
    const sync = new SurfaceInkSync(replica, pageId, api);
    await sync.load();
    expect(sync.scopes().map(({ id }) => id)).toEqual([first.id, partial.id, replaced.id, revised.id, pendingOnly.id]);
    expect(new Set(sync.getSnapshot().incompleteSheets)).toEqual(new Set([partial.id, replaced.id, revised.id, pendingOnly.id]));
    expect(sync.getSnapshot().items.find(({ scopeId }) => scopeId === pendingOnly.id)?.id).toBe(queued.id);
    expect(await replica.read("SELECT scope_id FROM surface_ink_items ORDER BY scope_id")).toEqual(
      [partial, otherAuthor, replaced, revised].map(({ id }) => id).sort().map((scope_id) => ({ scope_id })),
    );
    expect(await replica.read("SELECT scope_id FROM surface_ink_cursors")).toEqual([{ scope_id: first.id }]);
    const added = await sync.addSheet();
    const drawn = { id: randomUUID(), payload: { data: "TkkBAAABPIiZpuW3MwIoFAAAZFAnDw==" } };
    await sync.commit(added, [{ items: [drawn] }]);
    expect(sync.getSnapshot()).toMatchObject({ pending: 3 });
    expect(sync.scopes().at(-1)?.id).toBe(added);
    await sync.pull();
    expect(sync.getSnapshot()).toMatchObject({ incompleteSheets: [], pending: 3 });
    expect(sync.getSnapshot().items.filter(({ scopeId }) => scopeId === replaced.id)).toMatchObject([{ id: newStroke.id }]);
    expect(sync.getSnapshot().items.filter(({ scopeId }) => scopeId === revised.id)).toMatchObject([{ id: updatedStroke.id, rev: 2 }]);
    expect(api.ops).not.toHaveBeenCalled();
  } finally {
    await replica.close();
  }
});

// Reuse the loopback device sign-in only. Exercise the real transport and
// server receipts, including a web erase that overtakes the lost response.
it.each(["manifest", "receipt"] as const)(
  "reopens an upgraded notebook after a lost %s without duplicating or restoring deleted ink",
  async (lost) => {
    // @ts-expect-error The loopback server fixture is a plain ESM script.
    const { fixture: loopback, ok } = await import("../sync/cell-edit-fixture.mjs");
    const { inkTransports } = await vi.importActual<typeof import("../../src/ink/sync/transport")>("../../src/ink/sync/transport");
    const cleanup: (() => Promise<void>)[] = [];
    try {
      const server = await loopback(cleanup);
      const { browser } = server;
      const { client, identity } = await server.connect();
      const api = inkTransports(client, identity, async () => undefined).surfaces;
      ok(await browser.put("/api/admin/settings", { pageTypes: { notebook: true } }));
      const workspaceId = await browser.personalWorkspace();
      const pageId = ok(await browser.post("/api/pages", { workspaceId, pageType: "notebook", title: "Offline" })).page.id;
      const dir = makeTestTempDir("ink-upgrade-");
      dirs.push(dir);
      const account = { canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId };
      const replica = await new ReplicaManager(nodeSql, nodeFiles(dir)).open(account);
      cleanup.push(() => replica.close());
      const grant = { ...page(pageId), workspaceId, pageType: "notebook" };
      const initial = await api.manifest(pageId, null);
      if (initial.notModified) throw new Error("Missing test manifest");
      const incarnation = initial.manifest.epoch.incarnation;
      const seedGrant = async (target: typeof replica) => {
        await replaceCatalog(
          target,
          "session",
          { incarnation, seq: "1", frameCount: 2, proof: "x".repeat(43) },
          [{ type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null }, grant],
          Date.now(),
        );
      };
      await seedGrant(replica);
      const send = vi.fn(api.ops);
      const interrupted: SurfaceTransport = {
        ...api,
        async manifest(...args) {
          if (send.mock.calls.length) throw new SurfaceUnavailable("offline");
          return api.manifest(...args);
        },
        async ops(id, batch, beforeSend) {
          const results = await send(id, batch, beforeSend);
          expect(results.every((r) => r.outcome === "applied")).toBe(true);
          if (lost === "receipt") throw new SurfaceUnavailable("offline");
          return results;
        },
      };
      const sync = new SurfaceInkSync(replica, pageId, interrupted);
      await sync.sync();
      const first = sync.scopes()[0]!.id;
      const second = await sync.addSheet();
      const third = await sync.addSheet();
      const ink = () => ({ id: randomUUID(), payload: { data: "TkkBAAABPIiZpuW3MwIoFAAAZFAnDw==" } });
      const keep = ink(),
        erase = ink();
      await sync.commit(second, [{ items: [keep, erase] }]);
      await sync.commit(third, [{ items: [ink()] }]);
      await expect(sync.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
      const priorDir = makeTestTempDir("ink-before-access-migration-");
      dirs.push(priorDir);
      const old = await new ReplicaManager(nodeSql, nodeFiles(priorDir), build6Migrations).open(account);
      try {
        await seedGrant(old);
        for (const table of ["surface_ink_heads", "surface_ink_cursors", "surface_ink_items", "surface_ink_ops"]) {
          const rows = await replica.read("SELECT * FROM " + table);
          await old.write(function* (tx) {
            for (const row of rows) {
              const keys = Object.keys(row);
              yield* tx.run({ table }, `INSERT INTO ${table}(${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`, Object.values(row));
            }
          });
        }
      } finally {
        await old.close();
      }
      const upgraded = await new ReplicaManager(nodeSql, nodeFiles(priorDir)).open(account);
      cleanup.push(() => upgraded.close());
      const retry = new SurfaceInkSync(upgraded, pageId, { ...api, ops: send });
      await retry.load();
      expect(retry.getSnapshot().pending).toBe(lost === "receipt" ? 4 : 0);
      expect(retry.scopes().map((s) => s.id)).toEqual([first, second, third]);
      expect(retry.getSnapshot().items).toHaveLength(3);
      const path = "/api/pages/" + pageId + "/surface";
      const head: SurfaceManifest = ok(await browser.get(path));
      const sheet = head.scopes.find((s) => s.id === third)!;
      const mutations = [
        { op: "delete", id: erase.id, baseRev: 1 },
        { op: "deleteScope", id: third, baseRev: sheet.rev, baseItemSeq: sheet.itemSeq },
      ];
      expect(
        ok(await browser.post(path + "/ops", { operations: [{ opId: randomUUID(), ...head.epoch, baseSeq: head.seq, mutations }] })).results[0].outcome,
      ).toBe("applied");
      await retry.sync();
      if (lost === "receipt") {
        expect(send).toHaveBeenCalledTimes(2);
        const operations = send.mock.calls[0]![1];
        expect(send).toHaveBeenNthCalledWith(1, pageId, operations, expect.any(Function));
        expect(send).toHaveBeenNthCalledWith(2, pageId, operations, expect.any(Function));
      } else expect(send).toHaveBeenCalledOnce();
      const cold = new SurfaceInkSync(upgraded, pageId, api);
      await cold.load();
      expect(cold.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
      expect(cold.getSnapshot().scopes.map((s) => s.id)).toEqual([first, second]);
      expect(cold.getSnapshot().items.map((i) => i.id)).toEqual([keep.id]);
      expect(ok(await browser.get(path + "/scopes/" + second + "/items")).items).toMatchObject([{ id: keep.id }]);
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  },
  60_000,
);

it.each(["watermark", "regrant", "generation", "session", "unpin", "repin", "move", "sign-out"] as const)(
  "rechecks %s on a transport retry and again inside a waiting SQLite item write",
  async (change) => {
    const f = await setup("notebook");
    const pin = { kind: "space" as const, id: "w" };
    const pinned = change === "unpin" || change === "repin" || change === "move";
    if (pinned) {
      await f.queue.pin(pin, true);
      await f.queue.settled();
    }
    const guard = f.queue.inkReadGuard("notebook", "notebook", pinned, () => true);
    const engine = new SurfaceInkSync(f.replica, "notebook", f.surfaces);
    const pending = Promise.withResolvers<SurfaceItemsPage>();
    const response = await f.items("notebook", "scope", {});
    f.items.mockClear().mockReturnValueOnce(pending.promise);
    await guard.beforeSend();
    const refreshing = engine.refresh(guard);
    await until(() => f.items.mock.calls.length === 1);
    const send = f.items.mock.calls[0]![3]!;
    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const write = vi.spyOn(f.replica, "write").mockImplementationOnce(async (work) => {
      waiting.resolve();
      await resume.promise;
      return f.replica.write(work);
    });
    try {
      pending.resolve(response);
      await waiting.promise;
      if (change === "watermark") await emptyDelta(f);
      if (change === "generation") await emptyDelta(f, "session", "a".repeat(32));
      if (change === "session") await emptyDelta(f, "replacement");
      if (change === "sign-out") {
        f.session(false);
        f.session(true);
      }
      if (change === "regrant") {
        await catalog(f.replica, [space()], "2");
        await catalog(f.replica, [space(), { ...page("notebook"), pageType: "notebook" }], "3");
      }
      if (change === "move") await catalog(f.replica, [space(), space("other"), { ...page("notebook", "other"), pageType: "notebook" }], "2");
      if (change === "unpin" || change === "repin") await f.queue.pin(pin, false);
      if (change === "repin") await f.queue.pin(pin, true);
      await f.queue.settled();
      const retry = Promise.resolve()
        .then(send)
        .then((dispatch) => dispatch(async () => undefined));
      if (change === "watermark") await expect(retry).resolves.toBeUndefined();
      else await expect(retry).rejects.toBeInstanceOf(DownloadFenced);
      resume.resolve();
      if (change === "watermark") await expect(refreshing).resolves.toBeUndefined();
      else if (change === "regrant" || change === "generation" || change === "session") {
        await expect(refreshing).rejects.toThrow("Reopen this page");
        expect(engine.access.retired).toBe(true);
      } else await expect(refreshing).rejects.toBeInstanceOf(DownloadFenced);
      expect(await f.replica.read("SELECT * FROM surface_ink_cursors")).toHaveLength(change === "watermark" ? 1 : 0);
    } finally {
      resume.resolve();
      await refreshing.catch(() => undefined);
      guard.close();
      write.mockRestore();
    }
  },
);

const reply = (status: number, body: unknown) => ({ status, body: JSON.stringify(body), headers: {} });

async function connectedInk(owner: AccountIdentity, wire: WireTransport) {
  const { inkTransports } = await vi.importActual<typeof import("../../src/ink/sync/transport")>("../../src/ink/sync/transport");
  const profile = {
    ...owner,
    contractVersion: 1,
    descriptor: {
      ...owner,
      contractVersion: 1,
      minContractVersion: 1,
      version: "test",
      sourceCodeUrl: "https://example.test/source",
      oauthMetadataUrl: owner.issuer + "/.well-known/oauth-authorization-server",
      oauthClient: { clientId: "nibloft-ipad", redirectUris: ["nibloft://oauth/callback"] },
      branding: { name: "Notes", logoUrl: null },
      operations: { sessions: { signIn: true, refresh: true, revoke: true } },
      pageTypes: { supported: ["document"], creatable: ["document"] },
    },
  } as ServerProfile;
  const client = new ConnectionClient({
    vault: {
      loadCatalog: async () => ({ accounts: [{ identity: owner, status: "active" }], profiles: [{ profile, retired: false }] }),
      read: async () => ({ accessToken: "access", refreshToken: "refresh", tokenUrl: owner.issuer + "/api/oauth/token" }),
      saveCatalog: async () => {},
      write: async () => {},
      remove: async () => {},
      loadRevocations: async () => [],
      saveRevocations: async () => {},
    },
    transport: async (request) => {
      if (request.url.endsWith("/api/mobile/discovery")) return reply(200, profile.descriptor);
      if (request.url.endsWith("/api/plugins")) return reply(404, {});
      return wire(request);
    },
    crypto: { randomToken: () => "0".repeat(43), pkceChallenge: async () => "" },
    clock: () => ({ elapsedMs: 1000, wallMs: Date.now(), bootId: "boot" }),
    delay: async () => {},
  });
  return inkTransports(client, owner, async () => generation);
}

for (const kind of ["notebook", "whiteboard", "file"] as const) {
  const cancellations = ["unpin", "unpin then second pane", "close second pane", "close joined owner", "unpin while joined"];
  it.each(cancellations)(`loads ${kind} after %s before the cancelled response returns`, async (change) => {
    const f = await setup(kind);
    if (kind === "file") await cacheCopy(f, kind);
    const head = await f.manifest(kind, null);
    if (head.notModified) throw new Error("Missing test manifest");
    const data = kind === "file" ? await f.read(kind, generation, {}) : head.manifest;
    const items = await f.items(kind, "scope", {});
    const held = Promise.withResolvers<void>();
    let reads = 0;
    let scopes = 0;
    const api = await connectedInk(f.owner, async ({ url }) => {
      if (url.endsWith("/items")) {
        scopes++;
        return reply(200, items);
      }
      if (++reads === 1) {
        await held.promise;
        return reply(200, kind === "file" ? { ...data, cursor: "stale" } : { ...data, scopes: [] });
      }
      return reply(200, data);
    });
    native.transports.set(f.owner.userId, api);
    const pin = { kind: "page" as const, id: kind };
    const closing = change === "close second pane" || change === "close joined owner";
    if (!closing) {
      await f.queue.pin(pin, true);
      await f.queue.settled();
    }
    await f.render();
    await until(() => native.buttons.has(load));
    if (closing || change === "unpin while joined") {
      await f.render(2);
      await until(() => buttons(load).length === 2);
      await tap(load);
    }
    await until(() => reads === 1);
    const retained = buttons(load)[0]!;
    if (change === "close joined owner" || change === "unpin while joined") {
      await tap(load);
      expect(buttons(load)).toHaveLength(0);
    }
    if (closing) await f.render(1);
    else {
      await act(async () => f.queue.pin(pin, false));
      await flush();
      if (change === "unpin then second pane") {
        await f.render(2);
        await until(() => buttons(load).length === 2);
      }
    }
    const panes = change === "unpin then second pane" || change === "unpin while joined" ? 2 : 1;
    expect(buttons(load)).toHaveLength(panes);
    expect(reads).toBe(1);
    const press = change === "close joined owner" ? retained : buttons(load).at(-1)!;
    await act(async () => {
      if (change === "unpin while joined") buttons(load)[0]!();
      press();
      press();
    });
    try {
      await until(() => count() === panes);
    } finally {
      await act(async () => held.resolve());
    }
    await poll();
    expect(count()).toBe(panes);
    expect(reads).toBe(2);
    expect(scopes).toBe(kind === "file" ? 0 : 1);
    if (kind === "file") expect(await f.replica.read("SELECT cursor FROM file_ink_reads")).toEqual([{ cursor: "1" }]);
  });

  it(`continues the same ${kind} Load when the joining pane closes`, async () => {
    const f = await setup(kind);
    if (kind === "file") await cacheCopy(f, kind);
    const held = Promise.withResolvers<void>();
    const read = f.read.getMockImplementation()!;
    const manifest = f.manifest.getMockImplementation()!;
    f.read.mockImplementationOnce(async (...args) => {
      await held.promise;
      return read(...args);
    });
    f.manifest.mockImplementationOnce(async (...args) => {
      await held.promise;
      return manifest(...args);
    });
    const requests = kind === "file" ? f.read : f.manifest;
    await f.render();
    await until(() => native.buttons.has(load));
    const press = buttons(load)[0]!;
    await tap(load);
    await until(() => requests.mock.calls.length === 1);
    await f.render(2);
    await until(() => native.buttons.has(load));
    await tap(load);
    await f.render(1);
    expect(buttons(load)).toHaveLength(0);
    await act(async () => press());
    await act(async () => held.resolve());
    await until(() => count() === 1 && native.buttons.has(refresh));
    await poll();
    expect(requests).toHaveBeenCalledOnce();
    expect(f.items).toHaveBeenCalledTimes(kind === "file" ? 0 : 1);
  });
}

it("releases a joined Load even when the owner tapped Load over its own pin poll", async () => {
  const f = await setup("notebook");
  await f.queue.pin({ kind: "page", id: "notebook" }, true);
  await f.queue.settled();
  const response = await f.manifest("notebook", null);
  const old = Promise.withResolvers<typeof response>();
  const fresh = Promise.withResolvers<typeof response>();
  f.manifest.mockClear().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  await f.render();
  await until(() => f.manifest.mock.calls.length === 1);
  await tap(load);
  await f.render(2);
  await until(() => native.buttons.has(load));
  await tap(load);
  expect(buttons(load)).toHaveLength(0);
  await f.render("second only");
  expect(buttons(load)).toHaveLength(1);
  await poll();
  expect(f.manifest).toHaveBeenCalledOnce();
  await tap(load);
  await until(() => f.manifest.mock.calls.length === 2);
  await act(async () => old.resolve(response));
  await flush();
  expect(buttons(load)).toHaveLength(0);
  expect(f.items).not.toHaveBeenCalled();
  expect(await f.replica.read("SELECT * FROM surface_ink_heads")).toHaveLength(0);
  await act(async () => fresh.resolve(response));
  await until(() => count() === 1);
  expect(f.manifest).toHaveBeenCalledTimes(2);
  expect(f.items).toHaveBeenCalledOnce();
});

it.each(["close both", "freeze", "revoke", "switch", "fail"] as const)("shares a replacement Load and fences it on %s", async (change) => {
  const f = await setup("notebook");
  const pin = { kind: "page" as const, id: "notebook" };
  await f.queue.pin(pin, true);
  await f.queue.settled();
  const response = await f.manifest("notebook", null);
  const old = Promise.withResolvers<typeof response>();
  const fresh = Promise.withResolvers<typeof response>();
  f.manifest.mockClear().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  await f.render();
  await until(() => f.manifest.mock.calls.length === 1);
  // Even an explicit tap can share a valid pin. Unpin must re-enable Load.
  await tap(load);
  expect(f.manifest).toHaveBeenCalledOnce();
  await act(async () => f.queue.pin(pin, false));
  await until(() => native.buttons.has(load));
  await tap(load);
  await until(() => f.manifest.mock.calls.length === 2);
  await act(async () => old.resolve(response));
  await flush();
  expect(native.buttons.has(load)).toBe(false);
  await f.render(2);
  await until(() => native.buttons.has(load));
  await tap(load);
  expect(f.manifest).toHaveBeenCalledTimes(2);
  if (change === "close both") await f.render(0);
  if (change === "freeze") await act(async () => f.session(false));
  if (change === "revoke") await act(async () => catalog(f.replica, [space()], "2"));
  if (change === "switch") {
    const other = await setup("notebook");
    await other.render();
    await until(() => native.buttons.has(load));
    expect(other.manifest).not.toHaveBeenCalled();
  }
  await act(async () => {
    if (change === "fail") fresh.reject(new SurfaceUnavailable("offline"));
    else fresh.resolve(response);
  });
  if (change === "freeze") await act(async () => f.session(true));
  await f.network("offline");
  await f.network("wifi");
  await poll();
  expect(f.manifest).toHaveBeenCalledTimes(2);
  expect(f.items).not.toHaveBeenCalled();
  expect(count()).toBe(0);
  expect(await f.replica.read("SELECT * FROM surface_ink_heads")).toHaveLength(0);
  if (change === "fail") {
    await tap(load);
    await until(() => count() === 2);
    expect(f.manifest).toHaveBeenCalledTimes(3);
  }
});

it.each([
  ["notebook", "continuation"],
  ["notebook", "503 retry"],
  ["file", "continuation"],
  ["file", "503 retry"],
] as const)("fences a %s %s after SQLite unpins but before JS acknowledges it", async (kind, phase) => {
  const durable = Promise.withResolvers<void>();
  let delaying = false;
  const open = nodeSql.open;
  const spy = vi.spyOn(nodeSql, "open").mockImplementation(async (directory) => {
    const db = await open(directory);
    const exec = db.exec;
    db.exec = async (sql) => {
      await exec(sql);
      if (delaying && sql === "COMMIT") {
        delaying = false;
        durable.resolve();
        await new Promise<void>((done) => setImmediate(done));
      }
    };
    return db;
  });
  const f = await setup(kind).finally(() => spy.mockRestore());
  const pin = { kind: "page" as const, id: kind };
  await f.queue.pin(pin, true);
  await f.queue.settled();
  const head = await f.manifest(kind, null);
  if (head.notModified) throw new Error("Missing test manifest");
  const data = kind === "file" ? await f.read(kind, generation, {}) : await f.items(kind, "scope", {});
  const requests: string[] = [];
  const api = await connectedInk(f.owner, async ({ url }) => {
    if (url.endsWith("/manifest")) return reply(200, head.manifest);
    requests.push(new URL(url).searchParams.get("next") ?? "first");
    if (requests.length === 1) return phase === "503 retry" ? reply(503, {}) : reply(200, { ...data, cursor: null, next: "second" });
    // A recheck on the writer lane must release it while the network is in flight.
    await f.queue.recordOpen(kind);
    return reply(200, requests.length === 2 ? { ...data, cursor: null, next: "second" } : data);
  });
  const engine = kind === "file" ? new FileInkSync(f.replica, kind, api.annotations) : new SurfaceInkSync(f.replica, kind, api.surfaces);
  const guard = f.queue.inkReadGuard(kind, kind, true, () => true);
  const prepare = guard.beforeSend;
  let unpin: Promise<void> | undefined;
  guard.beforeSend = Object.assign(async () => {
    const dispatch = await prepare();
    if (requests.length === 1 && !unpin) {
      // The async guard has read the old pin. Pause only the native acknowledgement.
      delaying = true;
      unpin = f.queue.pin(pin, false);
      await durable.promise;
      expect(f.replica.isCommitting(new Set(["download_pins"]))).toBe(true);
    }
    return dispatch;
  }, prepare);
  const error = await engine.refresh(guard).catch((error: unknown) => error);
  guard.close();
  await unpin;
  await f.queue.settled();
  expect(unpin).toBeDefined();
  expect(requests).toEqual(["first"]);
  expect(error).toBeInstanceOf(DownloadFenced);
  expect(await f.replica.read("SELECT * FROM surface_ink_cursors")).toHaveLength(0);
  expect(await f.replica.read("SELECT * FROM file_ink_reads")).toHaveLength(0);

  // The next explicit Load must finish even with a catalog commit at every dispatch.
  const manual = f.queue.inkReadGuard(kind, kind, false, () => true);
  const before = manual.beforeSend;
  manual.beforeSend = Object.assign(async () => {
    const dispatch = await before();
    await emptyDelta(f);
    return dispatch;
  }, before);
  try {
    await engine.refresh(manual);
    expect(requests).toEqual(["first", "first", "second"]);
    if (kind === "file") expect(await f.replica.read("SELECT cursor FROM file_ink_reads")).toEqual([{ cursor: "1" }]);
    else expect(await f.replica.read("SELECT cursor FROM surface_ink_cursors")).toEqual([{ cursor: 1 }]);
  } finally {
    manual.close();
  }
});

it.each(["clean", "draw", "detached"] as const)("shows a pin in both live panes and retains the unpinned notebook through final close (%s)", async (mode) => {
  const id = randomUUID();
  const f = await setup("notebook", id);
  const target = { kind: "page", id } as const;
  const epoch = { incarnation: generation, generation: 1 };
  const payload = { data: "TkkBAAABPIiZpuW3MwIoFAAAZFAnDw==" };
  const scopes = ["a0", "a1", "a2"].map((order) => ({
    id: randomUUID(),
    kind: "sheet",
    order,
    rev: 1,
    seq: 1,
    itemCount: 1,
    itemSeq: 2,
    paper: { kind: "grid", spacing: 22 },
    height: 1300,
    deletedAt: null,
  }));
  const items = scopes.map(({ id: scopeId }) => ({ id: randomUUID(), scopeId, order: "a0", type: "stroke", payload, rev: 1 }));
  const manifest = {
    pageId: id,
    pageType: "notebook",
    schemaVersion: 1,
    epoch,
    seq: 2,
    lowWater: 0,
    scopes,
    itemTypes: ["stroke"],
    actions: { edit: true },
    limits: { opsPerRequest: 50 },
  };
  const request = vi.fn(async (path: string) => {
    const scopeId = scopes.find((s) => path.includes(s.id))?.id;
    const data = scopeId ? { scopeId, epoch, mode: "full", items: items.filter((i) => i.scopeId === scopeId), deleted: [], next: null, cursor: 2 } : manifest;
    return { status: 200, data };
  });
  const client = {
    pinAccount: async () => ({ request }),
    getSnapshot: () => ({ profiles: [{ profile: { ...f.owner, descriptor: { operations: { surfaces: { read: true } } } } }] }),
  } as unknown as ConnectionClient;
  f.wire.bodies = downloadWire(client, f.owner, surfaceDownloaders(f.replica, client, f.owner)).bodies;
  // A stale foreground response must neither be required to populate the
  // canvases nor write its old manifest over the new download.
  const delayed = Promise.withResolvers<Awaited<ReturnType<SurfaceTransport["manifest"]>>>();
  const old = await f.manifest(id, null);
  f.manifest.mockClear().mockReturnValueOnce(delayed.promise);
  await f.render(2);
  await until(() => buttons(load).length === 2);
  expect(request).not.toHaveBeenCalled();
  await tap(load);
  await until(() => f.manifest.mock.calls.length === 1);
  await act(async () => f.queue.pin(target, true));
  await until(() => count() === 2 && f.manifest.mock.calls.length === 1);
  const engine = await surfaceSync(f.owner, id);
  await act(async () => delayed.resolve(old));
  await flush();
  expect(f.items).not.toHaveBeenCalled();
  expect(engine.getSnapshot().items).toHaveLength(3);
  expect(f.queue.getStatuses().get(id)).toBe("ready");
  await f.network("offline");
  // Only virtualize the existing native detach window, after all I/O.
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await f.render("second only");
  await act(async () => f.queue.pin(target, false));
  await flush();
  expect(await f.replica.read("SELECT * FROM surface_ink_cursors")).toHaveLength(3);
  const canvas = [...native.canvases.values()][0]!;
  const stroke: InkCommit = { id: randomUUID(), kind: "stroke", endedAtMs: 1, scripted: false, edits: [{ items: [{ id: randomUUID(), payload }] }] };
  if (mode === "draw") await act(async () => canvas.onGestureCommit(stroke));
  await f.render(0);
  if (mode === "detached") {
    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const write = vi.spyOn(f.replica, "write").mockImplementationOnce(async (work) => {
      waiting.resolve();
      await resume.promise;
      return f.replica.write(work);
    });
    try {
      expect(deliverDetached(canvas.channel, JSON.stringify(stroke))).toBe(true);
      await waiting.promise;
      await act(async () => vi.advanceTimersByTimeAsync(DETACH_GRACE_MS + 1));
      expect(deliverDetached(canvas.channel, JSON.stringify(stroke))).toBe(false);
      expect(await f.replica.read("SELECT * FROM surface_ink_cursors")).toHaveLength(3);
    } finally {
      resume.resolve();
      write.mockRestore();
    }
    await until(() => engine.getSnapshot().pending === 1);
  } else {
    if (mode === "draw") {
      expect(deliverDetached(canvas.channel, JSON.stringify(stroke))).toBe(true);
      await until(() => engine.getSnapshot().pending === 1);
    }
    await act(async () => vi.advanceTimersByTimeAsync(DETACH_GRACE_MS + 1));
  }
  vi.useRealTimers();
  await flush();
  await engine.load();
  const expected = mode === "clean" ? [0, 0, 0] : [3, 4, 1];
  for (const state of [engine.getSnapshot(), await coldSnapshot()]) {
    expect([state.scopes.length, state.items.length, state.pending]).toEqual(expected);
    if (mode !== "clean") expect(state.items.map((row) => row.id).sort()).toEqual([...items.map((i) => i.id), stroke.edits[0]!.items[0]!.id].sort());
  }
  expect(request).toHaveBeenCalledTimes(5);
  expect(f.ops).not.toHaveBeenCalled();

  async function coldSnapshot() {
    await f.close();
    native.fixtures.delete(f.owner.userId);
    const reopened = await f.manager.open(f.account);
    try {
      const cold = new SurfaceInkSync(reopened, id, f.surfaces);
      await cold.load();
      return cold.getSnapshot();
    } finally {
      await reopened.close();
    }
  }
});
