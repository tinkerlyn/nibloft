import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { customIconImages, parseLibrary, refreshLibrary, withCachedImages, type LibraryRemote } from "../../src/icons/library";
import type { MobileCustomIcon } from "../../src/reuse/icons";
import type { Replica } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import type { AccountIdentity } from "../../src/storage/migrations";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const identity: AccountIdentity = { canonicalOrigin: "https://example.test", instanceId: "0123456789abcdef0123456789abcdef", accountId: "account-a" };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const roots: string[] = [];
const replicas: Replica[] = [];

afterEach(async () => {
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

function icon(id: string, text: string, name = id): MobileCustomIcon & { bytes: Buffer } {
  const bytes = Buffer.from(text);
  return { id, name, mediaType: "image/png", size: bytes.length, sha256: sha(bytes), bytes };
}

function server(icons: ReturnType<typeof icon>[]) {
  const listed = () => icons.map(({ bytes: _, ...rest }) => rest);
  const remote = {
    request: vi.fn(async (path: string) => {
      expect(path).toBe("/api/mobile/v1/icons");
      return { data: { icons: listed() } as never };
    }),
    getSmallAsset: vi.fn(async (path: string) => {
      const id = new URL(path, "https://example.test").searchParams.get("id");
      const found = icons.find((entry) => entry.id === id);
      if (!found) throw new ConnectionError("api_error", { status: 404 });
      return { base64: found.bytes.toString("base64"), contentType: found.mediaType };
    }),
  } satisfies LibraryRemote;
  return { remote, icons, listed };
}

const owners = (replica: Replica) =>
  replica.read<{ hash: string; owner: string }>("SELECT hash, owner FROM replica_blob_owners WHERE owner GLOB 'custom-icon:*' ORDER BY owner");

describe("custom icon library", () => {
  it("saves the list, keeps each image as a verified original and shows it from the device", async () => {
    const replica = await openReplica();
    const rocket = icon("11111111-1111-4111-8111-111111111111", "rocket bytes", "Rocket");
    const star = icon("22222222-2222-4222-8222-222222222222", "star bytes", "Star");
    const { remote, listed } = server([rocket, star]);
    const write = vi.fn();
    const result = await refreshLibrary(replica, remote, { write });
    expect(parseLibrary(write.mock.calls[0]![0])).toEqual(listed());
    expect(result.map(({ id, name }) => [id, name])).toEqual([
      [rocket.id, "Rocket"],
      [star.id, "Star"],
    ]);
    for (const [entry, shown] of [
      [rocket, result[0]!],
      [star, result[1]!],
    ] as const) {
      expect(shown.uri).toMatch(/^file:\/\/.+\/originals\/[a-f0-9]{64}$/);
      expect(await readFile(decodeURI(shown.uri!.slice("file://".length)), "utf8")).toBe(entry.bytes.toString());
    }
    expect(await owners(replica)).toEqual([
      { hash: rocket.sha256, owner: "custom-icon:" + rocket.id },
      { hash: star.sha256, owner: "custom-icon:" + star.id },
    ]);
    expect(customIconImages(result)).toEqual(
      new Map([
        ["icon:" + rocket.id, result[0]!.uri],
        ["icon:" + star.id, result[1]!.uri],
      ]),
    );

    // Offline, the saved list finds the same images without the server.
    const offline = await withCachedImages(replica, parseLibrary(write.mock.calls[0]![0])!);
    expect(offline.map((entry) => entry.uri)).toEqual(result.map((entry) => entry.uri));

    // A second refresh downloads nothing new.
    await refreshLibrary(replica, remote, { write });
    expect(remote.getSmallAsset).toHaveBeenCalledTimes(2);
  });

  it("lets go of icons deleted or replaced on the server, and frees their files", async () => {
    const replica = await openReplica();
    const kept = icon("11111111-1111-4111-8111-111111111111", "kept");
    const deleted = icon("22222222-2222-4222-8222-222222222222", "deleted");
    const first = server([kept, deleted]);
    const before = await refreshLibrary(replica, first.remote, { write: vi.fn() });
    const deletedPath = decodeURI(before[1]!.uri!.slice("file://".length));

    const changed = icon(kept.id, "kept, new image");
    const second = server([changed]);
    const after = await refreshLibrary(replica, second.remote, { write: vi.fn() });
    expect(after).toHaveLength(1);
    expect(await readFile(decodeURI(after[0]!.uri!.slice("file://".length)), "utf8")).toBe("kept, new image");
    expect(await owners(replica)).toEqual([{ hash: changed.sha256, owner: "custom-icon:" + kept.id }]);
    expect(await replica.originalPath(deleted.sha256)).toBeNull();
    expect(await replica.originalPath(kept.sha256)).toBeNull();
    await expect(readFile(deletedPath)).rejects.toThrow();
  });

  it("refuses bytes that do not match the list, keeps the other icons and leaves the bad one as a placeholder", async () => {
    const replica = await openReplica();
    const good = icon("11111111-1111-4111-8111-111111111111", "good");
    const tampered = icon("22222222-2222-4222-8222-222222222222", "listed bytes");
    const wrongType = icon("33333333-3333-4333-8333-333333333333", "gif bytes");
    const { remote } = server([good, tampered, wrongType]);
    remote.getSmallAsset.mockImplementation(async (path: string) => {
      const id = new URL(path, "https://example.test").searchParams.get("id");
      if (id === tampered.id) return { base64: Buffer.from("other bytes!").toString("base64"), contentType: "image/png" };
      if (id === wrongType.id) return { base64: wrongType.bytes.toString("base64"), contentType: "image/gif" };
      return { base64: good.bytes.toString("base64"), contentType: "image/png" };
    });
    const result = await refreshLibrary(replica, remote, { write: vi.fn() });
    expect(result.map((entry) => !!entry.uri)).toEqual([true, false, false]);
    expect((await owners(replica)).map((row) => row.owner)).toEqual(["custom-icon:" + good.id]);
  });

  it("keeps the saved list when the server answers something else", async () => {
    const replica = await openReplica();
    const write = vi.fn();
    const remote: LibraryRemote = { request: async () => ({ data: { icons: [{ id: "../x" }] } as never }), getSmallAsset: vi.fn() };
    await expect(refreshLibrary(replica, remote, { write })).rejects.toMatchObject({ code: "malformed" });
    expect(write).not.toHaveBeenCalled();
    expect(parseLibrary("not json")).toBeUndefined();
    expect(parseLibrary(JSON.stringify({ icons: [{ id: "a", name: "A", mediaType: "image/svg+xml", size: 1, sha256: "0".repeat(64) }] }))).toBeUndefined();
    expect(parseLibrary(null)).toBeUndefined();
  });
});
