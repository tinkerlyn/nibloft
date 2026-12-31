import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { DiscussionPanel } from "../../src/discussion/DiscussionPanel";
import { askForThread } from "../../src/discussion/asked";
import { tIn } from "../../src/reuse/i18n";
import { ShellContext } from "../../src/shell/context";
import { CatalogPagesContext } from "../../src/document/linkedPages";
import { nativeRoot, type Element } from "../database/native-tree";

const ui = vi.hoisted(() => ({ engine: undefined as unknown, passage: vi.fn(), focus: vi.fn(), scrollToIndex: vi.fn(), online: true, openURL: vi.fn(async () => undefined), preview: vi.fn(), files: undefined as unknown }));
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
    Image: native("Image"),
    Linking: { openURL: ui.openURL },
    ScrollView: native("ScrollView"),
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
vi.mock("../../modules/popover", async () => {
  const { native } = await import("../database/native-tree");
  return { NativeMenuButton: native("Menu"), NativePopoverAnchor: native("Popover") };
});
vi.mock("../../modules/nibloft-core", () => ({ nibloftCore: { previewDatabaseFile: ui.preview } }));
vi.mock("../../src/discussion/native", () => ({ openCommentFiles: async () => ui.files }));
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
async function mount({ canComment = true, online = true, inline = true, more = [] as object[], reactions = true, shell = undefined as unknown } = {}) {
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
    supportsCommentReactions: () => reactions,
    supportsCommentFiles: () => true,
    queueDiscussion: queue,
    sync: async () => {},
  };
  const onWriting = vi.fn();
  const tree = nativeRoot();
  cleanup.push(tree.unmount);
  const all = () => tree.container.all();
  const show = async () => {
    await tree.render(
      <ShellContext.Provider value={shell as never}>
        <CatalogPagesContext.Provider value={pages}>
          <DiscussionPanel account={identity} pageId="item" inline={inline} onWriting={onWriting} />
        </CatalogPagesContext.Provider>
      </ShellContext.Provider>,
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

const said = (body: string, extra: object = {}) => {
  const [comment] = thread("look").comments;
  return thread("look", { comments: [{ ...comment, body, format: "markdown", ...extra }] });
};
const styleOf = (element: Element): Record<string, unknown> => Object.assign({}, ...[element.props.style].flat(Infinity).filter(Boolean));

it("draws the formatting of a comment: marks, a quote, lists and code", async () => {
  const f = await mount({ more: [said("**Bold** *slanted* `code`\n\n> Quoted\n\n3. three\n4. four\n\n- dot\n\n```\nline one\n  line two\n```")] });
  const text = (words: string) => f.all().find(({ kind, text }) => kind === "Text" && text === words)!;
  expect(styleOf(text("Bold"))).toMatchObject({ fontWeight: "700" });
  expect(styleOf(text("slanted"))).toMatchObject({ fontStyle: "italic" });
  expect(styleOf(text("code"))).toMatchObject({ fontFamily: "Menlo" });
  expect(text("Bold slanted code")).toBeDefined();
  for (const words of ["Quoted", "3.", "three", "4.", "four", "•", "dot", "line one\n  line two"]) expect(text(words)).toBeDefined();
});

it("leaves an old comment as it was written, whatever is in it", async () => {
  const f = await mount({ more: [said("**Not bold** [@](/page/x) ![@](/api/comments/files/y)", { format: undefined })] });
  expect(f.all().some(({ text }) => text === "**Not bold** [@](/page/x) ![@](/api/comments/files/y)")).toBe(true);
});

it("opens the links of a comment, says where a deceiving one leads, and has none for an address that isn't let through", async () => {
  const shell = { open: vi.fn(), openItem: vi.fn() };
  const f = await mount({
    shell,
    more: [
      said(
        `[@](/page/${PLANS}) [key](/item/WEB-12) [web](https://a.example/x) [www.bank.example](https://thief.example/x) [bad](javascript:alert(1)) ![x](https://spy.example/p.png)`,
      ),
    ],
  });
  const links = f.all().filter(({ props }) => props.accessibilityRole === "link");
  // The address of a foreign picture is a link that says itself. Nothing is loaded from it.
  expect(links.map(({ text }) => text)).toEqual(["Plans", "key", "web", "www.bank.example (thief.example)", "https://spy.example/p.png"]);
  for (const link of links.slice(0, 4)) await f.press(link);
  expect(shell.open).toHaveBeenCalledExactlyOnceWith({ type: "page", id: PLANS });
  expect(shell.openItem).toHaveBeenCalledExactlyOnceWith("/item/WEB-12");
  expect(ui.openURL.mock.calls).toEqual([["https://a.example/x"], ["https://thief.example/x"]]);
  expect(f.all().filter(({ kind }) => kind === "Image")).toEqual([]);
});

const FILE = "0b4f1c1e-0000-4000-8000-00000000000a";
const file = (id: string, filename: string, mimeType: string) => ({ id, filename, mimeType, size: 2048, url: `/api/comments/files/${id}`, width: 1200, height: 600 });
const photo = file(FILE, "roof.jpg", "image/jpeg");
const plan = file("0b4f1c1e-0000-4000-8000-00000000000b", "plan.pdf", "application/pdf");

it("shows a picture where it stands in the text and other files under it, and opens both in the system's viewer", async () => {
  const picture = vi.fn(async () => ({ path: "/replica/small", mediaType: "image/webp" }));
  const original = vi.fn(async () => ({ path: "/replica/whole", mediaType: "application/pdf" }));
  ui.files = { picture, original, kept: async (id: string, width = 0) => (id === FILE && width ? { path: "/replica/small", mediaType: "image/webp" } : undefined) };
  const another = "0b4f1c1e-0000-4000-8000-00000000000c";
  const f = await mount({ more: [said(`Before ![@](/api/comments/files/${FILE}) after ![@](/api/comments/files/${another})`, { files: [plan, photo] })] });
  await vi.waitFor(() => act(async () => expect(f.all().filter(({ kind }) => kind === "Image")).toHaveLength(1)));
  const order = f.all().flatMap(({ kind, text, props }) => (kind === "Image" ? [props.source.uri] : kind === "Text" && props.allowFontScaling === false && /^(Before|after|plan)/.test(text.trim()) ? [text.trim()] : []));
  expect(order).toEqual(["Before", "file:///replica/small", "after", "plan.pdf"]);

  await f.press(f.all().find(({ props }) => String(props.accessibilityLabel).startsWith("plan.pdf"))!);
  expect(original).toHaveBeenCalledWith("item", plan, expect.anything());
  expect(ui.preview).toHaveBeenLastCalledWith("/replica/whole", "plan.pdf", expect.any(String));
  // The picture itself can't be had now: the smaller copy that is here is better than nothing.
  original.mockRejectedValueOnce(new Error("offline"));
  await f.press(f.named("roof.jpg")[0]!);
  expect(ui.preview).toHaveBeenLastCalledWith("/replica/small", "roof.webp", expect.any(String));
});

it("says of a file that isn't on this iPad that it isn't, and asks nobody for it without a connection", async () => {
  const original = vi.fn();
  const picture = vi.fn();
  ui.files = { picture, original, kept: async () => undefined };
  const f = await mount({ online: false, more: [said("", { files: [plan, photo] })] });
  const missing = t("mobileSidebar.notDownloaded");
  await vi.waitFor(() => act(async () => expect(f.named(`roof.jpg, ${missing}`)).toHaveLength(1)));
  await f.press(f.all().find(({ props }) => String(props.accessibilityLabel).startsWith("plan.pdf"))!);
  expect(f.all().some(({ text }) => text === missing)).toBe(true);
  expect([original, picture, ui.preview].map(({ mock }) => mock.calls.length)).toEqual([0, 0, 0]);
});

const reactions = [
  { sign: "thumbs_up", people: [{ id: "luca", name: "Luca" }, { id: "ada", name: "Ada" }] },
  { sign: "party", people: [{ id: "luca", name: "Luca" }] },
];
const chip = (sign: "thumbs_up" | "party", names: string) => t("comments.reactedWith", { reaction: t(`comments.reaction.${sign}`), names });

it("shows the reactions with who gave them, and gives or takes back one's own", async () => {
  const f = await mount({ more: [said("Done", { reactions })] });
  const own = f.named(chip("thumbs_up", "Luca, Ada"))[0]!;
  expect(own.text).toBe("👍 2");
  expect(own.props.accessibilityState).toEqual({ selected: true });
  await f.press(own);
  await f.press(f.named(chip("party", "Luca"))[0]!);
  expect(f.queue.mock.calls.map((call) => (call as unknown[])[3])).toEqual([
    { type: "comment.react", commentId: "look-1", sign: "thumbs_up", given: false },
    { type: "comment.react", commentId: "look-1", sign: "party", given: true },
  ]);
});

it("opens the twelve signs with a button and by holding the comment, and gives the one that is chosen", async () => {
  const f = await mount();
  const popovers = () => f.all().filter(({ kind, props }) => kind === "Popover" && props.open);
  expect(popovers()).toEqual([]);
  await f.press(f.named(t("comments.react"))[0]!);
  const { signs } = JSON.parse(popovers()[0]!.props.configuration);
  expect(signs.items).toHaveLength(12);
  expect(signs.items[0]).toEqual({ id: "thumbs_up", sign: "👍", label: "Thumbs up", selected: false });
  await act(async () => popovers()[0]!.props.onPopoverEvent({ nativeEvent: { type: "select", id: "heart", selected: true } }));
  expect(f.queue).toHaveBeenCalledExactlyOnceWith("item", "roof", expect.anything(), { type: "comment.react", commentId: "roof-1", sign: "heart", given: true });
  await act(async () => popovers()[0]!.props.onDismiss());
  expect(popovers()).toEqual([]);
  await act(async () => f.all().find(({ props }) => props.onLongPress && String(props.accessibilityLabel).includes("About page"))!.props.onLongPress());
  expect(popovers()).toHaveLength(1);
});

it.each([
  ["may only read", { canComment: false }],
  ["has a server that doesn't take them from an iPad", { reactions: false }],
])("shows somebody who %s who gave which, and nothing to give", async (_, how) => {
  const f = await mount({ ...how, more: [said("Done", { reactions })] });
  expect(f.named(t("comments.react"))).toEqual([]);
  await f.press(f.named(chip("party", "Luca"))[0]!);
  expect(f.queue).not.toHaveBeenCalled();
  const { signs } = JSON.parse(f.all().find(({ kind, props }) => kind === "Popover" && props.open)!.props.configuration);
  expect(signs).toEqual({ items: [], note: "👍 Luca, Ada\n🎉 Luca", spokenNote: "Thumbs up: Luca, Ada. Celebration: Luca" });
});
