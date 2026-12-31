import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { act, createContext, Fragment, useContext, useId, useImperativeHandle, useLayoutEffect, useState, type ReactNode, type Ref } from "react";
import { expect, it, onTestFinished, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ConnectionClient } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import type { WireTransport } from "../../src/connection/http";
import { SyncEngine } from "../../src/sync/engine";
import { connectionTransport } from "../../src/sync/wire";
import type { PersonalTransport } from "../../src/sync/personal/wire";
import { catalog, fixture, generation, page, space } from "../downloads/fixtures";
import { UnavailableInspector } from "../../src/design/InspectorSection";
import { colors, space as gaps, type Scheme } from "../../src/design/tokens";
import { blockText } from "../../src/document/input/protocol";
import type { Field } from "../discussion/field";
import { DiscussionPanel } from "../../src/discussion/DiscussionPanel";
import { BacklinksPanel } from "../../src/library/BacklinksPanel";
import type { DiscoveryReplica } from "../../src/library/replica";
import { tIn, type MessageKey } from "../../src/reuse/i18n";
import { InspectorPane } from "../../src/shell/InspectorPane";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

type Props = {
  ref?: Ref<unknown>;
  ListHeaderComponent?: ReactNode;
  ListEmptyComponent?: ReactNode;
  field?: Field;
  name?: string;
  children?: ReactNode;
  style?: unknown;
  onKeyboardInset?: (event: { nativeEvent: { bottom: number } }) => void;
  contentContainerStyle?: { gap: number; paddingHorizontal: number; flexWrap?: string };
  accessibilityLabel?: string;
  accessibilityRole?: string;
  accessibilityState?: { selected: boolean };
  onPress?: () => void;
  onLayout?: (e: { nativeEvent: { layout: { x: number; width: number; height: number } } }) => void;
  data?: unknown[];
  renderItem?: (props: { item: unknown }) => ReactNode;
};
const ui = vi.hoisted(() => ({
  locale: "fr" as "fr" | "de",
  scheme: "light" as Scheme,
  scale: 1,
  nodes: new Map<string, { kind: string; props: Props; inHeader: boolean; parent: Props | null }>(),
  openAccount: vi.fn(),
  state: "offline",
  userId: "ada",
  path: { available: true },
  listeners: new Set<() => void>(),
  options: vi.fn(),
  focus: vi.fn(),
  scrollTo: vi.fn(),
  scrollToOffset: vi.fn(),
  scrollToIndex: vi.fn(),
}));
const inListHeader = createContext(false);
const parentView = createContext<Props | null>(null);
function record(kind: string) {
  return function Native(props: Props) {
    const id = useId();
    const inHeader = useContext(inListHeader);
    const parent = useContext(parentView);
    useImperativeHandle(props.ref, () => ({ scrollTo: ui.scrollTo, scrollToOffset: ui.scrollToOffset, scrollToIndex: ui.scrollToIndex, focus: ui.focus }), []);
    useLayoutEffect(() => {
      ui.nodes.set(id, { kind, props, inHeader, parent });
      return () => {
        ui.nodes.delete(id);
      };
    }, [id, props, inHeader, parent]);
    if (kind === "view") return <parentView.Provider value={props}>{props.children}</parentView.Provider>;
    if (kind === "list")
      return (
        <>
          <inListHeader.Provider value>{props.ListHeaderComponent}</inListHeader.Provider>
          {props.data?.length ? props.data.map((item, i) => <Fragment key={i}>{props.renderItem!({ item })}</Fragment>) : props.ListEmptyComponent}
        </>
      );
    return kind === "text" ? null : props.children;
  };
}
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  View: record("view"),
  ScrollView: record("scroll"),
  Pressable: record("button"),
  Text: record("text"),
  Image: record("image"),
  FlatList: record("list"),
  Keyboard: { metrics: () => undefined },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  Animated: { Value: class {}, loop: () => ({ stop() {}, start() {} }), sequence: vi.fn(), timing: vi.fn(), View: record("animated") },
  AccessibilityInfo: { announceForAccessibility: vi.fn(), isReduceMotionEnabled: async () => true },
  ActionSheetIOS: { showActionSheetWithOptions: ui.options },
  useColorScheme: () => ui.scheme,
  useWindowDimensions: () => ({ fontScale: ui.scale, height: 820 }),
  StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
}));
vi.mock("react-native-safe-area-context", () => ({}));
vi.mock("../../modules/shell", () => ({
  NativeShellSymbol: record("symbol"),
  NativeSearchGlyph: () => null,
  NativeDiscussionViewport: record("viewport"),
  shellTextScales: () => ({}),
}));
vi.mock("../../modules/popover", () => ({ NativeMenuButton: record("menu") }));
vi.mock("../../src/database/files/FileDrop", () => ({ FileDropView: record("drop") }));
vi.mock("../../src/discussion/writing/files", () => ({}));
vi.mock("../../modules/document-input", async () => (await import("../discussion/field")).documentInput(record("input"), ui.focus));
vi.mock("../../src/ink/sync/uuid", () => ({ newUuid: () => crypto.randomUUID() }));
vi.mock("../../src/discussion/native", () => ({ openCommentFiles: () => new Promise(() => {}) }));
vi.mock("../../modules/nibloft-core", () => ({}));
vi.mock("../../src/sync/native", () => ({ openAccountSync: ui.openAccount, openAccountDatabaseModel: vi.fn() }));
vi.mock("../../modules/connection-keychain", () => ({
  connectionKeychain: {
    cameraAvailable: () => false,
    downloadNetwork: () => ui.path,
    addListener: (_: string, listener: () => void) => {
      ui.listeners.add(listener);
      return { remove: () => ui.listeners.delete(listener) };
    },
  },
}));
vi.mock("../../src/connection", () => {
  const snapshot = () => ({ accounts: [{ identity: { ...account, userId: ui.userId }, state: ui.state }] });
  return { useConnectionSnapshot: snapshot, connection: { getSnapshot: snapshot, subscribe: () => () => {} } };
});
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: ui.scheme, locale: ui.locale, t }),
  useAccountPreferences: () => ({}),
}));
const t = (key: MessageKey, params?: Record<string, string | number>) => tIn(ui.locale, key, params);
const account = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "ada" };
const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as { createRoot(container: unknown): { render(node: ReactNode): void; unmount(): void } };

