import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { DiscussionPanel } from "../../src/discussion/DiscussionPanel";
import { askForThread } from "../../src/discussion/asked";
import { tIn } from "../../src/reuse/i18n";
import { ShellContext } from "../../src/shell/context";
import { SeenContext } from "../../src/database/page/seen";
import { CatalogPagesContext } from "../../src/document/linkedPages";
import { nativeRoot, type Element } from "../database/native-tree";
import type { Field } from "./field";

const ui = vi.hoisted(() => ({ engine: undefined as unknown, passage: vi.fn(), focus: vi.fn(), options: vi.fn(), scrollToIndex: vi.fn(), online: true, openURL: vi.fn(async () => undefined), preview: vi.fn(), files: undefined as unknown, model: undefined as unknown, camera: true, add: vi.fn(), forget: vi.fn(async () => undefined), pasted: vi.fn() }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("../database/native-tree");
  const { Fragment, useImperativeHandle } = await import("react");
  const List = native("FlatList");
  const Plain = native("View");
  return {
    AccessibilityInfo: { announceForAccessibility: vi.fn(), isReduceMotionEnabled: async () => true, addEventListener: () => ({ remove() {} }) },
    ActionSheetIOS: { showActionSheetWithOptions: ui.options },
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
    Keyboard: { metrics: () => undefined, addListener: () => ({ remove() {} }) },
    Pressable: native("Pressable"),
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
    Text: native("Text"),
    View: ({ ref, ...props }: { ref?: React.Ref<unknown> }) => {
      useImperativeHandle(ref, () => ({ measureInWindow: (told: (...frame: number[]) => void) => told(20, 500, 300, 60) }));
      return <Plain {...props} />;
    },
    useColorScheme: () => "light",
    useWindowDimensions: () => ({ width: 1194, height: 834, fontScale: 1 }),
  };
});
vi.mock("../../modules/shell", async () => {
  const { native } = await import("../database/native-tree");
  return {
    NativeDiscussionViewport: native("Viewport"),
    NativeShellSymbol: () => null,
    copyShellText: vi.fn(),
    shellTextScales: () => ({}),
  };
});
vi.mock("../../modules/popover", async () => {
  const { native } = await import("../database/native-tree");
  return { NativeMenuButton: native("Menu"), NativePopoverAnchor: native("Popover") };
});
vi.mock("../../modules/document-input", async () => {
  const { native } = await import("../database/native-tree");
  return (await import("./field")).documentInput(native("Input"), ui.focus);
});
vi.mock("../../modules/connection-keychain", () => ({ connectionKeychain: { cameraAvailable: () => ui.camera, pastedFiles: ui.pasted } }));
vi.mock("../../src/database/files/FileDrop", async () => ({ FileDropView: (await import("../database/native-tree")).native("Drop") }));
vi.mock("../../src/discussion/writing/files", () => ({ addCommentFiles: ui.add, forgetCommentFiles: ui.forget }));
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
vi.mock("../../src/sync/native", () => ({ openAccountSync: async () => ui.engine, openAccountDatabaseModel: async () => ui.model }));
vi.mock("../../src/discussion/useDiscussionRefresh", () => ({ useDiscussionRefresh: () => ({ loading: false, failed: false, offline: !ui.online }) }));
vi.mock("../../src/ink/sync/uuid", () => ({ newUuid: () => crypto.randomUUID() }));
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
  ui.camera = true;
});
async function mount({ canComment = true, online = true, inline = true, more = [] as object[], reactions = true, formats = true, attach = true, shell = undefined as unknown } = {}) {
  ui.online = online;
  const queue = vi.fn(async (..._queued: unknown[]) => "id");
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
    supportsCommentFormats: () => formats,
    commentPeople: { load: async () => ({ revision: "r", users: [{ id: "ada", name: "Ada" }, { id: "luca", name: "Luca" }], groups: [] }) },
    supportsCommentReactions: () => reactions,
    supportsCommentFiles: () => true,
    supportsCommentFileWrites: () => attach,
    queueDiscussion: queue,
    sync: async () => {},
  };
  const onWriting = vi.fn();
  const page = { pane: { current: null }, onMove: () => () => {}, keepInSight: vi.fn(), letGo: vi.fn(), show: vi.fn() };
  const tree = nativeRoot();
  cleanup.push(tree.unmount);
  const all = () => tree.container.all();
  const show = async () => {
    await tree.render(
      <ShellContext.Provider value={shell as never}>
        <CatalogPagesContext.Provider value={pages}>
          <SeenContext.Provider value={inline ? page : undefined}>
            <DiscussionPanel account={identity} pageId="item" inline={inline} onWriting={onWriting} />
          </SeenContext.Provider>
        </CatalogPagesContext.Provider>
      </ShellContext.Provider>,
    );
    await vi.waitFor(() => act(async () => expect(all().some(({ text }) => text === "About roof")).toBe(true)));
    // What writes comments is loaded now.
    await act(async () => void (await import("../../src/discussion/writing")));
  };
  await show();
  const named = (label: string) => all().filter(({ props }) => props.accessibilityLabel === label && props.onPress);
  const input = () => all().find(({ kind }) => kind === "Input");
  const field = () => input()!.props.field as Field;
  return { all, named, onWriting, page, field, type: (text: string) => field().type(text), written: () => field().text, queue, show, hide: () => tree.render(null), press: (element: Element) => act(async () => element.props.onPress()), input };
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
  await act(async () => f.type("On it"));
  await f.press(f.named(t("comments.send"))[0]!);
  expect(f.queue).toHaveBeenCalledWith("item", "roof", expect.objectContaining({ id: "ada" }), expect.objectContaining({ body: "On it" }));
});

