import { createRequire } from "node:module";
import { act, useId, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FoundItem } from "../../../src/database/model";
import type { ItemSearch } from "../../../src/document/edit/items";
import type { MentionAccount } from "../../../src/document/edit/MentionList";
import type { MentionDirectory, MentionPages } from "../../../src/document/edit/mentions";
import type { InputEvent, MentionQuery } from "../../../src/document/input/protocol";

/**
 * The "@" list of the editor, with a stand-in for the native text view: what it shows as the person types on, choosing by
 * touch and with the keys the view passes on, what VoiceOver reads, and when it closes. Native views are recorded.
 */

type Node = { kind: string; children?: ReactNode; [prop: string]: unknown };
const ui = vi.hoisted(() => ({ nodes: new Map<string, Node>(), announce: vi.fn(), scrollTo: vi.fn() }));

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { useImperativeHandle } = await import("react");
  const drawn = (kind: string) => (props: { children?: ReactNode }) => {
    const id = useId();
    useLayoutEffect(() => {
      ui.nodes.set(id, { kind, ...props });
      return () => void ui.nodes.delete(id);
    }, [id, props]);
    return kind === "text" ? null : props.children;
  };
  const Scroll = drawn("scroll");
  return {
    View: drawn("view"),
    ScrollView: ({ ref, ...props }: { ref?: never; children?: ReactNode }) => {
      useImperativeHandle(ref, () => ({ scrollTo: ui.scrollTo }) as never);
      return <Scroll {...props} />;
    },
    Text: drawn("text"),
    Pressable: drawn("button"),
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 1 },
    AccessibilityInfo: { announceForAccessibility: ui.announce },
  };
});
vi.mock("../../../modules/shell", () => ({ NativeShellSymbol: () => null }));
// Like the app's own `t`, the same function on every rendering.
const { account } = vi.hoisted(() => ({
  account: { t: (key: string, values?: { count?: number }) => (values?.count === undefined ? key : `${key} ${values.count}`), scheme: "light", locale: "en" },
}));
vi.mock("../../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => account }));
vi.mock("../../../src/document/read/Prose", () => ({ typeStyle: () => ({}) }));

const { listPlace, MentionList, useMentionList } = await import("../../../src/document/edit/MentionList");
const { createRoot } = createRequire(new URL("../../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};

const recorded = (kind: string) => [...ui.nodes.values()].filter((node) => node.kind === kind);
type Button = Node & { accessibilityLabel: string; accessibilityState: { selected: boolean }; onPress(): void };
const buttons = () => recorded("button") as Button[];
/** What VoiceOver reads of the list, the entry the keys are on marked with a star. */
const read = () => buttons().map(({ accessibilityLabel, accessibilityState }) => `${accessibilityState.selected ? "*" : ""}${accessibilityLabel}`);

const ann: MentionDirectory = {
  users: [
    { id: "u1", name: "Ann Example" },
    { id: "u2", name: "Bo Stone" },
  ],
  groups: [{ id: "g1", name: "Choir" }],
};
const pages: MentionPages = new Map([
  ["here", { title: "This page" }],
  ["plans", { title: "Plans" }],
]);
const input = { setListOpen: vi.fn(async (_open: boolean) => undefined), insertInline: vi.fn(async (_id: number, _inline: string) => undefined) };
const people = vi.fn<MentionAccount["people"]>();
// The editor hands the same objects over on every rendering.
const inputRef = { current: input } as never;
const items = { named: vi.fn<ItemSearch["named"]>(), keyed: vi.fn<ItemSearch["keyed"]>() };
const itemsFor = vi.fn(() => items);
const mentions: MentionAccount = { userId: "me", newId: () => "new", people, items: itemsFor };
let root: ReturnType<typeof createRoot>;
let hook: ReturnType<typeof useMentionList>;

function Host({ pageId, known }: { pageId: string; known: MentionPages }) {
  hook = useMentionList({ input: inputRef, pageId, account: mentions, pages: known });
  return hook.list ? <MentionList {...hook.list} view={{ width: 700, height: 900 }} pages={known} /> : null;
}
const render = (pageId = "here", known = pages) => act(async () => root.render(<Host pageId={pageId} known={known} />));
const tell = async (event: InputEvent) => {
  let taken = false;
  await act(async () => {
    taken = hook.receive(event);
  });
  return taken;
};
const at = { x: 40, top: 100, height: 20, bottom: 900 };
/** The person typed: the word after the "@" is this now. */
const typed = (query: string, id = 1) => tell({ type: "mention", mention: { id, query, ...at } });
const key = (key: "up" | "down" | "choose" | "close") => tell({ type: "listKey", key });

beforeEach(async () => {
  ui.nodes.clear();
  vi.clearAllMocks();
  people.mockReset().mockImplementation(async () => ann);
  items.named.mockReset().mockResolvedValue([]);
  items.keyed.mockReset().mockResolvedValue([]);
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument: document,
    namespaceURI: "http://www.w3.org/1999/xhtml",
    addEventListener() {},
    textContent: "",
  });
  await render();
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const EVERYTHING = ["*Ann Example, type.person", "Bo Stone, type.person", "Choir, group.badge", "Plans, gallery.page", "Today, date.hint"];

describe("choosing", () => {
  it("offers people, groups, pages and dates with a label for each, and narrows as the person types on", async () => {
    expect(await typed("")).toBe(true);
    expect(read()).toEqual(EVERYTHING);
    expect(buttons().every(({ accessibilityRole }) => accessibilityRole === "button")).toBe(true);
    expect(recorded("view").map(({ accessibilityLabel }) => accessibilityLabel)).toEqual(["mobileDocumentEditor.mentions"]);
    await typed("pl");
    expect(read()).toEqual(["*Ann Example, type.person", "Plans, gallery.page"]);
    await typed("remind tomorrow");
    expect(read()).toEqual(["*Tomorrow, date.remindHint"]);
  });

  it("by touch: the choice goes to the text view for the @ it was made for, and the list closes", async () => {
    await typed("o", 7);
    await act(async () => buttons()[1]!.onPress());
    expect(input.insertInline.mock.calls).toEqual([
      [7, JSON.stringify({ name: "userMention", attrs: { id: "new", userId: null, groupId: "g1", name: "Choir", by: "me" } })],
    ]);
    expect(read()).toEqual([]);
    expect(input.setListOpen).toHaveBeenLastCalledWith(false);
  });

  it("with the arrow keys, round at both ends, and Return", async () => {
    await typed("");
    await key("down");
    await key("down");
    expect(read().findIndex((label) => label.startsWith("*"))).toBe(2);
    await key("up");
    expect(read()[1]).toBe("*Bo Stone, type.person");
    await key("up");
    await key("up");
    expect(read().at(-1)).toBe("*Today, date.hint");
    await key("down");
    expect(read()).toEqual(EVERYTHING);
    await key("down");
    expect(await key("choose")).toBe(true);
    expect(JSON.parse(input.insertInline.mock.calls[0]![1])).toMatchObject({ name: "userMention", attrs: { userId: "u2" } });
    expect(read()).toEqual([]);
  });

  it("the keys start at the first entry again once the word is another", async () => {
    await typed("");
    await key("down");
    await typed("o");
    expect(read()[0]).toBe("*Bo Stone, type.person");
    expect(read().filter((label) => label.startsWith("*"))).toHaveLength(1);
  });
});

it("VoiceOver hears how much there is and what comes first, and each entry the keys reach", async () => {
  await typed("");
  expect(ui.announce).toHaveBeenLastCalledWith("mobileDocumentEditor.mentions.count 5. Ann Example, type.person");
  await key("down");
  expect(ui.announce).toHaveBeenLastCalledWith("Bo Stone, type.person");
  await typed("ch");
  expect(ui.announce).toHaveBeenLastCalledWith("mobileDocumentEditor.mentions.count 1. Choir, group.badge");
});

describe("closing", () => {
  const closed = () => {
    expect(recorded("view")).toEqual([]);
    expect(input.setListOpen).toHaveBeenLastCalledWith(false);
  };

  it("with Escape or VoiceOver's two-finger scrub, and typing on does not open it again; the next @ does", async () => {
    await typed("a");
    expect(input.setListOpen).toHaveBeenLastCalledWith(true);
    await key("close");
    closed();
    await typed("an");
    closed();
    await typed("", 2);
    expect(read()).toEqual(EVERYTHING);
    expect(input.setListOpen).toHaveBeenLastCalledWith(true);
    await act(async () => (recorded("view")[0] as Node & { onAccessibilityEscape(): void }).onAccessibilityEscape());
    closed();
  });

  it("when the text view says that no word stands there any more", async () => {
    await typed("a");
    await tell({ type: "mention" });
    expect(recorded("view")).toEqual([]);
  });

  it("with a space right after the @, or after a word nothing is called", async () => {
    await typed("");
    await typed(" ");
    closed();
    await typed("ann", 2);
    await typed("ann ", 2);
    await typed("ann ex", 2);
    expect(read()).toEqual(["*Ann Example, type.person"]);
    await typed("zzz", 3);
    // Return and the arrow keys are the text's while there is nothing to choose.
    expect(input.setListOpen).toHaveBeenLastCalledWith(false);
    expect(recorded("text").map(({ children }) => children)).toEqual(["search.noResults"]);
    await typed("zzz ", 3);
    closed();
    await typed("ann", 3);
    closed();
  });
});

describe("the people and groups", () => {
  it("are asked for with each @, for the page; those read last stay until then, and when that fails", async () => {
    await typed("");
    expect(people.mock.calls).toEqual([["here"]]);
    await typed("a");
    expect(people).toHaveBeenCalledTimes(1);
    people.mockRejectedValueOnce(new Error("offline"));
    await typed("", 2);
    expect(people).toHaveBeenCalledTimes(2);
    expect(read()).toEqual(EVERYTHING);
  });

  it("are left out where they were never read, as offline: pages and dates are there", async () => {
    people.mockRejectedValue(new Error("offline"));
    await typed("");
    expect(read()).toEqual(["*Plans, gallery.page", "Today, date.hint"]);
    await typed("ann");
    expect(recorded("text").map(({ children }) => children)).toEqual(["search.noResults"]);
  });

  it("of one page are not offered on another, where they may not see what is written", async () => {
    await typed("");
    people.mockRejectedValue(new Error("offline"));
    await render("plans");
    expect(read().some((label) => label.includes("type.person"))).toBe(false);
  });

  it("do not make the list say that nothing is found, or close it, while they are read", async () => {
    let answer = (_: MentionDirectory) => {};
    people.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await typed("ann ex");
    expect(recorded("view")).toEqual([]);
    await act(async () => answer(ann));
    expect(read()).toEqual(["*Ann Example, type.person"]);
  });
});

it("knows a refusal of the choice just made from that of a later edit", async () => {
  const edits = (type: "insertInline" | "undo"): InputEvent => ({ type: "edits", revision: 1, edits: [{ sequence: 1, edit: { type } as never }] });
  expect(hook.refused()).toBe(false);
  await typed("a");
  await key("choose");
  expect(await tell(edits("insertInline"))).toBe(false);
  expect(hook.refused()).toBe(true);
  expect(hook.refused()).toBe(false);
  await typed("a", 2);
  await key("choose");
  await tell(edits("undo"));
  expect(hook.refused()).toBe(false);
});

const row = (id: string, title: string, key?: string, database = "Work"): FoundItem => ({
  id,
  title,
  databaseId: database,
  database,
  icon: null,
  pageType: "document",
  ...(key && { item: { key } }),
});

describe("the database rows", () => {
  it("are looked for with what was typed, in one search for each @, and go in as a link to their page", async () => {
    items.named.mockImplementation(async (text) => (text === "log" ? [row("r1", "Fix login", "WEB-12")] : []));
    await typed("lo");
    await typed("log");
    expect(itemsFor).toHaveBeenCalledTimes(1);
    expect(read()).toEqual(["*Fix login, WEB 12, Work"]);
    await key("choose");
    expect(input.insertInline.mock.calls).toEqual([[1, JSON.stringify({ name: "pageLink", attrs: { pageId: "r1" } })]]);
    await typed("lo", 2);
    expect(itemsFor).toHaveBeenCalledTimes(2);
  });

  it("while they are looked for, those that still match stay and nothing is said to be missing; a late answer is dropped", async () => {
    const answers = new Map<string, (rows: FoundItem[]) => void>();
    items.named.mockImplementation((text) => new Promise((resolve) => answers.set(text, resolve)));
    const answer = (text: string, rows: FoundItem[]) => act(async () => answers.get(text)!(rows));
    await typed("fix");
    expect(recorded("view")).toEqual([]);
    await answer("fix", [row("r1", "Fix login"), row("r2", "Fix the menu")]);
    expect(read()).toHaveLength(2);
    await typed("fix l");
    await typed("fix lo");
    expect(read()).toEqual(["*Fix login, Work"]);
    await answer("fix lo", []);
    await answer("fix l", [row("r1", "Fix login")]);
    expect(recorded("view")).toHaveLength(0);
    // A search that fails finds nothing.
    items.named.mockRejectedValue(new Error("closed"));
    await typed("zzz", 2);
    expect(recorded("text").map(({ children }) => children)).toEqual(["search.noResults"]);
  });
});

describe("a key in the text", () => {
  const atKey = (query: string, id = 1) => tell({ type: "mention", mention: { id, query, key: true, ...at } });
  const edits = (type: "insert" | "undo" | "delete"): InputEvent => ({ type: "edits", revision: 1, edits: [{ sequence: 1, edit: { type } as never }] });

  it("is offered as the item it names, by touch: the arrow keys and Return stay the text's", async () => {
    items.keyed.mockImplementation(async (key) => (key === "WEB-12" ? [row("r1", "Fix login", "WEB-12"), row("r9", "Other", "WEB-12", "Home")] : []));
    await atKey("WEB-1");
    expect(recorded("view")).toEqual([]);
    await atKey("WEB-12");
    expect(read()).toEqual(["*Fix login, WEB 12, Work", "Other, WEB 12, Home"]);
    expect(input.setListOpen).not.toHaveBeenCalled();
    expect(people).not.toHaveBeenCalled();
    await act(async () => buttons()[0]!.onPress());
    expect(input.insertInline.mock.calls).toEqual([[1, JSON.stringify({ name: "pageLink", attrs: { pageId: "r1" } })]]);
    expect(recorded("view")).toEqual([]);
  });

  it("that names nothing here, or this page itself, is not spoken of", async () => {
    items.keyed.mockResolvedValue([row("here", "This page", "WEB-3")]);
    await atKey("WEB-3");
    items.keyed.mockResolvedValue([]);
    await atKey("WEB-4", 2);
    expect(recorded("view")).toEqual([]);
    expect(recorded("text")).toEqual([]);
    expect(ui.announce).not.toHaveBeenCalled();
  });

  it("that was a link and is text again is not offered at once, but when the person comes back to it", async () => {
    items.keyed.mockResolvedValue([row("r1", "Fix login", "WEB-12")]);
    for (const [index, back] of (["undo", "delete"] as const).entries()) {
      const id = index * 10;
      await atKey("WEB-12", id);
      await act(async () => buttons()[0]!.onPress());
      await tell({ type: "mention" });
      await tell(edits(back));
      await atKey("WEB-12", id + 1);
      expect(read()).toEqual([]);
      await tell({ type: "mention" });
      await atKey("WEB-12", id + 2);
      expect(read()).toHaveLength(1);
    }
  });
});

describe("where it stands", () => {
  const view = { width: 700, height: 900 };
  const query = (given: Partial<MentionQuery>): MentionQuery => ({ id: 1, query: "", ...at, ...given });

  it("below the line, inside the view and above the keyboard", () => {
    expect(listPlace(query({}), view)).toEqual({ width: 320, left: 40, top: 126, maxHeight: 320 });
    expect(listPlace(query({ x: 600 }), view)).toMatchObject({ left: 380 });
    expect(listPlace(query({ top: 100, bottom: 400 }), view)).toMatchObject({ top: 126, maxHeight: 268 });
    expect(listPlace(query({ x: 10 }), { width: 250, height: 900 })).toMatchObject({ width: 250, left: 0 });
  });

  it("above the line where there is more room", () => {
    expect(listPlace(query({ top: 500, bottom: 560 }), view)).toEqual({ width: 320, left: 40, bottom: 406, maxHeight: 320 });
    // The small view of a comment: over what is above it, or under it where that is more.
    expect(listPlace(query({ x: 10, top: 40, height: 44, bottom: 90 }), { width: 300, height: 90, above: 400, below: 20 })).toEqual({ width: 300, left: 0, bottom: 56, maxHeight: 320 });
    expect(listPlace(query({ x: 10, top: 40, height: 44, bottom: 90 }), { width: 300, height: 90, above: 0, below: 300 })).toMatchObject({ top: 90, maxHeight: 294 });
    expect(listPlace(query({ top: 200, bottom: 260 }), view)).toEqual({ width: 320, left: 40, bottom: 706, maxHeight: 188 });
  });
});