function mount() {
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  ui.scrollTo.mockClear();
  ui.focus.mockClear();
  ui.scrollToOffset.mockClear();
  ui.options.mockClear();
  ui.scale = 1;
  ui.scheme = "light";
  ui.state = "offline";
  ui.userId = account.userId;
  ui.path = { available: true };
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
  });
  onTestFinished(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
  return async (node: ReactNode) => {
    await act(async () => root.render(node));
    // What writes comments is loaded once a discussion is open.
    await act(async () => void (await import("../../src/discussion/writing")));
  };
}

function nodes(kind: string) {
  return [...ui.nodes.values()].filter((node) => node.kind === kind).map((node) => node.props);
}
function style(props: Props) {
  const rules = typeof props.style === "function" ? props.style({ pressed: false }) : props.style;
  return Array.isArray(rules) ? Object.assign({}, ...rules) : rules;
}
const button = (label: string) => nodes("button").find((node) => node.accessibilityLabel === label)!;

// RN 0.88 Yoga + macOS system font measurements, in points. Replay the native frames
// without requiring AppKit in CI. AX5 uses the full RN multiplier (15 × 3.571).
const layouts = [
  { locale: "fr", scale: "AX5", width: 300, widths: [172, 268, 246, 203], heights: [71, 134, 71, 134], share: 71 },
  { locale: "de", scale: "AX5", width: 300, widths: [172, 262, 141, 267], heights: [71, 134, 71, 134], share: 71 },
  { locale: "fr", scale: "AX5", width: 320, widths: [172, 295, 246, 203], heights: [71, 134, 71, 134], share: 71 },
  { locale: "de", scale: "AX5", width: 320, widths: [172, 278, 141, 278], heights: [71, 134, 71, 134], share: 71 },
  { locale: "fr", scale: "AX5", width: 400, widths: [172, 348, 246, 336], heights: [71, 71, 71, 71], share: 71 },
  { locale: "de", scale: "AX5", width: 400, widths: [172, 306, 141, 331], heights: [71, 71, 71, 71], share: 71 },
  { locale: "fr", scale: "Large", width: 320, widths: [63, 116, 85, 114], heights: [44, 44, 44, 44], share: 44 },
  { locale: "de", scale: "Large", width: 400, widths: [63, 104, 54, 111], heights: [44, 44, 44, 44], share: 44 },
] as const;

it.each(layouts)("keeps Share and Backlinks reachable at $width × 410, $locale $scale", async ({ locale, width, widths, heights, share, scale }) => {
  ui.locale = locale;
  const render = mount();
  const tabs = [
    { id: "details", title: t("mobileDiscussion.details") },
    { id: "comments", title: t("comments.title") },
    { id: "outline", title: t("reader.outline") },
    { id: "backlinks", title: t("mobileDiscovery.backlinks") },
  ];
  const open = vi.fn();
  const onShare = vi.fn();
  const source = {
    subscribe: () => () => {},
    supportsServerLinks: () => true,
    backlinks: async () => ({
      status: "ready",
      rows: [{ page: { id: "source", title: "Algebra", kind: "page", pageType: "document", downloaded: 1 }, excerpt: "x + y" }],
    }),
  } as unknown as DiscoveryReplica;
  function Document() {
    const [selected, select] = useState("backlinks");
    return (
      <InspectorPane width={width} height={410} tabs={tabs} selected={selected} onSelect={select} onShare={onShare}>
        {selected === "backlinks" && <BacklinksPanel inspector pageId="target" source={source} open={open} />}
      </InspectorPane>
    );
  }
  await render(<Document />);
  const [strip] = nodes("scroll");
  expect(strip).toMatchObject({ horizontal: true, accessible: false, accessibilityRole: "tablist", style: { flexGrow: 0, flexShrink: 0 } });
  const row = strip!.contentContainerStyle!;
  expect(row.flexWrap).not.toBe("wrap");
  const pane = style(nodes("view").find((view) => style(view)?.position === "absolute")!);
  const viewport = pane.width - 2 * pane.paddingHorizontal;
  const panelTop = pane.paddingTop + Math.max(...heights) + 2 * pane.gap + share;
  expect(pane.height - panelTop).toBeGreaterThanOrEqual(3 * 44);
  // A wrapping header consumes all four rows at accessibility sizes, pushing Share out of the pane.
  if (scale === "AX5" && width < 400) expect(pane.paddingTop + heights.reduce((sum, h) => sum + h, 0) + 3 * row.gap).toBeGreaterThan(pane.height);
  let x = row.paddingHorizontal;
  const frames = nodes("view")
    .filter((view) => view.onLayout)
    .map((view, i) => {
      const frame = { x, width: widths[i]!, height: heights[i]! };
      expect(style(view).maxWidth).toBe(viewport - 2 * row.paddingHorizontal);
      expect(frame.width).toBeLessThanOrEqual(style(view).maxWidth);
      view.onLayout!({ nativeEvent: { layout: frame } });
      x += frame.width + row.gap;
      return frame;
    });
  const contentWidth = x - row.gap + row.paddingHorizontal;
  const visible = (index: number) => {
    const offset = Math.min(ui.scrollTo.mock.lastCall![0].x, Math.max(0, contentWidth - viewport));
    const frame = frames[index]!;
    expect(frame.x).toBeGreaterThanOrEqual(offset);
    expect(frame.x + frame.width).toBeLessThanOrEqual(offset + viewport);
  };
  visible(3); // Restored selection before any tap.
  for (const title of [...tabs.map((tab) => tab.title), t("share.button")]) {
    expect(style(button(title))).toMatchObject({ minWidth: 44, minHeight: 44 });
    const text = nodes("text").find((node) => node.children === title)!;
    expect(text).toMatchObject({ dynamicTypeRamp: "subheadline" });
    expect(text).not.toHaveProperty("numberOfLines");
    expect(text).not.toHaveProperty("maxFontSizeMultiplier");
    expect(text).not.toHaveProperty("allowFontScaling", false);
  }
  for (const [index, tab] of tabs.entries()) {
    await act(async () => button(tab.title).onPress!());
    visible(index);
    expect(nodes("button").filter((node) => node.accessibilityRole === "tab" && node.accessibilityState?.selected)).toEqual([button(tab.title)]);
    expect(nodes("list")).toHaveLength(tab.id === "backlinks" ? 1 : 0);
  }
  expect(style(nodes("list")[0]!)).toMatchObject({ flex: 1 });
  nodes("button").find((node) => node.accessibilityLabel?.startsWith("Algebra,"))!.onPress!();
  expect(open).toHaveBeenCalledWith("source", undefined);
  button(t("share.button")).onPress!();
  expect(onShare).toHaveBeenCalledOnce();
});

