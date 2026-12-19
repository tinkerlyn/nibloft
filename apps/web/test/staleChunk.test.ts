import { describe, expect, it, vi } from "vitest";
import { isChunkLoadError, recoverFromStaleChunk, type StaleChunkDeps } from "../src/lib/staleChunk";

function setup(overrides: Partial<StaleChunkDeps> = {}) {
  const store = new Map<string, string>();
  const reload = vi.fn();
  let now = 1_000_000;
  const deps: StaleChunkDeps = {
    now: () => now,
    online: () => true,
    reachable: async () => true,
    storage: () => ({ getItem: (key) => store.get(key) ?? null, setItem: (key, value) => void store.set(key, value) }),
    reload,
    ...overrides,
  };
  return { deps, reload, store, later: (ms: number) => (now += ms) };
}

describe("reloading a tab that missed a redeploy", () => {
  it("reloads once when a screen's file is gone and the server answers", async () => {
    const { deps, reload } = setup();
    expect(await recoverFromStaleChunk(deps)).toBe("reloaded");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not reload again right after, when the new version fails as well", async () => {
    const { deps, reload, later } = setup();
    await recoverFromStaleChunk(deps);
    later(5_000);
    expect(await recoverFromStaleChunk(deps)).toBe("too-soon");
    expect(reload).toHaveBeenCalledTimes(1);
    // A failure long after is a new situation.
    later(120_000);
    expect(await recoverFromStaleChunk(deps)).toBe("reloaded");
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("does not reload when the browser is offline or the server can't be reached", async () => {
    const offline = setup({ online: () => false });
    expect(await recoverFromStaleChunk(offline.deps)).toBe("offline");
    const unreachable = setup({ reachable: async () => false });
    expect(await recoverFromStaleChunk(unreachable.deps)).toBe("offline");
    expect(offline.reload).not.toHaveBeenCalled();
    expect(unreachable.reload).not.toHaveBeenCalled();
    // Nothing is remembered: coming back online, the next failure may reload.
    expect(unreachable.store.size).toBe(0);
  });

  it("does not reload when it can't remember that it did (that could loop)", async () => {
    const noStorage = setup({ storage: () => null });
    expect(await recoverFromStaleChunk(noStorage.deps)).toBe("too-soon");
    const full = setup({
      storage: () => ({
        getItem: () => null,
        setItem: () => {
          throw new DOMException("Full", "QuotaExceededError");
        },
      }),
    });
    expect(await recoverFromStaleChunk(full.deps)).toBe("too-soon");
    expect(noStorage.reload).not.toHaveBeenCalled();
    expect(full.reload).not.toHaveBeenCalled();
  });
});

describe("recognising a file that failed to load", () => {
  it("knows the messages of the browsers", () => {
    for (const message of [
      "Failed to fetch dynamically imported module: https://example.com/assets/GraphPage-abc.js",
      "error loading dynamically imported module: https://example.com/assets/GraphPage-abc.js",
      "Importing a module script failed.",
    ]) {
      expect(isChunkLoadError(new TypeError(message)), message).toBe(true);
    }
  });

  it("leaves other errors alone", () => {
    expect(isChunkLoadError(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });
});

describe("recognising Vite's wording for a lazy chunk's style sheet", () => {
  it("counts a style sheet that could not be loaded as a file that failed to load", () => {
    expect(isChunkLoadError(new Error("Unable to preload CSS for https://example.com/assets/katex-abc.css"))).toBe(true);
  });
});