it("writes an answer with formatting: with the bar, and shown as formatting while it is written", async () => {
  const f = await mount();
  await f.press(f.named(t("mobileDiscussion.replyTo", { name: "Luca" }))[0]!);
  // The bar is there once there is something to format.
  expect(f.named(t("mobileDocumentInput.bold"))).toEqual([]);
  await act(async () => f.field().tellSelection());
  await f.press(f.named(t("mobileDocumentInput.bold"))[0]!);
  expect(f.named(t("mobileDocumentInput.bold"))[0]!.props.accessibilityState.selected).toBe(true);
  await act(async () => f.type("On it"));
  expect(f.field().shown.blocks[0]!.runs.map(({ text, marks }) => [text, marks])).toEqual([..."On it"].map((letter) => [letter, [{ type: "bold" }]]));
  await f.press(f.named(t("mobileDocumentInput.bold"))[0]!);
  await f.press(f.named(t("command.bullets"))[0]!);
  expect(f.written()).toEqual(["• On it"]);
  // Return on the keyboard sends as the button does.
  await act(async () => f.field().tell({ type: "submit" }));
  expect(f.queue).toHaveBeenCalledExactlyOnceWith("item", "roof", expect.anything(), { type: "comment.reply", body: "- **On it**", format: "markdown" });
  expect(f.written()).toEqual([""]);
});

it("leaves formatting out where the server takes none from an iPad", async () => {
  const f = await mount({ formats: false });
  await f.press(f.named(t("mobileDiscussion.startThread"))[0]!);
  await act(async () => f.field().tellSelection());
  expect(f.named(t("mobileDocumentInput.bold"))).toEqual([]);
  await act(async () => f.type("**as typed**"));
  await f.press(f.named(t("comments.send"))[0]!);
  expect(f.queue).toHaveBeenCalledExactlyOnceWith("item", "", expect.anything(), { type: "comment.create", body: "**as typed**" });
});