it("omits unavailable Share and only shows the single tab when it can return from an inspected row", async () => {
  const render = mount();
  const props = { width: 320, height: 410, tabs: [{ id: "comments", title: t("comments.title") }], onSelect: vi.fn(), children: null };
  await render(<InspectorPane {...props} selected="comments" />);
  expect(nodes("button")).toHaveLength(0);
  await render(<InspectorPane {...props} />);
  expect(nodes("button")).toHaveLength(1);
  const tab = button(t("comments.title"));
  expect(tab.accessibilityState?.selected).toBe(false);
  tab.onPress!();
  expect(props.onSelect).toHaveBeenCalledWith("comments");
});

it("reveals the same selected control after a resize, text reflow or reselect, without resetting a manual scroll on unrelated renders", async () => {
  const render = mount();
  ui.locale = "de";
  const title = t("mobileDiscovery.backlinks");
  const tabs = [
    { id: "details", title: t("mobileDiscussion.details") },
    { id: "backlinks", title },
  ];
  const show = (width: number) =>
    render(
      <InspectorPane width={width} height={410} tabs={tabs} selected="backlinks" onSelect={vi.fn()}>
        {null}
      </InspectorPane>,
    );
  const selectedNode = () => [...ui.nodes.entries()].find(([, node]) => node.props.accessibilityLabel === title)![0];
  const layout = (x: number, width: number) =>
    nodes("view").filter((view) => view.onLayout)[1]!.onLayout!({ nativeEvent: { layout: { x, width, height: 71 } } });
  await show(400);
  const control = selectedNode();
  layout(184, 331);
  ui.scrollTo.mockClear();
  await show(400);
  expect(ui.scrollTo).not.toHaveBeenCalled();
  await show(320);
  expect(ui.scrollTo).toHaveBeenCalledOnce();
  layout(184, 239);
  expect(ui.scrollTo).toHaveBeenLastCalledWith({ x: 151.5, animated: false });
  expect(selectedNode()).toBe(control);
  ui.scrollTo.mockClear();
  button(title).onPress!();
  expect(ui.scrollTo).toHaveBeenCalledOnce();
});

function discussion(canComment = true, writes = true) {
  function thread(id: string, authorName: string, resolved = false) {
    return {
      id,
      target: { fields: {} },
      resolvedAt: resolved ? "2026-01-03" : null,
      comments: [
        {
          id: "c-" + id,
          authorId: authorName.toLowerCase(),
          authorName,
          createdAt: "2026-01-02",
          body: "Body " + id,
          target: { fields: { body: {} } },
        },
      ],
    };
  }
  const engine = {
    subscribeDiscussion: () => () => {},
    subscribeStatus: () => () => {},
    getSnapshot: () => ({ phase: "idle" }),
    refreshDiscussion: async () => {},
    readDiscussion: async () => ({
      status: "ready",
      canComment,
      entries: [],
      threads: [thread("one", "Ada"), thread("two", "Jo"), thread("three", "Max", true)],
    }),
    supportsCommentWrites: () => writes,
    supportsCommentFormats: () => true,
    supportsCommentReactions: () => false,
    supportsCommentFiles: () => false,
    supportsCommentFileWrites: () => writes,
    queueDiscussion: vi.fn(async () => "created"),
    sync: vi.fn(),
  };
  ui.openAccount.mockResolvedValue(engine);
  return engine;
}

const input = () => nodes("input")[0]!;
const press = (label: string) => act(async () => button(label).onPress!());
/** Instead of what is there. */
const change = (text: string) =>
  act(async () => {
    const { field } = input();
    const line = field!.shown.blocks.length - 1;
    field!.select(0, 0, line, blockText(field!.shown.blocks[line]!).length);
    field!.type(text);
  });
const written = () => input().field!.text.join("\n");
/** The box around the text, as tall as a long comment makes it. */
async function box() {
  await act(async () => input().field!.tell({ type: "height", offset: 5_000 }));
  return style([...ui.nodes.values()].find((node) => node.kind === "input")!.parent!);
}

function Comments({ width, height = 410, selected = "comments", share = true }: { width: number; height?: number; selected?: string; share?: boolean }) {
  const tabs = [
    { id: "details", title: t("mobileDiscussion.details") },
    { id: "comments", title: t("comments.title") },
    { id: "outline", title: t("reader.outline") },
    { id: "backlinks", title: t("mobileDiscovery.backlinks") },
  ];
  return (
    <InspectorPane width={width} height={height} tabs={tabs} selected={selected} onSelect={vi.fn()} onShare={share ? vi.fn() : undefined}>
      {selected === "comments" ? <DiscussionPanel account={account} pageId="page" /> : <UnavailableInspector title={tabs[0]!.title} symbol="info.circle" />}
    </InspectorPane>
  );
}

// Replay UIKit's local keyboard intersection independently of Yoga's parent-relative
// frame. Moving the window can change the former without any React layout event.
async function keyboardInset(panelY: number, panelHeight: number, keyboardY?: number) {
  const bottom = keyboardY === undefined ? 0 : Math.min(panelHeight, Math.max(0, panelY + panelHeight - keyboardY));
  await act(async () => nodes("viewport")[0]!.onKeyboardInset!({ nativeEvent: { bottom } }));
  const viewport = style(nodes("viewport")[0]!);
  expect(viewport.flex).toBe(1);
  return viewport.paddingBottom;
}

