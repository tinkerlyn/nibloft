import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startSurfaceOutbox } from "../src/surface/sync/outbox";
import { keepSurfaceOpen, withClosedSurface } from "../src/surface/sync/page-presence";

const io = vi.hoisted(() => ({
  pages: vi.fn<(origin: string, accountId: string) => Promise<string[]>>(),
  send: vi.fn<(accountId: string, pageId: string, signal: AbortSignal, lost: () => void) => Promise<{ retryAt: number; rateLimited: boolean } | undefined>>(),
  loadSender: vi.fn(),
}));

vi.mock("../src/surface/sync/journal-db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/surface/sync/journal-db")>()),
  pendingSurfacePages: io.pages,
  subscribeToOutbox: () => () => {},
  signalOutbox: () => {},
}));
vi.mock("../src/surface/sync/background-sender", () => {
  io.loadSender();
  return { sendPendingSurface: io.send };
});
vi.mock("../src/lib/live", () => ({ surfaceLiveEvent: "nibloft:surface-live" }));

const ORIGIN = "https://nibloft.example";
const online = { onLine: true };
let stop: (() => void) | undefined;

beforeEach(() => {
  online.onLine = true;
  io.pages.mockReset().mockResolvedValue([]);
  io.send.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", online);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("location", { origin: ORIGIN });
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.unstubAllGlobals();
});

describe("background surface outbox", () => {
  it("checks only the signed-in account before loading the sender and drains one page at a time on reconnect", async () => {
    const complete: string[] = [];
    io.pages.mockImplementation(async (_origin, account) => (account === "author" && !online.onLine ? ["notebook", "board"] : []));
    stop = startSurfaceOutbox("author", () => true, vi.fn());
    await vi.waitFor(() => expect(io.pages).toHaveBeenCalledWith(ORIGIN, "author"));
    expect(io.loadSender).not.toHaveBeenCalled();
    online.onLine = false;
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(io.pages).toHaveBeenCalledTimes(2));
    expect(io.loadSender).not.toHaveBeenCalled();

    io.pages.mockImplementation(async (_origin, account) => (account === "author" ? ["notebook", "board"].filter((page) => !complete.includes(page)) : []));
    let release!: () => void;
    const first = new Promise<void>((resolve) => (release = resolve));
    io.send.mockImplementation(async (_account, page) => {
      if (page === "notebook") await first;
      complete.push(page);
      return undefined;
    });
    online.onLine = true;
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(io.send).toHaveBeenCalledTimes(1));
    expect(io.send.mock.calls[0].slice(0, 2)).toEqual(["author", "notebook"]);
    release();
    await vi.waitFor(() => expect(complete).toEqual(["notebook", "board"]));
    expect(io.send.mock.calls.map(([account, page]) => [account, page])).toEqual([
      ["author", "notebook"],
      ["author", "board"],
    ]);
  });

  it.each(["sign-out", "account change"] as const)("aborts the current page and never starts another after %s", async (reason) => {
    let owner = "author";
    io.pages.mockResolvedValue(["first", "second"]);
    io.send.mockImplementation(async (_account, _page, signal) => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return undefined;
    });
    stop = startSurfaceOutbox("author", () => owner === "author", vi.fn());
    await vi.waitFor(() => expect(io.send).toHaveBeenCalledTimes(1));
    const signal = io.send.mock.calls[0][2];
    owner = reason === "sign-out" ? "" : "someone else";
    if (reason === "sign-out") window.dispatchEvent(new Event("nibloft-sign-out"));
    else window.dispatchEvent(Object.assign(new Event("storage"), { key: "nibloft-offline-user" }));
    expect(signal.aborted).toBe(true);
    window.dispatchEvent(new Event("online"));
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  it("leaves a page with write backoff and continues with another page", async () => {
    io.pages.mockResolvedValue(["locked", "available"]);
    io.send.mockImplementation(async (_account, page) => (page === "locked" ? { retryAt: Date.now() + 10_000, rateLimited: false } : undefined));
    stop = startSurfaceOutbox("author", () => true, vi.fn());
    await vi.waitFor(() => expect(io.send.mock.calls.map(([, page]) => page)).toEqual(["locked", "available"]));
  });

  it("does not start the background engine while another tab holds the page open", async () => {
    let otherTab = true;
    const request = vi.fn(async (_name, options, accept) => accept(options.ifAvailable && otherTab ? null : {}));
    vi.stubGlobal("navigator", { ...online, locks: { request } });
    const work = vi.fn(async () => 1);
    expect(await withClosedSurface("page", work)).toBeUndefined();
    expect(work).not.toHaveBeenCalled();
    otherTab = false;
    const close = keepSurfaceOpen("page");
    try {
      expect(await withClosedSurface("page", work)).toBeUndefined();
    } finally {
      close();
    }
    expect(await withClosedSurface("page", work)).toBe(1);
    expect(work).toHaveBeenCalledTimes(1);
  });
});
