import { afterEach, beforeEach, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({ extra: {} as Record<string, unknown> }));
const checkRequested = vi.hoisted(() => vi.fn(() => true));
vi.mock("expo-constants", () => ({ default: { expoConfig: config } }));
vi.mock("../../modules/document-input", () => ({ documentInputModule: { checkRequested } }));

const { documentInputCheckRequested, documentInputPrototypeEnabled } = await import("../../src/document/input/prototypeGate");

beforeEach(() => {
  config.extra = {};
  vi.stubGlobal("__DEV__", false);
});
afterEach(() => vi.unstubAllGlobals());

it("hides the Document input prototype and its check from Release builds by default", () => {
  expect(documentInputPrototypeEnabled()).toBe(false);
  expect(documentInputCheckRequested()).toBe(false);
  expect(checkRequested).not.toHaveBeenCalled();
});

it("opens them in Release builds made with the measuring switch", () => {
  config.extra = { documentInputPrototype: true };
  expect(documentInputPrototypeEnabled()).toBe(true);
  expect(documentInputCheckRequested()).toBe(true);
  checkRequested.mockReturnValueOnce(false);
  expect(documentInputCheckRequested()).toBe(false);
});

it("keeps them in Debug builds", () => {
  vi.stubGlobal("__DEV__", true);
  expect(documentInputPrototypeEnabled()).toBe(true);
});