const mine = (body: string, format?: string, files?: object[]) => {
  const [comment] = thread("mine").comments;
  return thread("mine", { comments: [{ ...comment, body, format, files, authorId: "ada", authorName: "Ada", target: { fields: { body: {} } } }] });
};
async function change(f: Awaited<ReturnType<typeof mount>>) {
  await f.press(f.all().find(({ props }) => String(props.accessibilityLabel).startsWith(t("mobileDiscussion.commentOptions", { comment: "" })) && props.onPress)!);
  await act(async () => ui.options.mock.lastCall![1](0));
}

it("puts the caret in a field that had no view yet when it opened", async () => {
  const f = await mount();
  ui.focus.mockImplementationOnce(() => {
    throw new Error("Unable to find the 'DocumentInputView' view");
  });
  await f.press(f.named(t("mobileDiscussion.startThread"))[0]!);
  expect(ui.focus).toHaveBeenCalledOnce();
  await act(async () => f.field().tell({ type: "height", offset: 40 }));
  expect(ui.focus).toHaveBeenCalledTimes(2);
  await act(async () => f.field().tell({ type: "height", offset: 60 }));
  expect(ui.focus).toHaveBeenCalledTimes(2);
});

it("changes a comment with formatting as it looks, and a plain one stays plain", async () => {
  const f = await mount({ more: [mine(`**Ask** <@luca> [@](/page/${PLANS})`, "markdown")] });
  await change(f);
  expect(ui.focus).toHaveBeenCalledOnce();
  expect(f.written()).toEqual(["Ask @Luca Plans"]);
  // Saved as it was, nothing is sent: it would be called "edited".
  await f.press(f.named(t("common.save"))[0]!);
  expect(f.queue).not.toHaveBeenCalled();
  expect(f.named(t("common.save"))).toEqual([]);
  await change(f);
  await act(async () => f.type("!"));
  await f.press(f.named(t("common.save"))[0]!);
  const before = `**Ask** <@luca> [@](/page/${PLANS})`;
  expect(f.queue).toHaveBeenCalledExactlyOnceWith("item", "mine", expect.anything(), {
    type: "comment.edit", threadId: "mine", commentId: "mine-1", body: before + "!", format: "markdown", expectedBody: before,
  });
  await f.hide();

  const plain = await mount({ more: [mine("2 * 3 * 4 <@luca>")] });
  await change(plain);
  expect(plain.written()).toEqual(["2 * 3 * 4 @Luca"]);
  await act(async () => plain.type(" = 24"));
  await plain.press(plain.named(t("common.save"))[0]!);
  expect(plain.queue).toHaveBeenCalledExactlyOnceWith("item", "mine", expect.anything(), expect.objectContaining({ body: "2 * 3 * 4 <@luca> = 24", format: "plain" }));
});

it("keeps what is typed while a comment is being kept, and saves it over the one that was sent", async () => {
  const f = await mount({ more: [mine("Tiles")] });
  const held = () => {
    let done!: () => void;
    f.queue.mockImplementationOnce(() => new Promise((resolve) => (done = () => resolve("id"))));
    return () => act(async () => done());
  };
  await f.press(f.named(t("mobileDiscussion.replyTo", { name: "Luca" }))[0]!);
  await act(async () => f.type("On it"));
  let done = held();
  await f.press(f.named(t("comments.send"))[0]!);
  await act(async () => f.type(", today"));
  await done();
  expect(f.written()).toEqual(["On it, today"]);
  await f.press(f.named(t("comments.send"))[0]!);
  expect(f.queue.mock.calls.map((call: unknown[]) => (call[3] as { body: string }).body)).toEqual(["On it", "On it, today"]);
  expect(f.written()).toEqual([""]);

  f.queue.mockClear();
  await change(f);
  await act(async () => f.type(" and"));
  done = held();
  await f.press(f.named(t("common.save"))[0]!);
  await act(async () => f.type(" slates"));
  await done();
  expect(f.written()).toEqual(["Tiles and slates"]);
  await f.press(f.named(t("common.save"))[0]!);
  expect(f.queue.mock.calls.map((call: unknown[]) => call[3])).toEqual([
    expect.objectContaining({ type: "comment.edit", body: "Tiles and", expectedBody: "Tiles" }),
    // Over one's own change: over the older one it would be held as somebody else's.
    expect.objectContaining({ type: "comment.edit", body: "Tiles and slates", expectedBody: "Tiles and" }),
  ]);
  expect(f.named(t("common.save"))).toEqual([]);
});

