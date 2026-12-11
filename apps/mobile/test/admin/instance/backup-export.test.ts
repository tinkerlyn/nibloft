import { beforeEach, expect, it, vi } from "vitest";
import { exportOperatorBackup } from "../../../src/admin/instance/backup-export";
import { ConnectionError } from "../../../src/connection/errors";

const native = vi.hoisted(() => ({ exportBackup: vi.fn(), discardBackup: vi.fn(async (_id: string) => {}) }));
vi.mock("../../../modules/connection-keychain", () => ({ connectionKeychain: native }));

beforeEach(() => vi.clearAllMocks());

const id = "b".repeat(43);
const run = (download = vi.fn(async () => ({ status: 200, notModified: false as const, data: undefined }))) =>
  exportOperatorBackup(download, id, new AbortController().signal, vi.fn());

it.each([
  ["saved", true],
  ["cancelled", false],
] as const)("removes staging after Files returns %s", async (status, saved) => {
  native.exportBackup.mockResolvedValueOnce(status);
  await expect(run()).resolves.toBe(saved);
  expect(native.discardBackup).toHaveBeenCalledExactlyOnceWith(id);
  expect(native.discardBackup.mock.invocationCallOrder[0]).toBeGreaterThan(native.exportBackup.mock.invocationCallOrder[0]);
});

it("removes staging after the native picker fails", async () => {
  native.exportBackup.mockResolvedValueOnce("unavailable");
  await expect(run()).rejects.toMatchObject({ code: "storage" });
  expect(native.discardBackup).toHaveBeenCalledExactlyOnceWith(id);
});

it("removes staging after the transfer fails, without opening Files", async () => {
  await expect(run(vi.fn().mockRejectedValueOnce(new ConnectionError("malformed")))).rejects.toMatchObject({ code: "malformed" });
  expect(native.exportBackup).not.toHaveBeenCalled();
  expect(native.discardBackup).toHaveBeenCalledExactlyOnceWith(id);
});
