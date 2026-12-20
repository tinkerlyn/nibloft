import { createRequire } from "node:module";
import { act, useReducer, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findReducer, initialFind, type FindAction, type FindState } from "../../src/ink/navigation/find";
import { outlineRows, type NativeOutlineNode, type OutlineRow } from "../../src/ink/navigation/outline";

type Props = Record<string, unknown> & { children?: ReactNode };
const ui = vi.hoisted(() => ({
  actions: [] as Props[],
  texts: [] as Props[],
  fields: [] as Props[],
  pressables: [] as Props[],
  sheets: [] as Props[],
  announcements: [] as string[],
  outline: vi.fn<(file: string) => Promise<string>>(),
}));

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { forwardRef } = await import("react");
  return {
    StyleSheet: { create: (rules: object) => rules, hairlineWidth: 1 },
    useWindowDimensions: () => ({ fontScale: 1 }),
    AccessibilityInfo: { announceForAccessibility: (text: string) => ui.announcements.push(text) },
    View: ({ children }: Props) => children,
    Text: (props: Props) => (ui.texts.push(props), null),
    Pressable: (props: Props) => {
      ui.pressables.push(props);
      return typeof props.children === "function" ? null : props.children;
    },
    FlatList: forwardRef(({ data, renderItem }: { data: OutlineRow[]; renderItem(info: { item: OutlineRow }): ReactNode }, _ref) =>
      data.map((item) => <ItemWrap key={item.key}>{renderItem({ item })}</ItemWrap>),
    ),
  };
  function ItemWrap({ children }: { children: ReactNode }) {
    return children;
  }
});
vi.mock("../../modules/shell", () => ({
  NativeSearchField: (props: Props) => (ui.fields.push(props), null),
  NativeShellSymbol: () => null,
}));
vi.mock("../../modules/study-ink", () => ({ studyInk: { pdfOutline: ui.outline } }));
vi.mock("../../src/design/PageAction", () => ({ PageAction: (props: Props) => (ui.actions.push(props), null) }));
vi.mock("../../src/design/Sheet", () => ({ Sheet: (props: Props) => (ui.sheets.push(props), props.children) }));

const { PdfFindBar, statusText } = await import("../../src/ink/navigation/PdfFindBar");
const { PdfOutlineSheet, rowValue } = await import("../../src/ink/navigation/PdfOutlineSheet");
const { usePdfNavigation, FIND_DEBOUNCE_MS } = await import("../../src/ink/navigation/usePdfNavigation");

const t = ((key: string, values?: Record<string, unknown>) => (values ? `${key} ${JSON.stringify(values)}` : key)) as never;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const list of [ui.actions, ui.texts, ui.fields, ui.pressables, ui.sheets, ui.announcements]) list.length = 0;
  ui.outline.mockReset();
  vi.useRealTimers();
});

function mount() {
  const doc = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
  const { createRoot } = requireWeb("react-dom/client") as { createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void } };
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: doc,
    addEventListener() {},
  });
  cleanups.push(() => act(async () => root.unmount()));
  return (node: ReactNode) => act(async () => root.render(node));
}

const action = (label: string) => ui.actions.findLast((props) => props.label === label)!;
const field = () => ui.fields.at(-1)!;