it.each([true, false])("has a half-written new comment there again when the comments are opened again (on the page: %s)", async (inline) => {
  const f = await mount({ inline });
  await f.press(f.named(t("mobileDiscussion.startThread"))[0]!);
  await act(async () => f.type("Half"));
  await f.hide();
  await f.show();
  expect(f.written()).toEqual(["Half"]);
  await f.press(f.named(t("comments.send"))[0]!);
  expect(f.queue).toHaveBeenCalledExactlyOnceWith("item", expect.any(String), expect.anything(), { type: "comment.create", body: "Half" });
});

it("offers people but for oneself, and pages, at an @, and says when an address is no good or a comment is too long", async () => {
  const f = await mount();
  await f.press(f.named(t("mobileDiscussion.startThread"))[0]!);
  const mention = { id: 1, query: "", x: 10, top: 8, height: 20, bottom: 300 };
  await act(async () => f.field().tell({ type: "mention", mention }));
  const labels = () => f.all().flatMap(({ props }) => (props.onPress && props.accessibilityState && "selected" in props.accessibilityState && /, /.test(props.accessibilityLabel) ? [props.accessibilityLabel] : []));
  await vi.waitFor(() => act(async () => expect(labels()).toEqual([`Luca, ${t("type.person")}`, `Plans, ${t("gallery.page")}`])));
  await act(async () => f.field().tell({ type: "mention" }));
  await act(async () => f.field().tell({ type: "refused", reason: "invalid-text" }));
  expect(f.all().some(({ text }) => text === t("link.invalid"))).toBe(true);
  const { caret } = f.field();
  await act(async () => void f.field().ask({ type: "insert", at: caret.from, text: "a".repeat(9_999) }));
  await act(async () => f.type("bb"));
  await f.press(f.named(t("comments.send"))[0]!);
  expect(f.all().some(({ text }) => text === t("mobileDiscussion.tooLong"))).toBe(true);
  expect(f.queue).not.toHaveBeenCalled();
  expect(f.written()[0]).toHaveLength(10_001);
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
  await act(async () => f.type("Half a"));
  await f.hide();
  expect(f.input()).toBeUndefined();
  ui.focus.mockClear();
  await f.show();
  expect(f.written()).toEqual(["Half a"]);
  // It waits to be touched: no keyboard comes up unasked.
  expect(ui.focus).not.toHaveBeenCalled();
});

it("beside the page goes to a comment that was asked for on the page, also to a resolved one, and can answer it", async () => {
  const f = await mount({ inline: false, more: [thread("done", { resolvedAt: "2026-12-11T10:00:00Z" })] });
  const shown = () => f.all().filter(({ text, kind }) => kind === "Text" && text.startsWith("About")).map(({ text }) => text);
  expect(shown()).toEqual(["About roof", "About page"]);
  await act(async () => askForThread("item", "page"));
  expect(ui.scrollToIndex).toHaveBeenLastCalledWith({ index: 1, viewPosition: 0 });
  await act(async () => f.type("Half an answer"));
  await act(async () => askForThread("item", "done"));
  expect(shown()).toEqual(["About roof", "About page", "About done"]);
  expect(ui.scrollToIndex).toHaveBeenLastCalledWith({ index: 2, viewPosition: 0 });
  expect(f.written()).toEqual([""]);
  // The same one again, and what was written for it is there.
  await act(async () => askForThread("item", "page"));
  expect(ui.scrollToIndex).toHaveBeenCalledTimes(3);
  expect(f.written()).toEqual(["Half an answer"]);
});

