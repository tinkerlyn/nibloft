import { createRequire } from "node:module";
import { act, useContext, useImperativeHandle, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/** The pane's scroll view: it hands its measured height to what fills the pane, and still restores its offset. */

const ui = vi.hoisted(() => ({
  scroll: undefined as { onLayout?: (event: unknown) => void; onContentSizeChange?: (width: number, height: number) => void } | undefined,
  scrollTo: vi.fn(),
  heights: [] as (number | undefined)[],
}));

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  ScrollView: (props: { children?: ReactNode; ref?: unknown; onLayout?: (event: unknown) => void; onContentSizeChange?: (width: number, height: number) => void }) => {
    useImperativeHandle(props.ref as never, () => ({ scrollTo: ui.scrollTo }));
    ui.scroll = props;
    return props.children;
  },
  StyleSheet: { create: (rules: unknown) => rules },
}));
vi.mock("../../src/shell/GutterFrame", () => ({ usePageInsetStyle: () => ({}) }));

const { PaneHeightContext, PaneScroll } = await import("../../src/tabs/PaneScroll");
const { createRoot } = createRequire(new URL("../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};

function Filler() {
  ui.heights.push(useContext(PaneHeightContext));
  return null;
}

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  ui.heights = [];
  ui.scrollTo.mockClear();
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot({ nodeType: 1, tagName: "DIV", nodeName: "DIV", ownerDocument: document, namespaceURI: "http://www.w3.org/1999/xhtml", addEventListener() {}, textContent: "" });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("hands its measured height to the content and restores the saved offset once it can", async () => {
  await act(async () =>
    root.render(
      <PaneScroll label="Page" initialOffset={300} saveOffset={vi.fn()}>
        <Filler />
      </PaneScroll>,
    ),
  );
  expect(ui.heights.at(-1)).toBeUndefined();
  await act(async () => ui.scroll!.onContentSizeChange!(800, 2_000));
  expect(ui.scrollTo).not.toHaveBeenCalled();
  await act(async () => ui.scroll!.onLayout!({ nativeEvent: { layout: { x: 0, y: 0, width: 800, height: 640 } } }));
  // The editor below a page's title sizes itself from this height.
  expect(ui.heights.at(-1)).toBe(640);
  // The scroll position still learns the viewport from the same layout, so the saved offset comes back.
  expect(ui.scrollTo).toHaveBeenCalledWith({ y: 300, animated: false });
});
