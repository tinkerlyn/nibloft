import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PRINT_OPTIONS, isPrintKey, printPage, readPrintOptions } from "../src/lib/print";
import { captureContentAccess } from "../src/lib/content-access";
import {
  acceptAuthorization,
  beginAuthorization,
  endAuthorization,
  invalidatePageAuthorization,
  invalidateWorkspaceAuthorization,
} from "../src/lib/offline-authorization";

const storage = (value: string | null) => ({ getItem: () => value, setItem: () => {} });

describe("print options", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("starts with no page breaks and link addresses written", () => {
    vi.stubGlobal("localStorage", storage(null));
    expect(readPrintOptions()).toEqual(DEFAULT_PRINT_OPTIONS);
    expect(DEFAULT_PRINT_OPTIONS).toEqual({ breaks: "none", linkUrls: true });
  });

  it("reads back the options last chosen", () => {
    vi.stubGlobal("localStorage", storage(JSON.stringify({ breaks: "h2", linkUrls: false })));
    expect(readPrintOptions()).toEqual({ breaks: "h2", linkUrls: false });
  });

  it("ignores what it doesn't know", () => {
    vi.stubGlobal("localStorage", storage(JSON.stringify({ breaks: "h4", linkUrls: "no" })));
    expect(readPrintOptions()).toEqual({ breaks: "none", linkUrls: true });
    vi.stubGlobal("localStorage", storage("{not json"));
    expect(readPrintOptions()).toEqual(DEFAULT_PRINT_OPTIONS);
  });

  it("works without storage (private window)", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(readPrintOptions()).toEqual(DEFAULT_PRINT_OPTIONS);
  });
});

it("prints by the key of each system, and leaves Ctrl+P to the text on a Mac", () => {
  const key = (more: Partial<KeyboardEvent>) =>
    isPrintKey({ key: "p", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...more } as KeyboardEvent);
  const presses = () => [key({ ctrlKey: true }), key({ metaKey: true }), key({ ctrlKey: true, shiftKey: true }), key({ metaKey: true, altKey: true }), key({})];
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  expect(presses()).toEqual([false, true, false, false, false]);
  vi.stubGlobal("navigator", { platform: "Win32" });
  expect(presses()).toEqual([true, false, false, false, false]);
  vi.unstubAllGlobals();
});

it("does not print an old page after access is lost while the print dialog is preparing", async () => {
  const print = vi.fn();
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("window", { print });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("document", {
    documentElement: { classList: { contains: () => false, remove() {} }, dataset: {} },
    querySelector: () => ({ querySelector: () => null, querySelectorAll: () => [] }),
  });
  try {
    beginAuthorization("editor", false, false);
    acceptAuthorization(undefined, "unsupported");
    acceptAuthorization("team-space", "unsupported");
    const allowed = captureContentAccess("page", "team-space");
    const finish = async () => {
      frames.shift()!(0);
      await Promise.resolve();
      frames.shift()!(0);
    };
    const before = printPage(DEFAULT_PRINT_OPTIONS, allowed);
    await finish();
    await before;
    expect(print).toHaveBeenCalledOnce();

    // Something embedded in the page was lost, and may still be on the sheets. The next try prints the page without it.
    const embedded = printPage(DEFAULT_PRINT_OPTIONS, allowed);
    invalidatePageAuthorization("embedded");
    await finish();
    await embedded;
    expect(print).toHaveBeenCalledOnce();
    const again = printPage(DEFAULT_PRINT_OPTIONS, allowed);
    await finish();
    await again;
    expect(print).toHaveBeenCalledTimes(2);

    const pending = printPage(DEFAULT_PRINT_OPTIONS, allowed);
    invalidateWorkspaceAuthorization("team-space");
    await finish();
    await pending;
    await printPage(DEFAULT_PRINT_OPTIONS, allowed);
    expect(print).toHaveBeenCalledTimes(2);
  } finally {
    endAuthorization();
    vi.unstubAllGlobals();
  }
});
