import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { customIconImages, parseLibrary, resolveLibrary, withCachedImages, type LibraryRemote } from "../../src/icons/library";
import { acquireIconLibrary, downloadsPerMinute, IconLibrarySync, listInterval } from "../../src/icons/sync";
import type { MobileCustomIcon, MobileCustomIconEntry } from "../../src/reuse/icons";
import type { Replica } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import type { AccountIdentity } from "../../src/storage/migrations";
import { nodeFiles, nodeSql } from "../storage/node-driver";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const identity: AccountIdentity = { canonicalOrigin: "https://example.test", instanceId: "0123456789abcdef0123456789abcdef", accountId: "account-a" };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const roots: string[] = [];
const replicas: Replica[] = [];
const syncs: IconLibrarySync[] = [];

afterEach(async () => {
  for (const sync of syncs.splice(0)) sync.stop();
  for (const replica of replicas.splice(0)) await replica.close();
  for (const root of roots.splice(0)) await removeTestTempDir(root);
});

async function openReplica() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-custom-icons-"));
  roots.push(root);
  const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open(identity);
  replicas.push(replica);
  return replica;
}

type TestIcon = MobileCustomIcon & { bytes: Buffer };

function icon(id: string, text: string, name = id): TestIcon {
  const bytes = Buffer.from(text);
  return { id, name, mediaType: "image/png", size: bytes.length, sha256: sha(bytes), bytes };
}

const uuid = (n: number) => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;

function server(icons: TestIcon[], options: { unavailable?: string[]; truncated?: boolean } = {}) {
  const listed = (): MobileCustomIconEntry[] =>
    icons.map(({ bytes: _, ...rest }) => (options.unavailable?.includes(rest.id) ? { id: rest.id, name: rest.name, unavailable: true } : rest));
  const remote = {
    request: vi.fn(async (path: string, _options?: { signal?: AbortSignal }) => {
      expect(path).toBe("/api/mobile/v1/icons");
      return { data: { icons: listed(), truncated: options.truncated ?? false } as never };
    }),
    getSmallAsset: vi.fn(async (path: string, _options?: { signal?: AbortSignal; singleAttempt?: boolean }) => {
      const id = new URL(path, "https://example.test").searchParams.get("id");
      const found = icons.find((entry) => entry.id === id);
      if (!found) throw new ConnectionError("api_error", { status: 404 });
      return { base64: found.bytes.toString("base64"), contentType: found.mediaType };
    }),
  } satisfies LibraryRemote;
  return { remote, icons, listed };
}