describe("find bar", () => {
  let dispatch: (action: FindAction) => void = () => {};
  function Bar({ initial }: { initial: FindState }) {
    const [state, send] = useReducer(findReducer, initial);
    dispatch = send;
    return <PdfFindBar state={state} dispatch={send} focusKey={0} scheme="light" t={t} />;
  }
  const event = (token: number, rest: object) => dispatch({ type: "native", event: { token, total: 0, done: false, capped: false, hasText: true, ...rest } });

  it("searches as typed, shows the count, and steps with Return, Shift-Return and the buttons", async () => {
    const render = mount();
    await render(<Bar initial={findReducer(initialFind, { type: "open" })} />);
    expect(field()).toMatchObject({ prompt: "reader.findPlaceholder", autoFocus: true, shiftReturnPrevious: true, value: "" });
    expect(action("reader.findNext").disabled).toBe(true);
    expect(action("reader.findPrevious").disabled).toBe(true);
    await act(async () => (field().onInput as (event: object) => void)({ nativeEvent: { text: "needle" } }));
    expect(field().value).toBe("needle");
    expect(ui.texts.at(-1)!.children).toBe("…");
    await act(async () => event(2, { total: 3, done: true, start: 1 }));
    const count = ui.texts.at(-1)!;
    expect(count.children).toBe("2 / 3");
    expect(count.accessibilityLabel).toBe('reader.findPosition {"index":2,"total":3}');
    expect(ui.announcements).toEqual(['reader.findPosition {"index":2,"total":3}']);
    expect(action("reader.findNext").disabled).toBe(false);
    const command = (name: string) => act(async () => (field().onCommand as (event: object) => void)({ nativeEvent: { command: name } }));
    await command("open");
    expect(ui.texts.at(-1)!.children).toBe("3 / 3");
    await command("open");
    expect(ui.texts.at(-1)!.children).toBe("1 / 3");
    await command("previous");
    expect(ui.texts.at(-1)!.children).toBe("3 / 3");
    await act(async () => (action("reader.findPrevious").onPress as () => void)());
    expect(ui.texts.at(-1)!.children).toBe("2 / 3");
    await act(async () => (action("reader.findNext").onPress as () => void)());
    expect(ui.texts.at(-1)!.children).toBe("3 / 3");
  });

  it("says no match, and that a scan has no searchable text", async () => {
    const render = mount();
    await render(<Bar initial={findReducer(initialFind, { type: "query", query: "zebra" })} />);
    await act(async () => event(1, { done: true }));
    expect(ui.texts.at(-1)!.children).toBe("reader.findNone");
    await render(<Bar key="scan" initial={findReducer(initialFind, { type: "query", query: "chapter" })} />);
    await act(async () => event(1, { done: true, hasText: false }));
    expect(ui.texts.at(-1)!.children).toBe("reader.findNoText");
    expect(ui.announcements).toEqual(["reader.findNone", "reader.findNoText"]);
  });

  it("closes from Escape and from its close button", async () => {
    const render = mount();
    const sent: FindAction[] = [];
    const state = findReducer(initialFind, { type: "open" });
    await render(<PdfFindBar state={state} dispatch={(action) => sent.push(action)} focusKey={3} scheme="dark" t={t} />);
    await act(async () => (field().onCommand as (event: object) => void)({ nativeEvent: { command: "close" } }));
    await act(async () => (action("common.close").onPress as () => void)());
    expect(sent).toEqual([{ type: "close" }, { type: "close" }]);
  });

  it("reads the capped count honestly", () => {
    expect(statusText({ kind: "matches", index: 0, total: 1000, capped: true, done: true }, t)).toBe(
      'reader.findPosition {"index":1,"total":1000}. reader.findMore {"count":1000}',
    );
    expect(statusText({ kind: "idle" }, t)).toBe("");
  });
});

const book: NativeOutlineNode[] = [
  { title: "Preface", page: 0, children: [] },
  { title: "Part One", page: 2, children: [{ title: "Chapter 1", page: 2, children: [{ title: "1.1 Basics", page: 3, children: [] }] }] },
  { title: "Website", page: null, children: [] },
];

describe("outline sheet", () => {
  const rows = outlineRows(book);
  const entry = (title: string) => ui.pressables.findLast((props) => props.accessibilityLabel === title);
  const disclosure = (title: string) =>
    ui.pressables.findLast((props) => typeof props.accessibilityLabel === "string" && props.accessibilityLabel.endsWith(`: ${title}`));

  it("lists the entries with their levels, marks the current section and goes there on a tap", async () => {
    const render = mount();
    const onGo = vi.fn();
    const onClose = vi.fn();
    await render(<PdfOutlineSheet rows={rows} current="1.0" scheme="light" t={t} onGo={onGo} onClose={onClose} />);
    expect(ui.sheets.at(-1)).toMatchObject({ title: "reader.outline", leading: "close", cancelLabel: "common.close" });
    expect(entry("Preface")!.accessibilityValue).toEqual({ text: 'reader.outlineLevel {"level":1}, reader.pageN {"page":1}' });
    const chapter = entry("Chapter 1")!;
    expect(chapter.accessibilityState).toEqual({ selected: true, disabled: false });
    expect(chapter.accessibilityValue).toEqual({ text: 'reader.outlineLevel {"level":2}, reader.pageN {"page":3}, reader.outlineCurrent' });
    expect(entry("1.1 Basics")).toBeUndefined();
    expect(entry("Website")!.disabled).toBe(true);
    (chapter.onPress as () => void)();
    expect(onGo).toHaveBeenCalledWith(rows[2]);
    (ui.sheets.at(-1)!.onCancel as () => void)();
    expect(onClose).toHaveBeenCalled();
  });

  it("opens and closes nested entries", async () => {
    const render = mount();
    await render(<PdfOutlineSheet rows={rows} current={null} scheme="light" t={t} onGo={vi.fn()} onClose={vi.fn()} />);
    expect(disclosure("Chapter 1")!.accessibilityState).toEqual({ expanded: false });
    expect(disclosure("Chapter 1")!.accessibilityLabel).toBe("reader.expand: Chapter 1");
    await act(async () => (disclosure("Chapter 1")!.onPress as () => void)());
    expect(entry("1.1 Basics")).toBeDefined();
    expect(disclosure("Chapter 1")!.accessibilityState).toEqual({ expanded: true });
    const part = disclosure("Part One")!;
    ui.pressables.length = 0;
    await act(async () => (part.onPress as () => void)());
    expect(entry("Chapter 1")).toBeUndefined();
  });

  it("names an entry's level, page and current state for VoiceOver", () => {
    expect(rowValue(rows[3]!, false, t)).toBe('reader.outlineLevel {"level":3}, reader.pageN {"page":4}');
    expect(rowValue(rows[4]!, true, t)).toBe('reader.outlineLevel {"level":1}, reader.outlineCurrent');
  });
});

