import { createRequire } from "node:module";
import { act, createContext, useContext, useImperativeHandle, useLayoutEffect, useRef, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { elementRef, locate, type Place } from "../../../src/document/places";
import { DocumentReader } from "../../../src/document/read/DocumentReader";
import { ShellContext } from "../../../src/shell/context";
import { ScrollerContext, type Scroller } from "../../../src/tabs/scroller";
import { bytes, contentDocument, loadDocument } from "../edit/helpers";
import web from "../fixtures/page-places.json";

/**
 * The read view's jump to a place: the real reader and blocks over stand-in native views, which say what text they
 * hold when they are measured. Each measured view lies 100 points below the one mounted before it.
 */

type Handle = { texts: string[]; top: number; parent?: Handle; measureLayout: (container: unknown, done: (x: number, y: number, width: number, height: number) => void) => void };
const h = vi.hoisted(() => ({
  views: 0,
  measured: [] as string[][],
  kept: new Set<object>(),
  pressables: new Map<string, () => void>(),
  flash: vi.fn(),
  timing: vi.fn(() => ({ start: () => undefined })),
  focus: vi.fn(),
  reduced: false,
  voiceOver: false,
  queue: undefined as object | undefined,
}));

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const Around = createContext<Handle | undefined>(undefined);
  type ViewProps = { children?: ReactNode; ref?: unknown; collapsable?: boolean; onLayout?: (event: unknown) => void };
  const View = ({ children, ref, collapsable, onLayout }: ViewProps) => {
    const parent = useContext(Around);
    const own = useRef<Handle>(undefined);
    own.current ??= {
      texts: [],
      top: 0,
      parent,
      measureLayout(_container, done) {
        h.measured.push(this.texts);
        done(0, this.top, 600, 20);
      },
    };
    useImperativeHandle(ref as never, () => own.current as never);
    useLayoutEffect(() => {
      if (ref) own.current!.top = 100 * h.views++;
      onLayout?.({ nativeEvent: { layout: { x: 0, y: 0, width: 700, height: 20 } } });
    }, []);
    useLayoutEffect(() => {
      if (collapsable === false) h.kept.add(own.current!);
    });
    return <Around.Provider value={own.current}>{children}</Around.Provider>;
  };
  const Text = ({ children }: { children?: ReactNode }) => {
    const parent = useContext(Around);
    const text = [children].flat(3).map((node) => (typeof node === "string" ? node : ((node as { props?: { children?: unknown } } | null)?.props?.children ?? ""))).join("");
    useLayoutEffect(() => {
      for (let view = parent; view; view = view.parent) view.texts.push(text);
    }, []);
    return null;
  };
  return {
    View,
    Text,
    ScrollView: View,
    Pressable: ({ children, onPress, ...props }: { children?: ReactNode; onPress?: () => void; accessibilityRole?: string; accessibilityLabel?: string }) => {
      useLayoutEffect(() => void (onPress && h.pressables.set(`${props.accessibilityRole} ${props.accessibilityLabel}`, onPress)));
      return children;
    },
    Image: () => null,
    ActivityIndicator: () => null,
    Alert: { alert: vi.fn() },
    Linking: { openURL: vi.fn() },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 0.5, absoluteFill: {} },
    AccessibilityInfo: {
      isReduceMotionEnabled: async () => h.reduced,
      isScreenReaderEnabled: async () => h.voiceOver,
      sendAccessibilityEvent: h.focus,
    },
    Animated: {
      Value: class {
        constructor(readonly value: number) {}
      },
      timing: h.timing,
      View: ({ style }: { style: object[] }) => {
        useLayoutEffect(() => {
          h.flash(Object.assign({}, ...style));
          return () => void h.flash("gone");
        }, []);
        return null;
      },
    },
  };
});
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: {} } } }));
vi.mock("../../../src/account/preferences/AccountProvider", () => {
  const presentation = { scheme: "light", t: (key: string) => key, locale: "en" };
  const preferences = { account: { identity: { issuer: "https://example.test" } } };
  return { useAccountPresentation: () => presentation, useAccountPreferences: () => preferences };
});
vi.mock("../../../src/downloads/ReaderActions", () => {
  const readiness = { status: "ready" };
  return { usePageReader: () => ({ queue: h.queue, readiness }), ReaderActions: () => null };
});
vi.mock("../../../src/downloads/messages", () => ({ reasons: {} }));
vi.mock("../../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => undefined }));
vi.mock("../../../src/plugins/fallback/PluginDocument", () => ({ PluginBlock: () => null }));
vi.mock("../../../src/plugins/fallback/BrowserHandoff", () => ({ BrowserHandoff: () => null }));
vi.mock("../../../src/document/read/ExternalImage", () => ({ ExternalImage: () => null }));
vi.mock("../../../src/document/read/usePageImages", () => {
  const images = new Map();
  return { usePageImages: () => images, useCardPreviews: () => undefined };
});
vi.mock("../../../src/document/edit/EditablePage", () => ({ EditablePage: () => null }));
vi.mock("../../../src/sync/native", () => ({ openDocumentEditing: vi.fn() }));
vi.mock("../../../src/document/LocalDocument", () => ({ LocalDocument: ({ children }: { children: ReactNode }) => children }));

const { createRoot } = createRequire(new URL("../../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};
let root: ReturnType<typeof createRoot>;
let drag: Set<() => void>;
const scrollTo = vi.fn();
const open = vi.fn();
const shell = { open } as never;
const content = {};
let scroller: Scroller;
const makeScroller = (restored = false): Scroller => ({
  view: { current: { scrollTo, getInnerViewRef: () => content } as never },
  height: 500,
  restored,
  dragged: () => [...drag].forEach((listener) => listener()),
  onDrag(listener) {
    drag.add(listener);
    return () => void drag.delete(listener);
  },
});
/** The downloaded copy the queue hands out. */
const store = (body: Uint8Array, shown = "1") => ({ version: shown, shown, body });
const reading = { document: store(new Uint8Array()) };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.clearAllMocks();
  Object.assign(h, { views: 0, measured: [], reduced: false, voiceOver: false, queue: { readDocument: async () => reading.document } });
  h.kept.clear();
  h.pressables.clear();
  drag = new Set();
  scroller = makeScroller();
  reading.document = store(bytes(web.update));
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 16));
  vi.stubGlobal("cancelAnimationFrame", (timer: number) => clearTimeout(timer));
  root = createRoot({ nodeType: 1, tagName: "DIV", nodeName: "DIV", ownerDocument: document, namespaceURI: "http://www.w3.org/1999/xhtml", addEventListener() {}, textContent: "" });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function show(place?: Place) {
  await act(async () =>
    root.render(
      <ShellContext.Provider value={shell}>
        <ScrollerContext.Provider value={scroller}>
          <DocumentReader pageId="p" pages={undefined} otherwise={null} place={place} />
        </ScrollerContext.Provider>
      </ShellContext.Provider>,
    ),
  );
  await pass(0);
}
/** Time passes a frame at a time, each drawn before the next. */
async function pass(ms: number) {
  for (let at = 0; at <= ms; at += 20) await act(async () => void (await vi.advanceTimersByTimeAsync(at ? 20 : 0)));
}
/** The text of the part measured last: the body itself is measured after it, to place it in the scroll view. */
const target = () => h.measured.at(-2);

it.each([
  ["a paragraph", { find: "aspen" }, ["opening aspen"]],
  ["an item of a list by its ID, with what is nested in it", { block: "named-item" }, ["•", "bullet elm", "1.", "nested fir"]],
  ["the found line inside an item", { block: "named-item", find: "fir" }, ["nested fir"]],
  ["a to-do by its rank", { task: 1 }, ["nested task hazel"]],
  ["a quote's line", { find: "kauri" }, ["quoted kauri"]],
  ["a cell of a table, which is drawn once it has a width", { find: "teak" }, ["cell teak"]],
  ["a column", { find: "willow" }, ["right willow"]],
  ["the line inside a closed toggle", { find: "oak" }, ["inside oak"]],
  ["the line inside toggles in one another", { find: "rowan" }, ["deep rowan"]],
  ["a toggle's own line", { find: "nutmeg" }, ["Toggle nutmeg"]],
  ["a line in a tab that is not selected", { find: "zelkova" }, ["second tab zelkova"]],
])("opens at %s and colours it", async (_name, place, texts) => {
  await show(place);
  await pass(400);
  expect(target()).toEqual(texts);
  expect(scrollTo).toHaveBeenCalled();
  expect(scrollTo.mock.lastCall![0]).toMatchObject({ animated: false });
  expect(h.flash).toHaveBeenCalledWith(expect.objectContaining({ position: "absolute", height: 24 }));
  // The colour goes by itself.
  await pass(3_000);
  expect(h.flash).toHaveBeenLastCalledWith("gone");
  expect(open).not.toHaveBeenCalled();
});

it("puts the block a fifth of the way down the page, and scrolls later only if it moved", async () => {
  await show({ find: "birch" });
  await pass(200);
  const offset = scrollTo.mock.lastCall![0].y as number;
  // The block's place in the body, plus the body's in the scroll view, less a fifth of 500 points.
  expect(offset % 100).toBe(0);
  const calls = scrollTo.mock.calls.length;
  await pass(3_000);
  expect(scrollTo).toHaveBeenCalledTimes(calls);
});

it("waits for the part of a long page the block is in", async () => {
  const doc = contentDocument(
    Array.from({ length: 400 }, (_, index) => ({ type: "paragraph", content: [{ type: "text", text: `line ${index}` }] })),
  );
  const block = elementRef(doc.getXmlFragment("default").get(390) as Y.XmlElement);
  reading.document = store(Y.encodeStateAsUpdate(doc));
  await show({ block });
  // The first batches are drawn, the block is not: nothing moves yet.
  expect(scrollTo).not.toHaveBeenCalled();
  await pass(400);
  expect(target()).toEqual(["line 390"]);
  expect(scrollTo).toHaveBeenCalled();
  doc.destroy();
});

it("opens at the top, quietly, when the block has gone", async () => {
  await show({ block: "gone", find: "aspen" });
  await pass(3_000);
  expect(h.measured).toEqual([]);
  expect(scrollTo).not.toHaveBeenCalled();
  expect(h.flash).not.toHaveBeenCalled();
});

it("finds the block in the next copy of the page if this one is older than what led here", async () => {
  const old = loadDocument(bytes(web.update), 9);
  const root = old.getXmlFragment("default");
  root.delete((root.toArray() as Y.XmlElement[]).indexOf(locate(old, { block: "chapter" })!), 1);
  reading.document = store(Y.encodeStateAsUpdate(old));
  await show({ block: "chapter" });
  await pass(500);
  expect(scrollTo).not.toHaveBeenCalled();
  // The newer copy arrives: the queue is another object to the reader, as after a change of its state.
  reading.document = store(bytes(web.update), "2");
  h.queue = { readDocument: async () => reading.document };
  await show({ block: "chapter" });
  await pass(500);
  expect(target()).toEqual(["Chapter birch"]);
  old.destroy();
});

it("stays where a page that came back was, and jumps for the next place", async () => {
  scroller = makeScroller(true);
  await show({ find: "birch", visit: 0 });
  await pass(500);
  expect(scrollTo).not.toHaveBeenCalled();
  await show({ find: "birch", visit: 1 });
  await pass(500);
  expect(target()).toEqual(["Chapter birch"]);
});

it("lets go when the person drags the page", async () => {
  await show({ find: "birch" });
  await pass(20);
  const calls = scrollTo.mock.calls.length;
  expect(calls).toBeGreaterThan(0);
  scroller.dragged();
  await pass(3_000);
  expect(scrollTo).toHaveBeenCalledTimes(calls);
});

it("jumps to a heading from the page's contents, into toggles too, and moves VoiceOver there", async () => {
  h.voiceOver = true;
  await show();
  expect([...h.pressables.keys()]).toEqual(expect.arrayContaining(web.headings.map(({ text }) => `link ${text}`)));
  await act(async () => h.pressables.get("link In a toggle")!());
  await pass(500);
  expect(target()).toEqual(["In a toggle"]);
  expect(h.focus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ texts: ["In a toggle"] }), "focus");
  // The view VoiceOver goes to is a native one.
  expect(h.kept).toContain(h.focus.mock.lastCall![0]);
  await act(async () => h.pressables.get("link Toggle heading pine")!());
  await pass(500);
  expect(target()).toEqual(["Toggle heading pine"]);
  expect(open).not.toHaveBeenCalled();
});