/** A library sync over a real replica, with the clock and timers in the test's hands. */
function library(replica: Replica, remote: LibraryRemote, saved: { json?: string | null } = {}, active?: () => boolean) {
  const clock = { now: 1_000_000 };
  const timers: { at: number; run: () => void; cancelled: boolean }[] = [];
  const writes: string[] = [];
  const sync = new IconLibrarySync({
    replica: async () => replica,
    remote,
    readSaved: () => saved.json ?? null,
    writeSaved: (json) => {
      writes.push(json);
      saved.json = json;
    },
    active,
    now: () => clock.now,
    later: (run, ms) => {
      const timer = { at: clock.now + ms, run, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  });
  syncs.push(sync);
  /** Moves the clock on and runs the timers that came due. */
  const advance = async (ms: number) => {
    clock.now += ms;
    for (const timer of timers.splice(0)) {
      if (timer.cancelled) continue;
      if (timer.at <= clock.now) timer.run();
      else timers.push(timer);
    }
    await sync.settled();
  };
  return { sync, clock, timers, writes, advance };
}

const owners = (replica: Replica) =>
  replica.read<{ hash: string; owner: string }>("SELECT hash, owner FROM replica_blob_owners WHERE owner GLOB 'custom-icon:*' ORDER BY owner");

const value = (entry: { id: string }) => "icon:" + entry.id;
const fetchedIds = (remote: ReturnType<typeof server>["remote"]) =>
  remote.getSmallAsset.mock.calls.map(([path]) => new URL(path, "https://example.test").searchParams.get("id"));

async function connected(replica: Replica, remote: LibraryRemote, saved?: { json?: string | null }) {
  const handle = library(replica, remote, saved);
  handle.sync.start();
  handle.sync.setOnline(true);
  handle.sync.refresh();
  await handle.sync.settled();
  return handle;
}

describe("custom icon library", () => {
  it("saves the list on connect but fetches only the images something asks to draw, and keeps them as verified originals", async () => {
    const replica = await openReplica();
    const rocket = icon(uuid(1), "rocket bytes", "Rocket");
    const star = icon(uuid(2), "star bytes", "Star");
    const unused = icon(uuid(3), "unused bytes", "Unused");
    const { remote, listed } = server([rocket, star, unused]);
    const { sync, writes } = await connected(replica, remote);
    expect(parseLibrary(writes[0])).toEqual({ icons: listed(), truncated: false });
    expect(remote.getSmallAsset).not.toHaveBeenCalled();
    expect(sync.getSnapshot().icons!.map((entry) => entry.uri)).toEqual([undefined, undefined, undefined]);

    sync.want([value(rocket), value(star), "🚀", null]);
    await sync.settled();
    expect(fetchedIds(remote)).toEqual([rocket.id, star.id]);
    // One attempt per image: a refusal is not retried behind the library's back.
    expect(remote.getSmallAsset.mock.calls.every(([, options]) => options?.singleAttempt === true)).toBe(true);
    const shown = sync.getSnapshot().icons!;
    for (const [entry, index] of [
      [rocket, 0],
      [star, 1],
    ] as const) {
      expect(shown[index]!.uri).toMatch(/^file:\/\/.+\/originals\/[a-f0-9]{64}$/);
      expect(await readFile(decodeURI(shown[index]!.uri!.slice("file://".length)), "utf8")).toBe(entry.bytes.toString());
    }
    expect(shown[2]!.uri).toBeUndefined();
    expect(await owners(replica)).toEqual([
      { hash: rocket.sha256, owner: "custom-icon:" + rocket.id },
      { hash: star.sha256, owner: "custom-icon:" + star.id },
    ]);
    expect(sync.getSnapshot().images).toEqual(customIconImages(shown));

    // Offline, the saved list finds the same images without the server.
    const offline = await withCachedImages(replica, parseLibrary(writes[0])!.icons);
    expect(offline.map((entry) => entry.uri)).toEqual(shown.map((entry) => entry.uri));

    // Asking again for images on the device fetches nothing.
    sync.want([value(rocket), value(star)]);
    await sync.settled();
    expect(remote.getSmallAsset).toHaveBeenCalledTimes(2);
  });

  it("does not fetch again an image already on this device when an icon on screen asks for it at launch", async () => {
    const replica = await openReplica();
    const rocket = icon(uuid(1), "rocket bytes");
    const { remote } = server([rocket]);
    const saved: { json?: string | null } = {};
    const first = await connected(replica, remote, saved);
    first.sync.want([value(rocket)]);
    await first.sync.settled();
    expect(remote.getSmallAsset).toHaveBeenCalledTimes(1);
    first.sync.stop();

    // The next launch: the sidebar asks for the icon as soon as the saved list is shown, while matching the saved list
    // with the images on disk still takes a moment, as it does on a device.
    const methods = ["write", "createStaging", "appendStaging", "discardStaging", "publishBlob", "originalPath", "collectBlob"] as const;
    const slow = Object.fromEntries(methods.map((name) => [name, replica[name].bind(replica)])) as unknown as Replica;
    slow.read = (async (sql: string, args?: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return replica.read(sql, args as never);
    }) as Replica["read"];
    const next = library(slow, remote, saved);
    next.sync.start();
    next.sync.setOnline(true);
    next.sync.want([value(rocket)]);
    await next.sync.settled();
    await vi.waitFor(() => expect(next.sync.getSnapshot().icons![0]!.uri).toBeDefined());
    expect(remote.getSmallAsset).toHaveBeenCalledTimes(1);
  });

  it("stops at the first refusal for too many requests and resumes once the server allows it", async () => {
    const replica = await openReplica();
    const icons = Array.from({ length: 5 }, (_, i) => icon(uuid(i + 1), `bytes ${i}`));
    const { remote } = server(icons);
    const { sync, timers, advance } = await connected(replica, remote);
    const original = remote.getSmallAsset.getMockImplementation()!;
    remote.getSmallAsset.mockImplementationOnce(original).mockImplementationOnce(async () => {
      throw new ConnectionError("throttled", { status: 429, retryAfterMs: 30_000 });
    });
    sync.want(icons.map(value));
    await sync.settled();
    expect(fetchedIds(remote)).toEqual([icons[0]!.id, icons[1]!.id]);
    expect(timers.filter((timer) => !timer.cancelled)).toHaveLength(1);

    // Asking for more while paused fetches nothing either.
    sync.want(icons.map(value));
    await sync.settled();
    expect(remote.getSmallAsset).toHaveBeenCalledTimes(2);

    await advance(29_000);
    expect(remote.getSmallAsset).toHaveBeenCalledTimes(2);
    await advance(1_000);
    expect(fetchedIds(remote)).toEqual([icons[0]!.id, icons[1]!.id, icons[1]!.id, icons[2]!.id, icons[3]!.id, icons[4]!.id]);
    expect(sync.getSnapshot().icons!.every((entry) => entry.uri)).toBe(true);
  });

  it(`fetches at most ${downloadsPerMinute} images a minute`, async () => {
    const replica = await openReplica();
    const icons = Array.from({ length: downloadsPerMinute + 10 }, (_, i) => icon(uuid(i + 1), `bytes ${i}`));
    const { remote } = server(icons);
    const { sync, advance } = await connected(replica, remote);
    // Every request counts, answered or not; failing ones keep the test quick.
    remote.getSmallAsset.mockRejectedValue(new ConnectionError("api_error", { status: 404 }));
    sync.want(icons.map(value));
    await sync.settled();
    expect(remote.getSmallAsset).toHaveBeenCalledTimes(downloadsPerMinute);
    await advance(59_000);
    expect(remote.getSmallAsset).toHaveBeenCalledTimes(downloadsPerMinute);
    await advance(1_000);
    expect(remote.getSmallAsset).toHaveBeenCalledTimes(downloadsPerMinute + 10);
    expect(new Set(fetchedIds(remote)).size).toBe(downloadsPerMinute + 10);
  });

  it("writes and fetches nothing once stopped by signing out, even for a list or image already on its way", async () => {
    const replica = await openReplica();
    const rocket = icon(uuid(1), "rocket bytes");
    const { remote } = server([rocket]);
    let answer!: () => void;
    const original = remote.request.getMockImplementation()!;
    remote.request.mockImplementationOnce(async (path, options) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return original(path, options);
    });
    const saved: { json?: string | null } = {};
    const { sync, writes } = library(replica, remote, saved);
    const shown = vi.fn();
    sync.subscribe(shown);
    sync.start();
    sync.setOnline(true);
    sync.refresh();
    await vi.waitFor(() => expect(remote.request).toHaveBeenCalledTimes(1));
    sync.stop();
    answer();
    await sync.settled();
    expect(writes).toEqual([]);
    expect(saved.json).toBeUndefined();
    expect(shown).not.toHaveBeenCalled();

    // An image download under way when the account signs out is not shown or kept for the next session to find.
    const second = await connected(replica, remote);
    let finish!: () => void;
    const download = remote.getSmallAsset.getMockImplementation()!;
    remote.getSmallAsset.mockImplementationOnce(async (path, options) => {
      await new Promise<void>((resolve) => (finish = resolve));
      return download(path, options);
    });
    const later = vi.fn();
    second.sync.subscribe(later);
    second.sync.want([value(rocket)]);
    await vi.waitFor(() => expect(remote.getSmallAsset).toHaveBeenCalledTimes(1));
    second.sync.stop();
    finish();
    await second.sync.settled();
    expect(later).not.toHaveBeenCalled();
    expect(await owners(replica)).toEqual([]);
    second.sync.refresh(true);
    second.sync.want([value(rocket)]);
    await second.sync.settled();
    expect(remote.request).toHaveBeenCalledTimes(2);
    expect(remote.getSmallAsset).toHaveBeenCalledTimes(1);
  });

  it("writes nothing once the account is signed out, even before its windows unmount", async () => {
    const replica = await openReplica();
    const { remote } = server([icon(uuid(1), "rocket bytes")]);
    let signedIn = true;
    let answer!: () => void;
    const original = remote.request.getMockImplementation()!;
    remote.request.mockImplementationOnce(async (path, options) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return original(path, options);
    });
    const saved: { json?: string | null } = {};
    const { sync, writes } = library(replica, remote, saved, () => signedIn);
    sync.start();
    sync.setOnline(true);
    sync.refresh();
    await vi.waitFor(() => expect(remote.request).toHaveBeenCalledTimes(1));
    // The connection lets go of the account (and its preferences are cleared) while the list is on its way.
    signedIn = false;
    answer();
    await sync.settled();
    expect(writes).toEqual([]);
    expect(saved.json).toBeUndefined();
    expect(sync.stopped).toBe(true);
  });

  it("shares one library, one list request and one minute's wait between the windows of an account", async () => {
    const replica = await openReplica();
    const { remote } = server([icon(uuid(1), "rocket bytes")]);
    const created: ReturnType<typeof library>[] = [];
    const create = () => {
      const handle = library(replica, remote);
      created.push(handle);
      return handle.sync;
    };
    const first = acquireIconLibrary("account-a", create);
    const second = acquireIconLibrary("account-a", create);
    expect(second.sync).toBe(first.sync);
    expect(created).toHaveLength(1);
    for (const window of [first, second]) {
      window.sync.setOnline(true);
      window.sync.refresh();
    }
    await first.sync.settled();
    second.sync.refresh();
    await first.sync.settled();
    expect(remote.request).toHaveBeenCalledTimes(1);
    created[0]!.clock.now += listInterval;
    second.sync.refresh();
    await first.sync.settled();
    expect(remote.request).toHaveBeenCalledTimes(2);

    first.release();
    expect(first.sync.stopped).toBe(false);
    second.release();
    second.release();
    expect(first.sync.stopped).toBe(true);
    const next = acquireIconLibrary("account-a", create);
    expect(next.sync).not.toBe(first.sync);
    next.release();
  });

  it("lets go of icons deleted or replaced on the server, and frees their files", async () => {
    const replica = await openReplica();
    const kept = icon(uuid(1), "kept");
    const deleted = icon(uuid(2), "deleted");
    const saved: { json?: string | null } = {};
    const first = await connected(replica, server([kept, deleted]).remote, saved);
    first.sync.want([value(kept), value(deleted)]);
    await first.sync.settled();
    const deletedPath = decodeURI(first.sync.getSnapshot().icons![1]!.uri!.slice("file://".length));
    first.sync.stop();

    const changed = icon(kept.id, "kept, new image");
    const second = await connected(replica, server([changed]).remote, saved);
    expect(second.sync.getSnapshot().icons).toEqual([{ ...changed, bytes: undefined, uri: undefined }].map(({ bytes: _, ...rest }) => rest));
    second.sync.want([value(changed)]);
    await second.sync.settled();
    const after = second.sync.getSnapshot().icons!;
    expect(await readFile(decodeURI(after[0]!.uri!.slice("file://".length)), "utf8")).toBe("kept, new image");
    expect(await owners(replica)).toEqual([{ hash: changed.sha256, owner: "custom-icon:" + kept.id }]);
    expect(await replica.originalPath(deleted.sha256)).toBeNull();
    expect(await replica.originalPath(kept.sha256)).toBeNull();
    await expect(readFile(deletedPath)).rejects.toThrow();
  });

  it("keeps the cached image of an icon the server could not read, and of icons beyond a truncated list", async () => {
    const replica = await openReplica();
    const rocket = icon(uuid(1), "rocket bytes", "Rocket");
    const star = icon(uuid(2), "star bytes", "Star");
    const saved: { json?: string | null } = {};
    const first = await connected(replica, server([rocket, star]).remote, saved);
    first.sync.want([value(rocket), value(star)]);
    await first.sync.settled();
    const uris = first.sync.getSnapshot().icons!.map((entry) => entry.uri);
    first.sync.stop();

    const unreadable = await connected(replica, server([rocket, star], { unavailable: [rocket.id] }).remote, saved);
    expect(unreadable.sync.getSnapshot().icons!.map((entry) => entry.uri)).toEqual(uris);
    expect(parseLibrary(saved.json)!.icons.map((entry) => entry.id)).toEqual([rocket.id, star.id]);
    unreadable.sync.stop();

    // Only the newest icon fits the list: the older one's image stays for pages that still use it.
    const truncated = await connected(replica, server([rocket], { truncated: true }).remote, saved);
    expect(truncated.sync.getSnapshot().icons!.map((entry) => entry.id)).toEqual([rocket.id]);
    expect((await owners(replica)).map((row) => row.owner)).toEqual(["custom-icon:" + rocket.id, "custom-icon:" + star.id]);

    // One this device never knew is left out until the server can read it.
    const unknown = icon(uuid(3), "unknown");
    const list = { icons: [{ id: unknown.id, name: "Unknown", unavailable: true as const }], truncated: false };
    expect(resolveLibrary(list, [])).toEqual({ icons: [], truncated: false });
  });

  it("refuses bytes that do not match the list, keeps the other icons and leaves the bad one as a placeholder", async () => {
    const replica = await openReplica();
    const good = icon(uuid(1), "good");
    const tampered = icon(uuid(2), "listed bytes");
    const wrongType = icon(uuid(3), "gif bytes");
    const { remote } = server([good, tampered, wrongType]);
    remote.getSmallAsset.mockImplementation(async (path: string) => {
      const id = new URL(path, "https://example.test").searchParams.get("id");
      if (id === tampered.id) return { base64: Buffer.from("other bytes!").toString("base64"), contentType: "image/png" };
      if (id === wrongType.id) return { base64: wrongType.bytes.toString("base64"), contentType: "image/gif" };
      return { base64: good.bytes.toString("base64"), contentType: "image/png" };
    });
    const { sync } = await connected(replica, remote);
    sync.want([good, tampered, wrongType].map(value));
    await sync.settled();
    expect(sync.getSnapshot().icons!.map((entry) => !!entry.uri)).toEqual([true, false, false]);
    expect((await owners(replica)).map((row) => row.owner)).toEqual(["custom-icon:" + good.id]);
    // A failed image waits for the next list instead of being fetched again at once.
    sync.want([tampered, wrongType].map(value));
    await sync.settled();
    expect(remote.getSmallAsset).toHaveBeenCalledTimes(3);
  });

  it("keeps the saved list when the server answers something else", async () => {
    const replica = await openReplica();
    const remote: LibraryRemote = { request: async () => ({ data: { icons: [{ id: "../x" }], truncated: false } as never }), getSmallAsset: vi.fn() };
    const saved = { json: JSON.stringify({ icons: [], truncated: false }) as string | null };
    const { writes } = await connected(replica, remote, saved);
    expect(writes).toEqual([]);
    expect(parseLibrary("not json")).toBeUndefined();
    expect(
      parseLibrary(JSON.stringify({ icons: [{ id: "a", name: "A", mediaType: "image/svg+xml", size: 1, sha256: "0".repeat(64) }], truncated: false })),
    ).toBeUndefined();
    expect(parseLibrary(null)).toBeUndefined();
  });
});
