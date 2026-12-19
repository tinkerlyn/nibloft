import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as staleChunk from "../src/lib/staleChunk";
import { ChunkErrorBoundary } from "../src/components/ChunkErrorBoundary";

vi.mock("../src/components/ui", () => ({ Button: () => null }));

// A browser as far as the tab's reload goes: the page can be reloaded, the server answers, the tab remembers.
let reload: ReturnType<typeof vi.fn>;
let window: EventTarget;

beforeEach(() => {
  reload = vi.fn();
  const store = new Map<string, string>();
  window = Object.assign(new EventTarget(), {
    location: { reload },
    sessionStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) },
  });
  vi.stubGlobal("window", window);
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("fetch", async () => ({ ok: true }));
});

afterEach(() => vi.unstubAllGlobals());

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** What main.tsx does at start-up: nothing may listen to Vite's event in a way that reloads. */
function startUp() {
  (staleChunk as Record<string, unknown> as { watchForStaleChunks?: () => void }).watchForStaleChunks?.();
}

function catching(error: unknown) {
  const boundary = new ChunkErrorBoundary({ children: null });
  boundary.setState = vi.fn();
  boundary.componentDidCatch(error);
  return boundary;
}

describe("which failures reload the tab", () => {
  it("a file that fails to load in the background does not reload the tab", async () => {
    startUp();
    // Math, diagrams, emoji, PDF, code grammars: Vite reports each failed import with this event.
    const event = new Event("vite:preloadError", { cancelable: true });
    Object.assign(event, { payload: new TypeError("Failed to fetch dynamically imported module: https://example.com/assets/katex-abc.js") });
    window.dispatchEvent(event);
    await settle();
    expect(reload).not.toHaveBeenCalled();
    // The importing code still gets its error: nothing is swallowed.
    expect(event.defaultPrevented).toBe(false);
  });

  it("an error thrown while a module runs does not reload the tab, from the event or from a screen", async () => {
    startUp();
    const error = new TypeError("Cannot read properties of undefined (reading 'render')");
    const event = new Event("vite:preloadError", { cancelable: true });
    Object.assign(event, { payload: error });
    window.dispatchEvent(event);
    catching(error);
    await settle();
    expect(reload).not.toHaveBeenCalled();
  });

  it("a screen that is opened and whose file is gone reloads the tab once", async () => {
    const first = catching(new TypeError("Failed to fetch dynamically imported module: https://example.com/assets/GraphPage-abc.js"));
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(first.setState).toHaveBeenCalledWith({ reloading: true });
    // The new version fails as well: no second reload, the message with the button is shown.
    const second = catching(new TypeError("Failed to fetch dynamically imported module: https://example.com/assets/GraphPage-abc.js"));
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(second.setState).toHaveBeenLastCalledWith({ reloading: false });
  });

  it("a screen's style sheet that is gone is shown as a failed screen, not rethrown", () => {
    const error = new Error("Unable to preload CSS for https://example.com/assets/GraphPage-abc.css");
    const boundary = new ChunkErrorBoundary({ children: null });
    boundary.state = { ...boundary.state, ...ChunkErrorBoundary.getDerivedStateFromError(error) };
    expect(() => boundary.render()).not.toThrow();
  });
});
