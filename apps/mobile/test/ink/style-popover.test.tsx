import { expect, it, vi } from "vitest";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(bytes) }));
vi.mock("react-native", () => ({ AccessibilityInfo: {}, StyleSheet: { create: (styles: object) => styles }, View: "View" }));
vi.mock("../../src/design/PageAction", () => ({ PageAction: "PageAction" }));
vi.mock("../../src/ink/views", () => ({ MarkPopoverAnchor: "MarkPopoverAnchor" }));
vi.mock("../../src/ink/channel", () => ({ claimInkCommit: () => undefined }));
import { PALETTE_BAND, textPopover } from "../../src/ink/objects/useTextTool";

const t = ((key: string) => key) as never;

it("opens the Style popover clear of the Pencil palette for every kind, selected or not", () => {
  expect(PALETTE_BAND).toBeGreaterThanOrEqual(140);
  for (const kind of ["text", "sticky", "shape"] as const)
    for (const selected of [true, false]) {
      const popover = textPopover(kind, { size: 20, color: "default", width: 3, shape: "rect" } as never, selected, "light", t);
      expect(popover.avoidBottom).toBe(PALETTE_BAND);
    }
});