it("beside the page goes there when it is only opened by that", async () => {
  askForThread("item", "page");
  await mount({ inline: false });
  await vi.waitFor(() => expect(ui.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 1, viewPosition: 0 }));
});

it("asks the page to keep the field in sight while it is written in, as it opens and with each letter", async () => {
  const f = await mount();
  await f.press(f.named(t("mobileDiscussion.replyTo", { name: "Luca" }))[0]!);
  expect(f.page.keepInSight).not.toHaveBeenCalled();
  await act(async () => f.field().tellSelection());
  expect(f.page.keepInSight).toHaveBeenCalledOnce();
  await act(async () => f.type("On it"));
  expect(f.page.keepInSight.mock.calls.length).toBeGreaterThan(5);
  // Left, it may be scrolled away.
  f.page.keepInSight.mockClear();
  await act(async () => f.field().tellSelection(false));
  await act(async () => f.field().tell({ type: "height", offset: 60 }));
  expect([f.page.letGo.mock.calls.length, f.page.keepInSight.mock.calls.length]).toEqual([1, 0]);
  await f.press(f.named(t("common.cancel"))[0]!);
  expect(f.page.letGo).toHaveBeenCalledTimes(2);
});

it.each([true, false])("goes to a thread somebody just started, which stands behind the older ones (on the page: %s)", async (inline) => {
  const f = await mount({ inline });
  ui.scrollToIndex.mockClear();
  f.queue.mockResolvedValueOnce("page");
  await f.press(f.named(t("mobileDiscussion.startThread"))[0]!);
  await act(async () => f.type("New"));
  await f.press(f.named(t("comments.send"))[0]!);
  if (inline) expect(f.page.show).toHaveBeenCalledOnce();
  else expect(ui.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 1, viewPosition: 0 });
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

const fileOf = (number: number, filename = `roof-${number}.jpg`, mimeType = "image/jpeg") => {
  const id = `0b4f1c1e-0000-8000-8000-${String(number).padStart(12, "0")}`;
  return { id, filename, mimeType, size: 4_000, width: 800, height: 600, url: `/api/comments/files/${id}` };
};
const signOf = ({ id }: { id: string }) => `![@](/api/comments/files/${id})`;
const many = (count: number) => Array.from({ length: count }, (_, index) => fileOf(index + 1));
type Mounted = Awaited<ReturnType<typeof mount>>;
const menu = (f: Mounted) => f.all().find(({ kind, props }) => kind === "Menu" && props.label === t("comments.addFile"));
const pick = (f: Mounted, id: string) => act(async () => menu(f)!.props.onMenuAction({ nativeEvent: { id } }));
async function answer(f: Mounted) {
  await f.press(f.named(t("mobileDiscussion.replyTo", { name: "Luca" }))[0]!);
  await act(async () => f.field().tellSelection());
}

it.each([true, false])("puts a picture where the caret is, shows it under the field, and sends it with the comment (online: %s)", async (online) => {
  ui.files = { kept: async () => ({ path: "/kept/roof 1.jpg", mediaType: "image/jpeg" }), picture: async () => ({ path: "/kept/roof 1.jpg", mediaType: "image/jpeg" }) };
  const f = await mount({ online });
  await answer(f);
  await act(async () => f.type("See this"));
  const photo = fileOf(1);
  ui.add.mockResolvedValueOnce({ kept: [photo] });
  expect(JSON.parse(menu(f)!.props.menu).map(({ id }: { id: string }) => id)).toEqual(["photos", "camera", "files"]);
  await pick(f, "photos");
  expect(ui.add).toHaveBeenCalledExactlyOnceWith(identity, "item", "photos", 10);
  await act(async () => f.type("!"));
  expect(f.written()).toEqual(["See this📎 roof-1.jpg!"]);
  await vi.waitFor(() => expect(f.all().find(({ kind, props }) => kind === "Image" && props.accessibilityLabel === "roof-1.jpg")?.props.source).toEqual({ uri: "file:///kept/roof%201.jpg" }));
  await f.press(f.named(t("comments.send"))[0]!);
  expect(f.queue).toHaveBeenCalledExactlyOnceWith("item", "roof", expect.anything(), {
    type: "comment.reply",
    body: `See this${signOf(photo)}!`,
    format: "markdown",
    files: [photo.id],
  });
});

it("sends a comment that is only a picture, and drops the files that were taken out of it again", async () => {
  const f = await mount();
  await answer(f);
  const [first, second] = [fileOf(1), fileOf(2, "plan.pdf", "application/pdf")];
  ui.add.mockResolvedValueOnce({ kept: [first, second] });
  await pick(f, "files");
  await f.press(f.named(t("comments.removeFile", { name: "plan.pdf" }))[0]!);
  expect(f.written()).toEqual(["📎 roof-1.jpg"]);
  expect(ui.forget).not.toHaveBeenCalled();
  await f.press(f.named(t("comments.send"))[0]!);
  expect(f.queue.mock.lastCall).toMatchObject(["item", "roof", {}, { body: signOf(first), files: [first.id] }]);
  // The one that was sent belongs to its comment by now.
  expect(ui.forget).toHaveBeenCalledExactlyOnceWith(identity, [first.id, second.id]);
});

it("sends a file that is still being copied with its comment, also when its thread was left in the meantime", async () => {
  const f = await mount();
  const copying = () => {
    let done!: (result: unknown) => void;
    ui.add.mockImplementationOnce(() => new Promise((resolve) => (done = resolve)));
    return (result: unknown) => act(async () => done(result));
  };
  const replies = () => f.named(t("mobileDiscussion.replyTo", { name: "Luca" }));
  const says = (key: Parameters<typeof t>[0]) => f.all().some(({ text, kind }) => kind === "Text" && text === t(key));
  await answer(f);
  await act(async () => f.type("See this"));
  let done = copying();
  await pick(f, "files");
  await f.press(replies().at(-1)!);
  expect(says("comments.addingFile")).toBe(false);
  await f.press(replies()[0]!);
  expect(f.written()).toEqual(["See this"]);
  expect(says("comments.addingFile")).toBe(true);
  expect(f.named(t("comments.send"))).toEqual([]);
  // Nor with Return on a keyboard.
  await act(async () => f.field().tell({ type: "submit" }));
  expect(f.queue).not.toHaveBeenCalled();
  await done({ kept: [fileOf(1)] });
  expect(says("comments.addingFile")).toBe(false);
  await f.press(f.named(t("comments.send"))[0]!);
  expect(f.queue.mock.lastCall![3]).toMatchObject({ body: `See this${signOf(fileOf(1))}`, files: [fileOf(1).id] });

  // One that fails is told of when its thread is there again.
  await act(async () => f.type("Again"));
  done = copying();
  await pick(f, "files");
  await f.press(replies().at(-1)!);
  await done({ error: "disk_full" });
  expect(says("mobileDatabase.fileDiskFull")).toBe(false);
  await f.press(replies()[0]!);
  expect(says("mobileDatabase.fileDiskFull")).toBe(true);
  expect(f.named(t("comments.send"))).toHaveLength(1);
});

it("keeps what is typed while a comment with a picture is being kept, without the picture, which went with it", async () => {
  const f = await mount();
  await answer(f);
  ui.add.mockResolvedValueOnce({ kept: [fileOf(1)] });
  await pick(f, "photos");
  let kept!: () => void;
  f.queue.mockImplementationOnce(() => new Promise((resolve) => (kept = () => resolve("id"))));
  await f.press(f.named(t("comments.send"))[0]!);
  await act(async () => f.type("and more"));
  await act(async () => kept());
  expect(f.written()).toEqual(["and more"]);
  await f.press(f.named(t("comments.send"))[0]!);
  expect(f.queue.mock.calls.map((call) => call[3])).toEqual([
    expect.objectContaining({ body: signOf(fileOf(1)), files: [fileOf(1).id] }),
    { type: "comment.reply", body: "and more" },
  ]);
});

it("takes pasted and dropped files, up to ten in a comment, and says what it left out", async () => {
  const f = await mount();
  await answer(f);
  const dropped = (count: number) => many(count).map(({ filename }) => ({ path: `/drop/${filename}`, filename, contentType: "image/jpeg" }));
  ui.pasted.mockResolvedValueOnce({ files: dropped(1), failed: 0 });
  ui.add.mockResolvedValueOnce({ kept: many(1) });
  await act(async () => f.field().tell({ type: "pasteFiles" }));
  expect(ui.add).toHaveBeenLastCalledWith(identity, "item", dropped(1), 10);
  ui.add.mockResolvedValueOnce({ kept: many(10).slice(1) });
  await act(async () => f.all().find(({ kind }) => kind === "Drop")!.props.onFiles({ nativeEvent: { files: dropped(12), failed: 0 } }));
  expect(ui.add.mock.lastCall![2]).toHaveLength(9);
  const full = t("comments.filesMax", { max: 10 });
  expect(f.all().some(({ text }) => text === full)).toBe(true);
  await pick(f, "photos");
  expect(ui.add).toHaveBeenCalledTimes(2);
});

it.each([
  ["too_large", "mobileDatabase.fileTooLargeToKeep"],
  ["disk_full", "mobileDatabase.fileDiskFull"],
  ["camera", "mobilePageFiles.cameraUnavailable"],
] as const)("says why a file could not be added: %s", async (error, message) => {
  const f = await mount();
  await answer(f);
  ui.add.mockResolvedValueOnce({ error });
  await pick(f, "camera");
  expect(f.all().some(({ text }) => text === t(message))).toBe(true);
  expect(f.written()).toEqual([""]);
});

it("offers no camera where there is none, and no files where the server takes none from an iPad", async () => {
  ui.camera = false;
  const f = await mount();
  await answer(f);
  expect(JSON.parse(menu(f)!.props.menu).map(({ id }: { id: string }) => id)).toEqual(["photos", "files"]);
  await f.hide();
  const old = await mount({ attach: false });
  await answer(old);
  expect(old.named(t("mobileDocumentInput.bold"))).toHaveLength(1);
  expect(menu(old)).toBeUndefined();
  await act(async () => old.type("a"));
  await old.press(old.named(t("comments.send"))[0]!);
  expect(old.queue.mock.lastCall![3]).toEqual({ type: "comment.reply", body: "a" });
});

it("changes a comment with files: those without a place come after its text, and one can be taken out", async () => {
  const [placed, loose] = [fileOf(1), fileOf(2)];
  const f = await mount({ more: [mine(`Look ${signOf(placed)}`, "markdown", [placed, loose])] });
  await change(f);
  expect(f.written()).toEqual(["Look 📎 roof-1.jpg", "📎 roof-2.jpg"]);
  await f.press(f.named(t("common.save"))[0]!);
  expect(f.queue).not.toHaveBeenCalled();
  await change(f);
  await f.press(f.named(t("comments.removeFile", { name: "roof-1.jpg" }))[0]!);
  await f.press(f.named(t("common.save"))[0]!);
  expect(f.queue.mock.lastCall![3]).toMatchObject({ type: "comment.edit", body: `Look\n${signOf(loose)}`, format: "markdown", files: [loose.id] });
});

it("leaves the files of a changed comment alone where the server takes none from an iPad", async () => {
  const f = await mount({ attach: false, more: [mine("Look", "markdown", [fileOf(1)])] });
  await change(f);
  expect(f.written()).toEqual(["Look"]);
  await act(async () => f.type("!"));
  await f.press(f.named(t("common.save"))[0]!);
  expect(f.queue.mock.lastCall![3]).toEqual({ type: "comment.edit", threadId: "mine", commentId: "mine-1", body: "Look!", format: "plain", expectedBody: "Look" });
});
