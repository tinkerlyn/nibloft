import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/lib/api";
import { claimOfflineData, clearOfflineData, isOfflineDataPaused } from "../src/lib/offline";
import { discardSessionRead, hasPendingSignOut, readSession, signOut } from "../src/lib/session-actions";

vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  api: vi.fn(),
}));
vi.mock("../src/lib/offline", () => ({
  claimOfflineData: vi.fn().mockResolvedValue("activated"),
  flush: vi.fn().mockResolvedValue(undefined),
  PENDING_SIGN_OUT_KEY: "nibloft-sign-out-pending",
  clearOfflineData: vi.fn().mockResolvedValue(undefined),
  finishOfflineSignOut: vi.fn().mockResolvedValue(undefined),
  isOfflineDataPaused: vi.fn().mockReturnValue(false),
}));
vi.mock("../src/lib/reminders", () => ({ disablePush: vi.fn().mockResolvedValue(undefined) }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isOfflineDataPaused).mockReturnValue(false);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("fetch", vi.fn<typeof fetch>());
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  vi.stubGlobal("navigator", { onLine: true });
});

describe("session and offline data", () => {
  it("locks cached data, editor documents and the outbox on a 401", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "unauthorized" }, { status: 401 }));
    await expect(readSession()).resolves.toBeNull();
    expect(clearOfflineData).toHaveBeenCalledWith({ keepEdits: true });
    expect(claimOfflineData).not.toHaveBeenCalled();
  });

  it("keeps the offline copy when the request cannot reach the server", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("Network unavailable"));
    await expect(readSession()).rejects.toMatchObject({ status: 0, code: "offline" });
    expect(clearOfflineData).not.toHaveBeenCalled();
  });

  it("requires a live session response before unlocking retained edits", async () => {
    vi.mocked(isOfflineDataPaused).mockReturnValue(true);
    const user = { id: "alice" };
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.json({ user }, { headers: { "x-nibloft-offline": "1" } }))
      .mockResolvedValueOnce(Response.json({ user }));

    await expect(readSession()).resolves.toBeNull();
    expect(claimOfflineData).not.toHaveBeenCalled();
    vi.mocked(claimOfflineData).mockImplementationOnce(async () => {
      vi.mocked(isOfflineDataPaused).mockReturnValue(false);
      return "activated";
    });
    await expect(readSession()).resolves.toEqual(user);
    expect(claimOfflineData).toHaveBeenCalledExactlyOnceWith("alice", expect.any(Function), false);
  });

  it("waits for what the app needs for this user, but not into another session", async () => {
    const user = { id: "alice" };
    vi.mocked(fetch).mockImplementation(async () => Response.json({ user }));
    let ready = () => {};
    const prepare = vi.fn(() => new Promise<void>((resolve) => (ready = resolve)));
    const first = readSession(prepare);
    await vi.waitFor(() => expect(claimOfflineData).toHaveBeenCalledOnce());
    expect(prepare).toHaveBeenCalledExactlyOnceWith(user);
    ready();
    await expect(first).resolves.toEqual(user);

    const second = readSession(prepare);
    await vi.waitFor(() => expect(claimOfflineData).toHaveBeenCalledTimes(2));
    discardSessionRead();
    ready();
    await expect(second).resolves.toBeNull();
  });

  it("keeps all local data when the user declines sign-out", async () => {
    await expect(signOut(() => false)).resolves.toBe(false);
    expect(clearOfflineData).not.toHaveBeenCalled();
    expect(api).not.toHaveBeenCalled();
  });

  it("holds pending work on offline sign-out and retries logout before reading the session", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    await expect(signOut(() => true)).resolves.toBe(true);
    expect(clearOfflineData).toHaveBeenCalledWith({ pendingSignOut: true });
    expect(hasPendingSignOut()).toBe(true);
    await expect(readSession()).resolves.toBeNull();
    expect(claimOfflineData).not.toHaveBeenCalled();
    expect(api).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    vi.stubGlobal("navigator", { onLine: true });
    vi.mocked(api).mockResolvedValueOnce({ ok: true });
    await expect(readSession()).resolves.toBeNull();
    expect(api).toHaveBeenCalledExactlyOnceWith("/auth/logout", { method: "POST" });
    expect(hasPendingSignOut()).toBe(false);
  });
});
