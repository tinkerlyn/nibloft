import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomId } from "../src/lib/browser";
import { changingSession, sessionChanging, sessionStamp } from "../src/lib/session-change";

// A page at a plain http address that is not localhost is not a secure context: the browser then has neither
// crypto.randomUUID nor navigator.locks, but still crypto.getRandomValues.
const insecureCrypto = { getRandomValues: crypto.getRandomValues.bind(crypto) };

beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("crypto", insecureCrypto);
});

afterEach(() => vi.unstubAllGlobals());

describe("changing the session on an insecure page", () => {
  it("runs the work and signals the change before and after without crypto.randomUUID or navigator.locks", async () => {
    const seen: string[] = [];
    window.addEventListener("nibloft-session-change", () => seen.push(sessionStamp()));
    const result = await changingSession(async () => {
      expect(sessionChanging()).toBe(true);
      return "signed in";
    });
    expect(result).toBe("signed in");
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatch(/^[0-9a-f-]{36}:\d+$/);
    expect(seen[1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(sessionChanging()).toBe(false);
  });

  it("signals the end of the change when the work fails", async () => {
    await expect(changingSession(() => Promise.reject(new Error("offline")))).rejects.toThrow("offline");
    expect(sessionChanging()).toBe(false);
  });
});

describe("random ids without crypto.randomUUID", () => {
  it("makes version 4 ids that differ from each other", () => {
    const ids = new Set(Array.from({ length: 50 }, randomId));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
