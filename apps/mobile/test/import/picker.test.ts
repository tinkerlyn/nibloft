import { afterEach, expect, it, vi } from "vitest";
import { child } from "../../src/storage/layout";
import type { SyncEngine } from "../../src/sync";
import { endImports, openImports } from "../../src/import/native";

const mocks = vi.hoisted(() => ({
  pick: vi.fn(),
  storageChanged: vi.fn(),
  files: {
    root: async () => "/fixture",
    exists: async () => false,
    mkdir: vi.fn(async () => {}),
    sync: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  },
}));

vi.mock("expo-crypto", () => ({ randomUUID: () => "00000000-0000-4000-8000-000000000001" }));
vi.mock("../../modules/connection-keychain", () => ({ connectionKeychain: { pickImportFiles: mocks.pick } }));
vi.mock("../../src/connection/runtime", () => ({ connection: {}, partitionId: async () => "account" }));
vi.mock("../../src/policy/member-storage", () => ({ storageChanged: mocks.storageChanged }));
vi.mock("../../src/storage/expo", () => ({ expoReplicaFiles: mocks.files }));

const identity = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "user" };
const engine = { getSnapshot: () => ({ phase: "idle" }) } as SyncEngine;
const root = "/fixture/accounts/account/imports";
const stage = child(root, "00000000-0000-4000-8000-000000000001.files");
const source = (name: string) => ({ name, size: 12, hash: "a".repeat(64) });

afterEach(async () => {
  await endImports(identity);
  vi.clearAllMocks();
});

it.each([
  { names: ["notes.json"], error: "fileImport.error.json" },
  { names: ["Lecture.nibloft-surface.json", "other.md"], error: "fileImport.error.surfaceBatch" },
])("discards the picker stage when the selection is invalid %#", async ({ names, error }) => {
  mocks.pick.mockResolvedValueOnce({ files: names.map(source) });
  const runtime = await openImports(identity, engine);
  expect(await runtime.pick(false)).toEqual({ error });
  expect(mocks.files.remove).toHaveBeenCalledExactlyOnceWith(stage);
  expect(mocks.files.sync).not.toHaveBeenCalled();
  expect(runtime.jobs.getSnapshot()).toEqual([]);
});

it.each(["Course.zip", "Lecture.nibloft-surface.json"])("keeps a staged %s for the import job", async (name) => {
  const file = source(name);
  mocks.pick.mockResolvedValueOnce({ files: [file] });
  const runtime = await openImports(identity, engine);
  expect(await runtime.pick(false)).toMatchObject({ files: [file] });
  expect(mocks.pick).toHaveBeenCalledExactlyOnceWith(stage, expect.arrayContaining(["zip", "json"]), 1000, 500 * 1024 * 1024);
  expect(mocks.files.sync).toHaveBeenCalledExactlyOnceWith(stage);
  expect(mocks.files.remove).not.toHaveBeenCalled();
});

it("has the storage figures read again before the file picker opens, but not for table rows", async () => {
  mocks.pick.mockImplementationOnce(async () => {
    expect(mocks.storageChanged).toHaveBeenCalledExactlyOnceWith(identity);
    return null;
  });
  const runtime = await openImports(identity, engine);
  expect(await runtime.pick(false)).toBeNull();
  mocks.pick.mockResolvedValueOnce(null);
  expect(await runtime.pick(true)).toBeNull();
  expect(mocks.pick).toHaveBeenCalledTimes(2);
  expect(mocks.storageChanged).toHaveBeenCalledOnce();
});