it("keeps the toggle a jump opened under the person's control", async () => {
  await show({ find: "oak" });
  await pass(3_000);
  const views = h.views;
  await act(async () => h.pressables.get("button Toggle nutmeg")!());
  // Closed, and it stays closed; opened again it mounts its lines again.
  expect(h.views).toBe(views);
  await act(async () => h.pressables.get("button Toggle nutmeg")!());
  expect(h.views).toBeGreaterThan(views);
});

it("follows a link to a block of this page, and opens another page at its block", async () => {
  const here = "0b7c1f7e-3f43-4a2b-9a51-0f1e2d3c4b5a";
  const there = "6a1d0c39-9f0e-4c0a-8a5e-2c7b3d1e0f9a";
  const cards = (href: string, title: string) => ({ href, title, description: "", image: "" });
  const doc = contentDocument([
    { type: "linkCards", attrs: { cards: [cards(`/page/${here}#block-below`, "Here"), cards(`/page/${there}#block-far`, "There"), cards(`/page/${there}`, "Page")] as never } },
    { type: "paragraph", attrs: { blockId: "below" }, content: [{ type: "text", text: "the block below" }] },
  ]);
  reading.document = store(Y.encodeStateAsUpdate(doc));
  await act(async () =>
    root.render(
      <ShellContext.Provider value={shell}>
        <DocumentReader pageId={here} pages={undefined} otherwise={null} scroller={scroller} />
      </ShellContext.Provider>,
    ),
  );
  await pass(0);
  const press = (title: string) => act(async () => [...h.pressables].find(([label]) => label.startsWith(`link ${title}`))![1]());
  await press("Here");
  await pass(500);
  expect(target()).toEqual(["the block below"]);
  expect(open).not.toHaveBeenCalled();
  await press("There");
  expect(open).toHaveBeenLastCalledWith({ type: "page", id: there, locator: { pageId: there, block: "far" } });
  await press("Page");
  expect(open).toHaveBeenLastCalledWith({ type: "page", id: there });
  doc.destroy();
});

it("fades the colour, and with Reduce Motion takes it away without fading", async () => {
  await show({ find: "birch" });
  await pass(100);
  expect(h.timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ toValue: 0, useNativeDriver: true }));
  h.timing.mockClear();
  h.reduced = true;
  await show({ find: "cedar" });
  await pass(100);
  expect(h.timing).not.toHaveBeenCalled();
  await pass(3_000);
  expect(h.flash).toHaveBeenLastCalledWith("gone");
});