async function layoutReply(tabHeight: number, shareHeight: number, keyboardY?: number, paneY = 0) {
  const pane = nodes("view").find((view) => style(view)?.position === "absolute")!;
  const { width, height, paddingTop, paddingHorizontal, gap } = style(pane);
  const viewport = [...ui.nodes.values()].find((node) => node.kind === "viewport")!;
  expect(viewport.parent).toBe(pane);
  const header = paddingTop + tabHeight + gap + (button(t("share.button")) ? shareHeight + gap : 0);
  const separator = [...ui.nodes.values()].find((node) => node.kind === "view" && style(node.props)?.backgroundColor === colors.separator[ui.scheme])!;
  expect(separator.parent).toBe(pane);
  const line = style(separator.props);
  const top = header + line.height + gap + line.marginBottom;
  const padding = await keyboardInset(paneY + top, height - top, keyboardY);
  const panel = nodes("view").find((view) => view.onLayout && style(view).flex === 1)!;
  const layout = { x: 0, width: width - 2 * paddingHorizontal, height: height - top - padding };
  await act(async () => panel.onLayout!({ nativeEvent: { layout } }));
  const composer = style(nodes("view").find((view) => style(view)?.borderTopWidth && style(view).paddingVertical)!);
  const caption = nodes("text").find((node) => node.children === input().accessibilityLabel);
  const field = await box();
  const bar = nodes("scroll").some((node) => node.accessibilityLabel === t("comments.formatting"));
  const under = bar ? 44 + gaps[1] : 0;
  const footer = composer.borderTopWidth + 2 * composer.paddingVertical + field.height + under + (caption ? style(caption).lineHeight + composer.gap : 0);
  expect(layout.height - footer).toBeGreaterThanOrEqual(88);
  const bottom = paneY + top + layout.height - composer.paddingVertical;
  const oneLineTop = bottom - under - 44;
  const visibleBottom = Math.min(paneY + height, keyboardY ?? Infinity);
  expect(oneLineTop).toBeLessThan(visibleBottom);
  expect(bottom).toBe(visibleBottom - composer.paddingVertical);
  return oneLineTop;
}

it.each([true, false])("keeps a focused reply above the docked keyboard through reflow and tab changes (Share = %s)", async (share) => {
  const render = mount();
  ui.locale = "fr";
  discussion();
  await render(<Comments width={320} height={936} share={share} />);
  expect(!!button(t("share.button"))).toBe(share);
  await press(t("mobileDiscussion.replyTo", { name: "Jo" }));
  expect(ui.focus).toHaveBeenCalledOnce();
  await change("unsent reply");
  const listId = () => [...ui.nodes.entries()].find(([, node]) => node.kind === "list")![0];
  const list = listId();
  const fieldId = () => [...ui.nodes.entries()].find(([, node]) => node.kind === "input")![0];
  const field = fieldId();
  expect(await layoutReply(44, 44, 680, 64)).toBe(632);
  expect(await layoutReply(44, 44, 680, 0)).toBe(632);
  expect(await layoutReply(44, 44, 680, 88)).toBe(632);
  ui.scale = 3.571;
  await render(<Comments width={320} height={936} share={share} />);
  await layoutReply(134, 71, 680, 88);
  await render(<Comments width={400} height={810} share={share} />);
  await layoutReply(71, 71, 510, 52);
  await layoutReply(71, 71, undefined, 52);
  await layoutReply(71, 71, 510, 52);
  expect(listId()).toBe(list);
  expect(fieldId()).toBe(field);
  expect(nodes("list")[0]!.data).toHaveLength(2);
  expect(written()).toBe("unsent reply");
  await render(<Comments width={400} height={810} share={share} selected="details" />);
  expect(nodes("viewport")).toHaveLength(0);
  await render(<Comments width={400} height={810} share={share} />);
  await press(t("mobileDiscussion.replyTo", { name: "Jo" }));
  await layoutReply(71, 71, 510, 52);
  expect(written()).toBe("unsent reply");
});

it("uses the standalone discussion sheet's own bounds without an inspector header or extra bottom safe area", async () => {
  const render = mount();
  discussion();
  await render(<DiscussionPanel account={account} pageId="page" />);
  await change("sheet draft");
  expect(await keyboardInset(160, 600, 680)).toBe(80);
  expect(await keyboardInset(80, 600, 680)).toBe(0);
  expect(await keyboardInset(160, 600, 800)).toBe(0);
  expect(await keyboardInset(160, 600, 550)).toBe(210);
  expect(await keyboardInset(160, 600)).toBe(0);
  expect(written()).toBe("sheet draft");
});

it.each(layouts)(
  "keeps writer controls in the scrolling list and the draft reachable at $width × 410, $locale $scale",
  async ({ locale, width, heights, share, scale }) => {
    const render = mount();
    ui.locale = locale;
    ui.scale = scale === "AX5" ? 3.571 : 1;
    ui.scheme = locale === "fr" ? "light" : "dark";
    discussion();
    await render(<Comments width={width} />);
    await layoutReply(Math.max(...heights), share);
    // The same short visible pane with a docked keyboard and a nonzero slot origin.
    await render(<Comments width={width} height={710} />);
    await layoutReply(Math.max(...heights), share, 474, 64);
    const header = [...ui.nodes.values()].filter((node) => node.inHeader).map((node) => node.props);
    expect(header).toContain(button(t("mobileDiscussion.startThread")));
    expect(header).toContain(button(t("comments.showResolved", { count: 1 })));
    expect(header.some((node) => node.children === t("mobileDiscussion.offlineWrites"))).toBe(true);
    expect(header).not.toContain(input());
    expect(style(nodes("list")[0]!)).toMatchObject({ flex: 1 });
    expect(await box()).toMatchObject({ backgroundColor: colors.background[ui.scheme] });
    for (const action of nodes("button")) expect(style(action)).toMatchObject({ minWidth: 44, minHeight: 44 });
    expect(style(button(t("mobileDiscussion.replyTo", { name: "Ada" }))).backgroundColor).toBe(colors.fillSelected[ui.scheme]);
    await press(t("mobileDiscussion.startThread"));
    expect(input().accessibilityLabel).toBe(t("comments.pagePlaceholder"));
    await change("draft");
    await render(<Comments width={width === 400 ? 300 : 400} />);
    expect(written()).toBe("draft");
    await press(t("common.cancel"));
    await press(t("mobileDiscussion.startThread"));
    expect(written()).toBe("draft");
  },
);

