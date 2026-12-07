import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "../src/lib/api";

vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  api: vi.fn(),
}));

const queueKey = "nibloft-offline-queue";
const userKey = "nibloft-offline-user";
const stored = new Map<string, string>();
const deleteCache = vi.fn().mockResolvedValue(true);
const put = vi.fn().mockResolvedValue(undefined);
const postMessage = vi.fn();
const deleteDatabase = vi.fn(() => {
  const request: { onsuccess?: () => void } = {};
  queueMicrotask(() => request.onsuccess?.());
  return request;
});

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  stored.clear();
  stored.set(userKey, "alice");
  stored.set(queueKey, JSON.stringify([{ path: "/pages/one", method: "PATCH", body: { title: "Offline edit" } }]));
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  vi.stubGlobal("navigator", { onLine: true, serviceWorker: { controller: { postMessage } } });
  vi.stubGlobal("indexedDB", {
    databases: async () => [{ name: "nibloft-page-one" }, { name: "other-app" }],
    deleteDatabase,
  });
  vi.stubGlobal("caches", { delete: deleteCache, open: async () => ({ put }) });
});

describe("clearing stored offline data", () => {
  it("clears API copies on expiry and restores the editor documents and outbox to their owner", async () => {
    const { claimOfflineData, clearOfflineData, flush, isOfflineDataPaused } = await import("../src/lib/offline");
    await claimOfflineData("alice");
    await clearOfflineData({ keepEdits: true });

    expect(postMessage).toHaveBeenCalledWith({ type: "nibloft:session-ended" });
    expect(deleteCache).toHaveBeenCalledWith("nibloft-api");
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(stored.get(userKey)).toBe("alice");
    expect(stored.has(queueKey)).toBe(true);
    expect(isOfflineDataPaused()).toBe(true);
    await flush();
    expect(api).not.toHaveBeenCalled();

    await claimOfflineData("alice");
    expect(isOfflineDataPaused()).toBe(false);
    expect(deleteDatabase).not.toHaveBeenCalled();
    vi.mocked(api)
      .mockResolvedValueOnce({ user: { id: "alice" } })
      .mockResolvedValueOnce(null);
    await flush();
    expect(api).toHaveBeenNthCalledWith(2, "/pages/one", { method: "PATCH", body: { title: "Offline edit" } });
    expect(stored.has(queueKey)).toBe(false);
  });

  it("deletes retained editor documents and the outbox before giving storage to another account", async () => {
    const { claimOfflineData, clearOfflineData, flush, isOfflineDataPaused } = await import("../src/lib/offline");
    await clearOfflineData({ keepEdits: true });
    expect(deleteDatabase).not.toHaveBeenCalled();
    await claimOfflineData("bob");
    expect(deleteDatabase).toHaveBeenCalledExactlyOnceWith("nibloft-page-one");
    expect(isOfflineDataPaused()).toBe(false);
    await flush();
    expect(api).not.toHaveBeenCalled();
    expect(stored.get(userKey)).toBe("bob");
    expect(stored.has(queueKey)).toBe(false);
  });

  it("locks stored edits when the outbox session check receives a 401", async () => {
    const { claimOfflineData, flush, isOfflineDataPaused, subscribeToOfflinePause } = await import("../src/lib/offline");
    await claimOfflineData("alice");
    const paused = vi.fn();
    const unsubscribe = subscribeToOfflinePause(paused);
    vi.mocked(api).mockRejectedValueOnce(new ApiError(401, "unauthorized", "Signed out"));
    await flush();
    unsubscribe();

    expect(api).toHaveBeenCalledExactlyOnceWith("/auth/me");
    expect(paused).toHaveBeenCalledOnce();
    expect(isOfflineDataPaused()).toBe(true);
    expect(deleteCache).toHaveBeenCalledWith("nibloft-api");
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(stored.has(queueKey)).toBe(true);
  });

  it("discards the outbox and records pending server logout on explicit sign-out", async () => {
    const { clearOfflineData } = await import("../src/lib/offline");
    await clearOfflineData({ pendingSignOut: true });
    expect(put).toHaveBeenCalledWith("/.nibloft/sign-out-pending", expect.any(Response));
    expect(deleteCache).toHaveBeenCalledWith("nibloft-api");
    expect(deleteDatabase).toHaveBeenCalledWith("nibloft-page-one");
    expect(stored.has(userKey)).toBe(false);
    expect(stored.has(queueKey)).toBe(false);
  });
});
