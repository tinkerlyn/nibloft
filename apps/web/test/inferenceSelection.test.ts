import { expect, it, vi } from "vitest";
import { captureSelection } from "../src/text-inference/usePageInference";

vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/i18n", () => ({}));
vi.mock("../src/lib/session", () => ({ getSessionUser: () => null, useSession: () => ({ user: null }) }));

it("keeps the lines of selected paragraphs apart, and takes words changed since as they are now", () => {
  let words = "First line.Second line.";
  const range = { toString: () => words };
  const selected = { getRangeAt: () => ({ cloneRange: () => range }), toString: () => "First line.\n\nSecond line." } as unknown as Selection;
  const { text } = captureSelection(selected);
  expect(text()).toBe("First line.\n\nSecond line.");
  words = "First line.Third line.";
  expect(text()).toBe("First line.Third line.");
});