it("retains drafts across tabs and queues only the selected thread's actions while offline", async () => {
  const render = mount();
  const engine = discussion();
  const replyTo = (name: string) => t("mobileDiscussion.replyTo", { name });
  await render(<Comments width={300} />);
  await change("for Ada");
  await press(replyTo("Jo"));
  expect(ui.focus).toHaveBeenCalledOnce();
  await change("for Jo");
  await render(<Comments width={320} selected="details" />);
  expect(nodes("input")).toHaveLength(0);
  expect(nodes("text").some((node) => node.children === t("mobileSidebar.notAvailable"))).toBe(true);
  await render(<Comments width={320} />);
  await press(replyTo("Jo"));
  expect(written()).toBe("for Jo");
  await act(async () => input().field!.type("\n"));
  await press(t("comments.send"));
  expect(engine.queueDiscussion).toHaveBeenCalledWith("page", "two", expect.anything(), { type: "comment.reply", body: "for Jo" });
  await press(replyTo("Ada"));
  expect(written()).toBe("for Ada");
  await press(t("comments.resolve"));
  expect(engine.queueDiscussion).toHaveBeenLastCalledWith("page", "one", expect.anything(), { type: "comment.resolve", resolved: true });
  const filter = t("comments.showResolved", { count: 1 });
  expect(button(filter).accessibilityState?.selected).toBe(true);
  await press(t("comments.reopen"));
  expect(engine.queueDiscussion).toHaveBeenLastCalledWith("page", "three", expect.anything(), { type: "comment.resolve", resolved: false });
  await press(filter);
  expect(button(t("comments.reopen"))).toBeUndefined();
  const options = nodes("button").filter((node) => node.accessibilityLabel?.includes("Body "));
  expect(options).toHaveLength(1);
  await press(options[0]!.accessibilityLabel!);
  await act(async () => ui.options.mock.lastCall![1](0));
  expect(written()).toBe("Body one");
  await change("revised");
  await press(t("common.save"));
  expect(engine.queueDiscussion).toHaveBeenLastCalledWith("page", "one", expect.anything(), {
    type: "comment.edit",
    threadId: "one",
    commentId: "c-one",
    expectedBody: "Body one",
    body: "revised",
    format: "plain",
  });
  await press(t("mobileDiscussion.startThread"));
  await change("new thread");
  await press(t("comments.send"));
  expect(engine.queueDiscussion).toHaveBeenLastCalledWith("page", expect.any(String), expect.anything(), { type: "comment.create", body: "new thread" });
  expect(engine.sync).not.toHaveBeenCalled();
});

it.each([true, false])("preserves reply-only server and viewer permissions (canComment = %s)", async (canComment) => {
  const render = mount();
  ui.scale = 3.571;
  const engine = discussion(canComment, !canComment);
  await render(<Comments width={300} />);
  expect(button(t("mobileDiscussion.startThread"))).toBeUndefined();
  expect(nodes("button").some((node) => node.accessibilityLabel?.includes("Body "))).toBe(false);
  expect(nodes("input")).toHaveLength(canComment ? 1 : 0);
  expect(!!button(t("comments.resolve"))).toBe(canComment);
  await press(t("comments.showResolved", { count: 1 }));
  expect(nodes("list")[0]!.data).toHaveLength(3);
  expect(!!button(t("comments.reopen"))).toBe(canComment);
  expect(engine.queueDiscussion).not.toHaveBeenCalled();
});

it("reveals a failed action above long headers and retains the unsent draft", async () => {
  const render = mount();
  ui.scale = 3.571;
  const engine = discussion();
  engine.queueDiscussion.mockRejectedValueOnce(new Error("not saved"));
  await render(<Comments width={300} />);
  await change("unsent");
  await press(t("comments.send"));
  expect(written()).toBe("unsent");
  expect(ui.scrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: false });
  expect(nodes("text").some((node) => node.children === t("mobileDiscussion.actionFailed"))).toBe(true);
});

it.each(["light", "dark"] as const)("styles Backlinks with sidebar disclosure, metadata and empty states in %s mode", async (scheme) => {
  const render = mount();
  ui.scheme = scheme;
  const open = vi.fn();
  const source = {
    subscribe: () => () => {},
    supportsServerLinks: () => true,
    backlinks: async (id: string) => ({
      status: "ready",
      rows:
        id === "empty"
          ? []
          : [
              { page: { id: "row", parentId: "database", title: "Algebra", kind: "row", downloaded: 0 }, excerpt: "x + y" },
              { page: { id: "missing", kind: "row", unresolvedRow: 1, downloaded: 0 }, excerpt: "" },
            ],
    }),
  } as unknown as DiscoveryReplica;
  const show = (pageId: string) => render(<BacklinksPanel inspector pageId={pageId} source={source} open={open} />);
  await show("row");
  const row = nodes("button").find((node) => node.accessibilityLabel?.startsWith("Algebra,"))!;
  expect(row.accessibilityLabel).toContain(t("mobileSidebar.notDownloaded"));
  expect(nodes("button").find((node) => node !== row)).toMatchObject({ disabled: true, accessibilityHint: t("mobileDiscovery.rowSourceUnavailable") });
  expect(nodes("symbol").find((node) => node.name === "link")).toMatchObject({ color: colors.labelSecondary[scheme] });
  expect(style(nodes("text").find((node) => node.children === "x + y")!)).toMatchObject({ fontSize: 13, color: colors.labelSecondary[scheme] });
  row.onPress!();
  expect(open).toHaveBeenCalledWith("row", "database");
  await show("empty");
  expect(nodes("button")).toHaveLength(0);
  expect(nodes("text").some((node) => node.children === t("mobileDiscovery.noLinks"))).toBe(true);
});