describe("the File page's navigation state", () => {
  let navigation: ReturnType<typeof usePdfNavigation>;
  function Probe({ file }: { file: string | null }) {
    navigation = usePdfNavigation(file);
    return null;
  }

  it("reads the outline from the local file, follows the page on screen and goes to an entry", async () => {
    ui.outline.mockResolvedValue(JSON.stringify(book));
    const render = mount();
    await render(<Probe file="file:///book.pdf" />);
    expect(ui.outline).toHaveBeenCalledWith("file:///book.pdf");
    expect(navigation.rows.map((row) => row.title)).toEqual(["Preface", "Part One", "Chapter 1", "1.1 Basics", "Website"]);
    expect(navigation.current).toBe("0");
    await act(async () => (navigation.viewProps.onPage as (event: object) => void)({ nativeEvent: { page: 3 } }));
    expect(navigation.current).toBe("1.0.0");
    await act(async () => navigation.setOutlineOpen(true));
    await act(async () => void navigation.go(navigation.rows[2]!));
    expect(JSON.parse(navigation.viewProps.goTo!)).toEqual({ token: 1, page: 2 });
    expect(navigation.outlineOpen).toBe(false);
    await act(async () => void navigation.go(navigation.rows[4]!));
    expect(JSON.parse(navigation.viewProps.goTo!).token).toBe(1);
  });

  it("offers no outline for a PDF without one or one that fails to read", async () => {
    ui.outline.mockResolvedValueOnce("[]").mockRejectedValueOnce(new Error("locked"));
    const render = mount();
    await render(<Probe file="file:///plain.pdf" />);
    expect(navigation.rows).toEqual([]);
    await render(<Probe file="file:///locked.pdf" />);
    expect(navigation.rows).toEqual([]);
  });

  it("opens Find with Command-F, steps with the keys, follows typing after a pause and closes", async () => {
    vi.useFakeTimers();
    ui.outline.mockResolvedValue("[]");
    const render = mount();
    await render(<Probe file="file:///book.pdf" />);
    const key = (name: string) => act(async () => (navigation.viewProps.onReaderKey as (event: object) => void)({ nativeEvent: { key: name } }));
    expect(navigation.viewProps.find).toBe("");
    await key("find");
    expect(navigation.find.open).toBe(true);
    expect(navigation.focusKey).toBe(1);
    expect(JSON.parse(navigation.viewProps.find!)).toEqual({ token: 1, query: "" });
    await act(async () => navigation.dispatch({ type: "query", query: "needle" }));
    expect(JSON.parse(navigation.viewProps.find!).query).toBe("");
    await act(async () => void vi.advanceTimersByTime(FIND_DEBOUNCE_MS));
    expect(JSON.parse(navigation.viewProps.find!)).toEqual({ token: 2, query: "needle" });
    const found = { token: 2, total: 3, done: true, capped: false, hasText: true, start: 0 };
    await act(async () => (navigation.viewProps.onFind as (event: object) => void)({ nativeEvent: found }));
    expect(JSON.parse(navigation.viewProps.findFocus!)).toEqual({ token: 2, index: 0 });
    await key("next");
    await key("next");
    expect(navigation.find.index).toBe(2);
    await key("previous");
    expect(navigation.find.index).toBe(1);
    await key("find");
    expect(navigation.focusKey).toBe(2);
    await key("close");
    expect(navigation.find.open).toBe(false);
    expect(navigation.viewProps.find).toBe("");
    expect(navigation.viewProps.findFocus).toBe("");
  });
});
