import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { DiscussionPanel } from "../../src/discussion/DiscussionPanel";
import { askForThread } from "../../src/discussion/asked";
import { tIn } from "../../src/reuse/i18n";
import { CatalogPagesContext } from "../../src/document/linkedPages";
import { nativeRoot, type Element } from "../database/native-tree";

const ui = vi.hoisted(() => ({ engine: undefined as unknown, passage: vi.fn(), focus: vi.fn(), scrollToIndex: vi.fn(), online: true }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("../database/native-tree");
  const { Fragment, useImperativeHandle } = await import("react");
  const List = native("FlatList");
  const Input = native("Input");
  return {
    AccessibilityInfo: { announceForAccessibility: vi.fn(), isReduceMotionEnabled: async () => true, addEventListener: () => ({ remove() {} }) },
    ActionSheetIOS: {},
    Alert: { alert: vi.fn() },
    Animated: { View: native("View"), Value: class {}, loop: () => ({ start() {}, stop() {} }), sequence: vi.fn(), timing: vi.fn() },
    FlatList: ({ ref, ListHeaderComponent, data, renderItem, keyExtractor }: any) => {
      useImperativeHandle(ref, () => ({ scrollToIndex: ui.scrollToIndex, scrollToOffset: vi.fn() }));
      return (
        <List>
          {ListHeaderComponent}
          {data.map((item: unknown) => (
            <Fragment key={keyExtractor(item)}>{renderItem({ item })}</Fragment>
          ))}
        </List>
      );
    },
    Keyboard: { dismiss: vi.fn(), addListener: () => ({ remove() {} }) },
    Pressable: native("Pressable"),
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
    Text: native("Text"),
    TextInput: ({ ref, ...props }: { ref?: React.Ref<unknown> }) => {
      useImperativeHandle(ref, () => ({ focus: ui.focus, blur: vi.fn() }));
      return <Input {...props} />;
    },
    View: native("View"),
    useWindowDimensions: () => ({ width: 1194, height: 834, fontScale: 1 }),
  };
});
vi.mock("../../modules/shell", async () => {
  const { native } = await import("../database/native-tree");
  return {
    NativeDiscussionViewport: native("Viewport"),
    NativeReplyKeys: native("Keys"),
    NativeShellSymbol: () => null,
    copyShellText: vi.fn(),
    shellTextScales: () => ({}),
  };
});
vi.mock("../../modules/popover", async () => ({ NativeMenuButton: (await import("../database/native-tree")).native("Menu") }));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  const presentation = { t: tIn.bind(null, "en"), locale: "en", scheme: "light", dateOrder: null };
  return { useAccountPresentation: () => presentation, useAccountPreferences: () => ({}) };
});
const identity = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "ada" };
vi.mock("../../src/connection", () => {
  const person = { identity: { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "ada" }, displayName: "Ada" };
  return { useConnectionSnapshot: () => ({ accounts: [{ ...person, state: ui.online ? "online" : "offline" }] }) };
});
vi.mock("../../src/sync/native", () => ({ openAccountSync: async () => ui.engine }));
vi.mock("../../src/discussion/useDiscussionRefresh", () => ({ useDiscussionRefresh: () => ({ loading: false, failed: false, offline: !ui.online }) }));
vi.mock("../../src/document/passages", () => ({ showPassage: ui.passage }));

const t = (key: Parameters<typeof tIn>[1], vars?: Parameters<typeof tIn>[2]) => tIn("en", key, vars);
const thread = (id: string, extra: object = {}) => ({
  id,
  pageId: "item",
  target: { kind: "comment", id, revision: "r" },
  anchor: null,
  quote: "",
  resolvedAt: null,
  resolvedByName: null,
  comments: [{ id: `${id}-1`, body: `About ${id}`, authorName: "Luca", authorId: "luca", authorAvatarUrl: null, createdAt: "2026-12-10T10:00:00Z", editedAt: null }],
  ...extra,
});

const PLANS = "0b4f1c1e-0000-4000-8000-000000000001";
const pages = new Map([[PLANS, { title: "Plans" }]]);
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  ui.online = true;
});
async function mount({ canComment = true, online = true, inline = true, more = [] as object[] } = {}) {
  ui.online = online;
  const queue = vi.fn(async () => "id");
  ui.engine = {
    getSnapshot: () => ({ phase: "idle" }),
    readDiscussion: async () => ({
      status: "ready",
      canComment,
      entries: [],
      threads: [thread("roof", { anchor: { start: "START", end: "END" }, quote: "the roof" }), thread("page"), ...more],
    }),
    subscribeDiscussion: () => () => {},
    subscribeStatus: () => () => {},
    supportsCommentWrites: () => true,
    queueDiscussion: queue,
    sync: async () => {},
  };
  const onWriting = vi.fn();
  const tree = nativeRoot();
  cleanup.push(tree.unmount);
  const all = () => tree.container.all();
  const show = async () => {
    await tree.render(
      <CatalogPagesContext.Provider value={pages}>
        <DiscussionPanel account={identity} pageId="item" inline={inline} onWriting={onWriting} />
      </CatalogPagesContext.Provider>,
    );
    await vi.waitFor(() => act(async () => expect(all().some(({ text }) => text === "About roof")).toBe(true)));
  };
  await show();
  const named = (label: string) => all().filter(({ props }) => props.accessibilityLabel === label && props.onPress);
  return { all, named, onWriting, queue, show, hide: () => tree.render(null), press: (element: Element) => act(async () => element.props.onPress()), input: () => all().find(({ kind }) => kind === "Input") };
}