// Mount the actual Comments surface with SQLite and the real foreground sync
// path. No download worker or network transport runs in these tests.
async function foreground(session = async () => "session") {
  const root = makeTestTempDir("nibloft-foreground-comments-");
  const f = await fixture(root, { accountId: account.userId });
  f.queue.stop();
  onTestFinished(async () => {
    await f.close();
    await removeTestTempDir(root);
  });
  const sequence = "s".repeat(22);
  const context = { session: "session", generation };
  const heads = vi.fn<PersonalTransport["heads"]>().mockImplementation(async ({ incarnation, pages }) => ({
    incarnation,
    changed: pages.filter((entry) => !entry.sequence).map(({ id }) => ({ id, sequence })),
    unavailable: [],
  }));
  const fragments = vi.fn<PersonalTransport["page"]>().mockImplementation(async ({ id, incarnation }) => ({
    id,
    incarnation,
    sequence,
    cursor: null,
    threads: [],
  }));
  await catalog(f.replica, [space(), page("page"), { ...page("other"), role: "viewer" }]);
  const engine = SyncEngine.open(f.replica, {
    transport: {
      session,
      changes: vi.fn(),
      snapshot: vi.fn(),
      commands: vi.fn(),
      revisions: vi.fn(),
      personal: {
        support: () => ({ stream: false, pages: true, comments: true, commentWrites: true }),
        snapshot: vi.fn(),
        changes: vi.fn(),
        commands: vi.fn(),
        heads,
        page: fragments,
      },
    },
    randomBytes,
    digest: vi.fn(),
  });
  const watch = vi.spyOn(engine.personal!, "watchPage");
  const read = vi.spyOn(engine, "readDiscussion");
  const render = mount();
  ui.state = "online";
  ui.scale = 3.571;
  ui.openAccount.mockResolvedValue(engine);
  const open = (id = "page") => render(<DiscussionPanel account={{ ...account, userId: ui.userId }} pageId={id} />);
  const path = (available: boolean, online = available) =>
    act(async () => {
      ui.path = { available: available && online };
      for (const listener of ui.listeners) listener();
    });
  const pin = (kind: "page" | "space", id: string, value: boolean) =>
    act(async () => {
      await f.replica.write((tx) =>
        tx.run({ table: "download_pins" }, value ? "INSERT INTO download_pins(kind,id) VALUES (?,?)" : "DELETE FROM download_pins WHERE kind = ? AND id = ?", [
          kind,
          id,
        ]),
      );
    });
  const settle = () =>
    act(async () => {
      await engine.drain();
    });
  const pass = () =>
    act(async () => {
      await engine.personal!.pull(context);
    });
  return { ...f, engine, heads, fragments, watch, read, context, render, open, path, pin, pass, settle };
}

// Keep the real account state transitions, session validation and retry loop.
// Only the credential store, HTTP responses and passage of time are local fakes.
async function sessionPanel() {
  const descriptor = {
    ...account,
    contractVersion: 4,
    minContractVersion: 4,
    version: "test",
    sourceCodeUrl: "https://example.test/source",
    oauthMetadataUrl: account.issuer + "/.well-known/oauth-authorization-server",
    oauthClient: { clientId: "nibloft-ipad", redirectUris: ["nibloft://oauth/callback"] },
    branding: { name: "Notes", logoUrl: null },
    operations: { sessions: { signIn: true, refresh: true, revoke: true } },
    pageTypes: { supported: ["document"], creatable: ["document"] },
  };
  const json = (status: number, data?: unknown) => ({ status, headers: {}, body: JSON.stringify(data ?? {}) });
  let compatible = true;
  const sessions = vi.fn<WireTransport>(async () => (compatible ? json(200, { user: { id: account.userId }, session: { id: "session" } }) : json(426)));
  const delay = vi.fn(async (_ms: number) => {});
  const client = new ConnectionClient({
    vault: {
      loadCatalog: async () => ({
        profiles: [{ profile: { ...account, contractVersion: 4, descriptor }, retired: false }],
        accounts: [{ identity: account, status: "active" }],
      }),
      read: async () => ({ accessToken: "test", refreshToken: "test", tokenUrl: account.issuer + "/api/oauth/token" }),
      loadRevocations: async () => [],
      saveCatalog: vi.fn(),
      saveRevocations: vi.fn(),
      write: vi.fn(),
      remove: vi.fn(),
    },
    transport: async (request) => {
      if (request.url.endsWith("/api/mobile/discovery")) return compatible ? json(200, descriptor) : json(426);
      if (request.url.endsWith("/sessions/current")) return sessions(request);
      return json(404);
    },
    crypto: { randomToken: vi.fn(), pkceChallenge: vi.fn() },
    clock: () => ({ elapsedMs: 1000, wallMs: 1000, bootId: null }),
    delay,
  });
  const transport = connectionTransport(client, account);
  const f = await foreground(transport.session);
  return {
    ...f,
    sessions,
    delay,
    client,
    setCompatible: (value: boolean) => {
      compatible = value;
    },
  };
}

it("keeps the cached thread and reply through HTTP 426 and compatibility recovery, then clears on sign-out", async () => {
  const f = await sessionPanel();
  const revision = "0.0." + "a".repeat(64) + "." + "b".repeat(64);
  const cached: Awaited<ReturnType<PersonalTransport["page"]>> = {
    id: "page",
    incarnation: generation,
    sequence: "s".repeat(22),
    cursor: null,
    threads: [
      {
        id: "thread",
        pageId: "page",
        anchor: null,
        quote: "",
        resolvedAt: null,
        resolvedByName: null,
        target: { id: "thread", revision, fields: { resolved: { revision, value: false } } },
        comments: [{ id: "one", body: "Cached", authorId: "jo", authorName: "Jo", authorAvatarUrl: null, createdAt: "2026-01-02", editedAt: null }],
      },
    ],
  };
  f.fragments.mockResolvedValueOnce(cached);
  await f.open();
  await f.settle();
  await change("unsent reply");
  f.setCompatible(false);
  await press(t("mobileTracker.refresh"));
  await f.settle();
  ui.state = f.client.getSnapshot().accounts[0]!.state;
  expect(ui.state).toBe("upgrade_required");
  await f.open();
  expect(nodes("list")[0]!.data).toHaveLength(1);
  expect(written()).toBe("unsent reply");
  expect(nodes("text").some(({ children }) => children === t("mobileAuth.appUpdate"))).toBe(true);
  expect(button(t("mobileTracker.refresh"))).toBeUndefined();
  expect(button(t("mobileDiscussion.retry"))).toBeUndefined();
  await f.render(null);
  await f.open();
  expect(written()).toBe("unsent reply");
  f.setCompatible(true);
  await f.client.checkServerProfile(account);
  ui.state = f.client.getSnapshot().accounts[0]!.state;
  expect(ui.state).toBe("online");
  await f.open();
  expect(written()).toBe("unsent reply");
  await f.settle();
  expect(f.sessions).toHaveBeenCalledTimes(3);
  expect(f.heads).toHaveBeenCalledTimes(2);
  expect(button(t("mobileTracker.refresh"))).toBeDefined();
  const sequence = "t".repeat(22);
  f.heads.mockResolvedValueOnce({ incarnation: generation, changed: [{ id: "page", sequence }], unavailable: [] });
  const thread = cached.threads[0]!;
  f.fragments.mockResolvedValueOnce({
    ...cached,
    sequence,
    threads: [{ ...thread, comments: [{ ...thread.comments[0]!, body: "Updated" }] }],
  });
  await press(t("mobileTracker.refresh"));
  await f.settle();
  expect((await f.engine.readDiscussion("page")).threads[0]?.comments[0]?.body).toBe("Updated");
  expect(written()).toBe("unsent reply");
  ui.state = "signed_out";
  await f.open();
  expect(nodes("input")).toHaveLength(0);
  ui.state = "online";
  await f.open();
  expect(written()).toBe("");
});

it("queues authored work locally during an upgrade and still hides the page on grant loss", async () => {
  const f = await foreground();
  const sync = vi.spyOn(f.engine, "sync");
  await f.open();
  await f.settle();
  ui.state = "upgrade_required";
  await f.open();
  await f.pin("page", "page", true);
  await press(t("mobileDiscussion.startThread"));
  await change("stored locally");
  await press(t("comments.send"));
  expect(sync).not.toHaveBeenCalled();
  expect(f.watch).not.toHaveBeenCalled();
  expect(f.heads).toHaveBeenCalledOnce();
  expect((await f.engine.readDiscussion("page")).entries).toMatchObject([{ state: "queued", command: { payload: { body: "stored locally" } } }]);
  await act(async () => {
    await catalog(f.replica, [space()], "2");
  });
  expect(nodes("input")).toHaveLength(0);
  expect(button(t("mobileDiscussion.startThread"))).toBeUndefined();
  expect(nodes("text").some(({ children }) => children === t("mobileDiscussion.pageGone"))).toBe(true);
});

it("cancels the session retry on close and allows another panel to load independently", async () => {
  const f = await sessionPanel();
  const wait = Promise.withResolvers<void>();
  f.delay.mockReturnValueOnce(wait.promise);
  f.sessions.mockRejectedValueOnce(new ConnectionError("timeout"));
  await f.open();
  expect(f.delay).toHaveBeenCalledOnce();
  await f.render(null);
  wait.resolve();
  await f.settle();
  expect(f.sessions).toHaveBeenCalledOnce();
  expect(f.sessions.mock.calls[0]![0].signal?.aborted).toBe(true);
  expect(f.heads).not.toHaveBeenCalled();
  await f.open("other");
  await f.settle();
  expect(f.sessions).toHaveBeenCalledTimes(2);
  expect(f.heads).toHaveBeenCalledOnce();
  expect(f.heads.mock.calls[0]![0].pages).toEqual([{ id: "other" }]);
});

it("leaves an independent session retry running when the waiting panel closes", async () => {
  const f = await sessionPanel();
  const wait = Promise.withResolvers<void>();
  const retrying = Promise.withResolvers<void>();
  f.delay.mockImplementationOnce(() => {
    retrying.resolve();
    return wait.promise;
  });
  f.sessions.mockRejectedValueOnce(new ConnectionError("timeout"));
  const reader = f.engine.refreshDiscussion("other");
  await retrying.promise;
  await f.open();
  await f.render(null);
  wait.resolve();
  await reader;
  await f.settle();
  expect(f.sessions).toHaveBeenCalledTimes(2);
  expect(f.heads).toHaveBeenCalledOnce();
  expect(f.heads.mock.calls[0]![0].pages).toEqual([{ id: "other" }]);
});

it("rechecks the live connection before a session retry even before the path notification arrives", async () => {
  const f = await sessionPanel();
  f.delay.mockImplementationOnce(async () => {
    ui.path.available = false;
  });
  f.sessions.mockRejectedValueOnce(new ConnectionError("timeout"));
  await f.open();
  await f.settle();
  expect(f.delay).toHaveBeenCalledOnce();
  expect(f.sessions).toHaveBeenCalledOnce();
  expect(f.heads).not.toHaveBeenCalled();
});

it("stops a session retry when connectivity drops after its final SQLite snapshot", async () => {
  const f = await sessionPanel();
  const prepare = f.replica.prepareDispatch.bind(f.replica);
  f.delay.mockImplementationOnce(async () => {
    vi.spyOn(f.replica, "prepareDispatch").mockImplementationOnce(async (...args) => {
      const dispatch = await prepare(...args);
      ui.path.available = false;
      return dispatch;
    });
  });
  f.sessions.mockResolvedValueOnce({ status: 503, headers: {}, body: "{}" });
  await f.open();
  await f.settle();
  expect(ui.path.available).toBe(false);
  expect(f.sessions).toHaveBeenCalledOnce();
  expect(f.heads).not.toHaveBeenCalled();
});

it("loads unpinned comments on open and reconnect, and offers a retry after failure", async () => {
  const f = await foreground();
  f.heads.mockRejectedValueOnce(new Error("network"));
  await f.open("other");
  await f.settle();
  expect(f.read).toHaveBeenCalledWith("other", true);
  expect(f.heads).toHaveBeenCalledOnce();
  await press(t("mobileDiscussion.retry"));
  await f.settle();
  expect(f.heads).toHaveBeenCalledTimes(2);
  expect(f.fragments).toHaveBeenCalledOnce();
  expect(button(t("mobileDiscussion.startThread"))).toBeUndefined();
  expect(button(t("mobileTracker.refresh"))).toBeDefined();
  await f.path(false, false);
  await f.path(true, true);
  await f.settle();
  expect(f.heads).toHaveBeenCalledTimes(3);
  await f.render(null);
  await f.open("other");
  await f.settle();
  expect(f.heads).toHaveBeenCalledTimes(4);
  expect(f.watch).not.toHaveBeenCalled();
  expect(await f.replica.read("SELECT * FROM download_pins")).toEqual([]);
  expect(f.calls.bodies).toEqual([]);
});