it("is as long as its comments, without a list or a heading of its own, and offers nothing to write before it is asked for", async () => {
  const f = await mount();
  expect(f.all().filter(({ kind }) => kind === "FlatList" || kind === "Viewport")).toEqual([]);
  expect(f.all().some(({ text }) => text === t("comments.title"))).toBe(false);
  expect(f.all().filter(({ text, kind }) => kind === "Text" && text.startsWith("About")).map(({ text }) => text)).toEqual(["About roof", "About page"]);
  expect(f.input()).toBeUndefined();
  expect(f.onWriting).not.toHaveBeenCalled();
});

it("shows a link to a page by its title, not by its address, when a comment has formatting", async () => {
  const [comment] = thread("look").comments;
  const f = await mount({ more: [thread("look", { comments: [{ ...comment, body: `**See** [@](/page/${PLANS})`, format: "markdown" }] })] });
  expect(f.all().some(({ text }) => text === "See Plans")).toBe(true);
  expect(f.all().some(({ props }) => String(props.accessibilityLabel).endsWith("See Plans"))).toBe(true);
  expect(f.all().some(({ text }) => text.includes("/page/"))).toBe(false);
});

it.each([true, false])("writes an answer at its thread, and says while it is written (online: %s)", async (online) => {
  const f = await mount({ online });
  const reply = f.named(t("mobileDiscussion.replyTo", { name: "Luca" }));
  expect(reply).toHaveLength(2);
  await f.press(reply[0]!);
  // Between the two threads.
  const order = f.all().flatMap(({ kind, text }) => (kind === "Input" ? ["input"] : kind === "Text" && text.startsWith("About") ? [text] : []));
  expect(order).toEqual(["About roof", "input", "About page"]);
  expect(f.onWriting.mock.calls).toEqual([[true]]);
  await act(async () => f.input()!.props.onChangeText("On it"));
  await f.press(f.named(t("comments.send"))[0]!);
  expect(f.queue).toHaveBeenCalledWith("item", "roof", expect.objectContaining({ id: "ada" }), expect.objectContaining({ body: "On it" }));
});

it("shows the passage of a comment in the text, and has no such button for one on the whole page", async () => {
  const f = await mount();
  const buttons = f.all().filter(({ props }) => props.accessibilityLabel?.startsWith(t("comments.showPassage")));
  expect(buttons.map(({ text }) => text)).toEqual(["the roof"]);
  await f.press(buttons[0]!);
  expect(ui.passage).toHaveBeenCalledExactlyOnceWith("item", { passage: "START" });
});

it("offers somebody who may only read nothing to write", async () => {
  const f = await mount({ canComment: false });
  expect(f.input()).toBeUndefined();
  expect(f.all().some(({ text }) => text === t("mobileDiscussion.viewer"))).toBe(true);
  expect(f.named(t("mobileDiscussion.startThread"))).toEqual([]);
});

it("has a half-written new comment open again when its tab is back", async () => {
  const f = await mount();
  await f.press(f.named(t("mobileDiscussion.startThread"))[0]!);
  await act(async () => f.input()!.props.onChangeText("Half a"));
  await f.hide();
  expect(f.input()).toBeUndefined();
  ui.focus.mockClear();
  await f.show();
  expect(f.input()!.props.value).toBe("Half a");
  // It waits to be touched: no keyboard comes up unasked.
  expect(ui.focus).not.toHaveBeenCalled();
});

it("beside the page goes to a comment that was asked for on the page, also to a resolved one, and can answer it", async () => {
  const f = await mount({ inline: false, more: [thread("done", { resolvedAt: "2026-12-11T10:00:00Z" })] });
  const shown = () => f.all().filter(({ text, kind }) => kind === "Text" && text.startsWith("About")).map(({ text }) => text);
  expect(shown()).toEqual(["About roof", "About page"]);
  await act(async () => askForThread("item", "page"));
  expect(ui.scrollToIndex).toHaveBeenLastCalledWith({ index: 1, viewPosition: 0 });
  await act(async () => f.input()!.props.onChangeText("Half an answer"));
  await act(async () => askForThread("item", "done"));
  expect(shown()).toEqual(["About roof", "About page", "About done"]);
  expect(ui.scrollToIndex).toHaveBeenLastCalledWith({ index: 2, viewPosition: 0 });
  expect(f.input()!.props.value).toBe("");
  // The same one again, and what was written for it is there.
  await act(async () => askForThread("item", "page"));
  expect(ui.scrollToIndex).toHaveBeenCalledTimes(3);
  expect(f.input()!.props.value).toBe("Half an answer");
});

it("beside the page goes there when it is only opened by that", async () => {
  askForThread("item", "page");
  await mount({ inline: false });
  await vi.waitFor(() => expect(ui.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 1, viewPosition: 0 }));
});