it.each(["space", "page"] as const)("limits a %s pin watch to a live, authorized connection and cancels late fragments on unpin", async (kind) => {
  const f = await foreground();
  const id = kind === "page" ? "page" : "w";
  await f.pin(kind, id, true);
  await f.path(true, false);
  await f.open();
  expect(f.watch).not.toHaveBeenCalled();
  expect(f.heads).not.toHaveBeenCalled();
  expect(nodes("text").some(({ children }) => children === t("mobileDiscussion.offlineWrites"))).toBe(true);
  const delayed = Promise.withResolvers<Awaited<ReturnType<PersonalTransport["page"]>>>();
  f.fragments.mockReturnValueOnce(delayed.promise);
  await f.path(true, true);
  expect(f.watch).toHaveBeenCalledOnce();
  expect(f.fragments).toHaveBeenCalledOnce();
  const [, , beforeSend, signal] = f.fragments.mock.calls[0]!;
  await f.pin(kind, id, false);
  expect(signal?.aborted).toBe(true);
  await expect(beforeSend!()).rejects.toThrow();
  delayed.resolve({ id: "page", incarnation: generation, sequence: "s".repeat(22), cursor: null, threads: [] });
  await f.settle();
  expect((await f.engine.readDiscussion("page")).status).toBe("loading");
  await f.pass();
  expect(f.heads).toHaveBeenCalledOnce();
  await f.pin(kind, id, true);
  await f.settle();
  expect(f.watch).toHaveBeenCalledTimes(2);
  expect(f.heads).toHaveBeenCalledTimes(2);
  await f.pass();
  expect(f.heads).toHaveBeenCalledTimes(3);
  await f.render(null);
  await f.pass();
  expect(f.heads).toHaveBeenCalledTimes(3);
});

it.each(["close", "switch", "account", "disconnect", "rapid reconnect", "revoke"] as const)(
  "fences an automatic read on %s before it can commit",
  async (event) => {
    const f = await foreground();
    const delayed = Promise.withResolvers<Awaited<ReturnType<PersonalTransport["heads"]>>>();
    f.heads.mockReturnValueOnce(delayed.promise);
    const pane = <DiscussionPanel key="first" account={account} pageId="page" />;
    const other = <DiscussionPanel key="second" account={account} pageId="page" />;
    await f.render(
      <>
        {pane}
        {other}
      </>,
    );
    const [, , beforeSend, signal] = f.heads.mock.calls[0]!;
    if (event === "close") await f.render(<>{other}</>);
    if (event === "switch") await f.open("other");
    if (event === "account") {
      ui.userId = "jo";
      discussion(false);
      await f.open();
    }
    if (event === "disconnect") {
      await f.path(false, false);
      await f.path(true, true);
    }
    if (event === "rapid reconnect") {
      await act(async () => {
        for (const available of [false, true]) {
          ui.path = { available };
          for (const listener of ui.listeners) listener();
        }
      });
    }
    if (event === "revoke") {
      await act(async () => {
        await catalog(f.replica, [space()], "2");
        await catalog(f.replica, [space(), page("page")], "3");
      });
    }
    expect(signal?.aborted).toBe(true);
    await expect(beforeSend!()).rejects.toThrow();
    const stale = "x".repeat(22);
    delayed.resolve({ incarnation: generation, changed: [{ id: "page", sequence: stale }], unavailable: [] });
    await f.settle();
    expect(f.fragments.mock.calls.some(([, , , dispatched]) => dispatched === signal)).toBe(false);
    expect(f.watch).not.toHaveBeenCalled();
  },
);

it("keeps local drafts editable and queues an offline comment without starting a watch or fetch", async () => {
  const f = await foreground();
  await f.open();
  await f.settle();
  await f.path(false, false);
  await press(t("mobileDiscussion.startThread"));
  await change("draft while offline");
  await f.render(null);
  await f.open();
  await press(t("mobileDiscussion.startThread"));
  expect(written()).toBe("draft while offline");
  await press(t("comments.send"));
  expect((await f.engine.readDiscussion("page")).entries).toMatchObject([{ state: "queued", command: { type: "comment.create" } }]);
  expect(f.watch).not.toHaveBeenCalled();
  expect(f.heads).toHaveBeenCalledOnce();
});

it("does not inherit a space pin through a database projection and drops the row watch when the projection is lost", async () => {
  const f = await foreground();
  await catalog(f.replica, [space(), { ...page("db"), kind: "database" }], "2");
  await f.replica.write(function* (tx) {
    yield* tx.run(
      { table: "database_selections" },
      "INSERT INTO database_selections(key, database_id, session, generation, state) VALUES ('source', 'db', 'session', ?, '{}')",
      [generation],
    );
    yield* tx.run(
      { table: "database_frames" },
      "INSERT INTO database_frames(selection, key, kind, subject, source, body, bytes) VALUES ('source', 'row:row', 'row', 'row', 'db', '{}', 2)",
    );
  });
  await f.pin("space", "w", true);
  await f.open("row");
  await f.settle();
  expect(button(t("mobileTracker.refresh"))).toBeDefined();
  expect(f.watch).not.toHaveBeenCalled();
  expect(f.heads).toHaveBeenCalledOnce();
  await f.pin("page", "row", true);
  await f.settle();
  expect(f.heads).toHaveBeenCalledTimes(2);
  await act(async () => {
    await f.replica.write((tx) => tx.run({ table: "database_frames" }, "DELETE FROM database_frames WHERE subject = 'row'"));
  });
  expect(button(t("mobileTracker.refresh"))).toBeUndefined();
  expect(f.watch.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  await f.pass();
  expect(f.heads).toHaveBeenCalledTimes(2);
});

it("keeps the surviving pane's pin watch and releases the final watch when the account becomes unavailable", async () => {
  const f = await foreground();
  await f.pin("page", "page", true);
  const remaining = <DiscussionPanel key="second" account={account} pageId="page" />;
  await f.render(
    <>
      <DiscussionPanel key="first" account={account} pageId="page" />
      {remaining}
    </>,
  );
  await f.settle();
  expect(f.watch).toHaveBeenCalledTimes(2);
  await f.render(<>{remaining}</>);
  expect(f.watch.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  expect(f.watch.mock.calls[1]![1]?.signal?.aborted).toBe(false);
  f.heads.mockClear();
  await f.pass();
  expect(f.heads).toHaveBeenCalledOnce();
  ui.state = "signed_out";
  await f.render(
    <>
      <DiscussionPanel key="second" account={account} pageId="page" />
    </>,
  );
  expect(f.watch.mock.calls[1]![1]?.signal?.aborted).toBe(true);
  await f.pass();
  expect(f.heads).toHaveBeenCalledOnce();
});
