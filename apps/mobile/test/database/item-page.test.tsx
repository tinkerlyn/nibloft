import { act, type ReactNode, type Ref } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseRowPage } from "../../src/database/DatabaseRowPage";
import type { DocumentControl } from "../../src/document/edit/DocumentEditor";
import { showPassage } from "../../src/document/passages";
import type { DatabaseTransport } from "../../src/database/model";
import { FeaturesContext, type Features } from "../../src/features/context";
import { scrollToShow, type SeenPage } from "../../src/database/page/seen";
import type { ActivityEntry, ActivityPage } from "../../src/reuse/activity";
import type { CellValue, DatabaseProperty, MobileDatabaseFrame } from "../../src/reuse/database";
import { tIn } from "../../src/reuse/i18n";
import { presentationDocumentSchema, type PresentationDocument } from "../../src/reuse/presentation";
import { page } from "../downloads/fixtures";
import { device, fakeProjection, follow, property, row, selection } from "./fixture";
import { nativeRoot } from "./native-tree";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const ui = vi.hoisted(() => ({
  open: vi.fn(),
  progress: vi.fn(),
  scrollTo: vi.fn(),
  editable: true,
  files: false,
  width: 1194,
  /** Where a view stands in the window, for those that ask: all of them in sight else. */
  y: undefined as ((props: { style?: unknown; onLayout?: unknown }) => number) | undefined,
  /** What the page is to its sections. */
  page: undefined as SeenPage | undefined,
  /** What the text is told, and what it says of itself. */
  text: { log: [] as string[], typing: false, mounted: 0, onTyping: undefined as ((typing: boolean) => void) | undefined },
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("./native-tree");
  const { useImperativeHandle } = await import("react");
  const Scroll = native("ScrollView");
  const Plain = native("View");
  return {
    Alert: { alert: vi.fn() },
    ActivityIndicator: native("ActivityIndicator"),
    AccessibilityInfo: { sendAccessibilityEvent: vi.fn() },
    AppState: { addEventListener: () => ({ remove() {} }) },
    Image: native("Image"),
    Keyboard: { dismiss() {}, addListener: () => ({ remove() {} }) },
    Platform: { select: () => "Menlo" },
    Pressable: native("Pressable"),
    ScrollView: ({ ref, ...props }: { ref?: Ref<unknown>; horizontal?: boolean }) => {
      useImperativeHandle(ref, () => ({ scrollTo: props.horizontal ? () => {} : ui.scrollTo }));
      return <Scroll {...props} />;
    },
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5, absoluteFill: {} },
    Text: native("Text"),
    TextInput: { State: { currentlyFocusedInput: () => null } },
    useWindowDimensions: () => ({ width: ui.width, fontScale: 1 }),
    View: ({ ref, ...props }: { ref?: Ref<unknown> }) => {
      useImperativeHandle(ref, () => ({
        measureInWindow: (done: (...at: number[]) => void) => done(0, ui.y?.(props) ?? 0, ui.width, 800),
      }));
      return <Plain {...props} />;
    },
  };
});
vi.mock("../../modules/shell", async () => {
  const { native } = await import("./native-tree");
  return { NativeShellSymbol: native("Symbol"), NativeDiscussionViewport: native("Viewport") };
});
vi.mock("../../modules/popover", async () => {
  const { native } = await import("./native-tree");
  return { NativeMenuButton: native("Menu"), NativeSegmented: native("Segmented") };
});
vi.mock("../../src/discussion/DiscussionPanel", async () => {
  const { native } = await import("./native-tree");
  const { useContext } = await import("react");
  const { SeenContext } = await import("../../src/database/page/seen");
  const Discussion = native("Discussion");
  return {
    DiscussionPanel: (props: object) => {
      ui.page = useContext(SeenContext);
      return <Discussion {...props} />;
    },
  };
});
vi.mock("../../src/database/page/BacklinksSection", async () => ({ BacklinksSection: (await import("./native-tree")).native("Backlinks") }));
vi.mock("../../src/database/page/ViewSection", async () => ({ ViewSection: (await import("./native-tree")).native("ShownView") }));
vi.mock("../../src/database/page/FilesSection", async () => ({ FilesSection: (await import("./native-tree")).native("Files") }));
vi.mock("../../src/database/files/useFileCells", () => ({ usePageFilesSupported: () => ui.files }));
vi.mock("../../src/database/page/ItemCover", async () => ({ ItemCover: (await import("./native-tree")).native("Cover") }));
vi.mock("../../src/database/gallery/GalleryPreview", async () => ({ GalleryIcon: (await import("./native-tree")).native("Icon") }));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  const presentation = { t: tIn.bind(null, "en"), locale: "en", scheme: "light", dateOrder: null };
  return { useAccountPreferences: () => ({}), useAccountPresentation: () => presentation };
});
vi.mock("../../src/sync/native", () => ({ openAccountDatabaseModel: ui.open, nativePageId: vi.fn() }));
vi.mock("../../src/connection/runtime", () => ({ connection: {} }));
vi.mock("../../src/downloads/ReaderActions", () => ({ usePageReader: () => undefined }));
vi.mock("../../src/document/read/DocumentReader", async () => {
  const { native } = await import("./native-tree");
  const { useEffect, useImperativeHandle } = await import("react");
  const Reader = native("Reader");
  return {
    DocumentReader: (props: { control?: Ref<DocumentControl>; onTyping?: (typing: boolean) => void }) => {
      const { text } = ui;
      text.onTyping = props.onTyping;
      useEffect(() => void text.mounted++, [text]);
      useImperativeHandle(props.control, () => ({
        // As the editor does it: it says once more that it is typed in while it is left.
        leave: async () => {
          const was = text.typing;
          text.log.push(was ? "leave" : "leave (not typed in)");
          props.onTyping?.(was);
          text.typing = false;
          return was;
        },
        comeBack: () => {
          text.log.push("come back");
          text.typing = true;
          props.onTyping?.(true);
        },
      }));
      return <Reader {...props} />;
    },
    useDocumentEditable: () => ui.editable,
    rowFrame: () => undefined,
  };
});
vi.mock("../../src/plugins/fallback/PluginPage", () => ({}));
vi.mock(import("../../src/features/remote"), async (actual) => ({ ...(await actual()), readProgress: ui.progress }));
vi.mock("../../src/database/ProjectionAction", () => ({
  ProjectionAction: () => null,
  ProjectionStatus: () => null,
  useProjection: () => ({ message: "common.loading" }),
}));
vi.mock("../../src/database/cells", async () => {
  const { native } = await import("./native-tree");
  return { Cell: native("Cell"), CellEditor: native("Editor") };
});

const identity = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "owner" };
const cleanup: (() => Promise<unknown>)[] = [];
beforeEach(() => {
  Object.assign(ui, { editable: true, files: false, width: 1194, y: undefined });
  Object.assign(ui.text, { log: [], typing: false, mounted: 0 });
  ui.scrollTo.mockClear();
  // The page scrolls to the text in the next frame.
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
});

const t = (key: Parameters<typeof tIn>[1], vars?: Parameters<typeof tIn>[2]) => tIn("en", key, vars);
const plain = (kind: string) => ({ id: kind, kind, title: "", folded: false });
const fields = (id: string, ids: string[]) => ({ ...plain("properties"), id, title: id, items: ids.map((propertyId) => ({ propertyId, show: "always" })) });
const tab = (id: string, name: string, main: object[], side: object[] = []) => ({ id, name, main, side });
const arrangement = (tabs: object[], header?: object, id = "l"): PresentationDocument =>
  presentationDocumentSchema.parse({ format: 1, layouts: [{ id, name: "", tabs, ...(header && { header }) }], properties: {} });
const shown = (document: PresentationDocument | null, version: number | null): MobileDatabaseFrame => ({
  type: "presentation",
  databaseId: selection.databaseId,
  version,
  document,
});

const columns = [
  property("name", "title", "Name"),
  property("kind", "select", "Kind", { options: ["bug", "idea"].map((id) => ({ id, name: id, color: "gray" as const })) }),
  property("budget", "number", "Budget"),
  property("steps", "text", "Steps"),
];
const work = tab("work", "Work", [fields("Plan", ["kind", "budget"]), plain("text")], [fields("Beside", ["steps"])]);
const talk = tab("talk", "", [plain("comments")]);
const more = tab("more", "Details", [plain("backlinks"), plain("links")]);
const three = arrangement([work, talk, more]);

type Options = {
  /** What the server says of the activity of the row, each time it is asked. */
  activity?: (ask: { filter: string; cursor: string | null }) => ActivityPage;
  role?: "full" | "editor" | "viewer"; version?: number | null; single?: boolean; pageType?: string; properties?: DatabaseProperty[] };
async function mount(document: PresentationDocument | null, { role = "full", version = 1, single = false, pageType = "document", properties = columns, activity }: Options = {}) {
  const item = (id: string, after: string | null) => {
    const frame = row(id, after, { kind: "bug", budget: 5, steps: "Open it" } as Record<string, CellValue>);
    return { ...frame, row: { ...frame.row, pageType, icon: "🏠", cover: "gradient:ocean" } };
  };
  const projection = fakeProjection([{ type: "schema", ...selection, role, properties }, shown(document, version), item("one", null), ...(single ? [] : [item("two", "one")])]);
  const catalog = single
    ? [{ ...page("one"), kind: "row" as const, parentId: selection.databaseId, pageType, role }]
    : [{ ...page(selection.databaseId), kind: "database" as const, role }];
  const asked: string[] = [];
  const transport: DatabaseTransport = {
    ...projection.transport,
    supportsActivity: () => !!activity,
    activity: async (ask) => {
      asked.push(ask.filter);
      return activity!(ask);
    },
  };
  const d = await device(transport, undefined, { catalog });
  cleanup.push(d.close);
  const scope = single ? { ...selection, rowId: "one" } : selection;
  expect(await follow(d.model, scope)).toBe("current");
  ui.open.mockResolvedValue(d.model);
  const tree = nativeRoot();
  cleanup.push(tree.unmount);
  const all = () => tree.container.all();
  // Checked outside `act`: a check that fails inside it takes along what React had to do at that moment.
  const until = (check: () => void) =>
    vi.waitFor(
      async () => {
        await act(async () => undefined);
        check();
      },
      { interval: 5, timeout: 5000 },
    );
  const reader = () => all().find(({ kind }) => kind === "Reader");
  const scroll = () => all().find(({ kind, props }) => kind === "ScrollView" && !props.horizontal)!;
  const slot = () => reader()!.parentNode!;
  const at = (y: number, height = 0) => ({ nativeEvent: { layout: { x: 0, y, width: 0, height } } });
  const place = async (rowId: string, extra: object = {}, render: (node: ReactNode) => Promise<unknown> = tree.render) =>
    render(
      <DatabaseRowPage
        key={rowId}
        {...{ identity, ...selection, rowId, held: [], online: false, weekStartsOn: 1, canEdit: true, scoped: single, send: vi.fn() }}
        {...{ offline: true, comments: true, discovery: {} as never, pages: new Map(single ? [[catalog[0]!.id, catalog[0]!]] : []), renderSurface: () => <Surface />, ...extra }}
      />,
    );
  return {
    ...d,
    asked,
    projection,
    tree,
    all,
    until,
    reader,
    slot,
    scroll,
    show: async (rowId = "one", extra: object = {}, render?: (node: ReactNode) => Promise<unknown>) => {
      await place(rowId, extra, render);
      await until(() => expect(all().some(({ kind }) => kind === "ScrollView")).toBe(true));
      await until(() => expect(all().some(({ text }) => text === rowId)).toBe(true));
    },
    place,
    /** What UIKit measures: the pane, where the sections begin in it, and where the text does in those. */
    measure: async ({ width = 1000, height = 800, body = 200, text = 100 } = {}) => {
      await act(async () => tree.container.all()[0]!.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width, height } } }));
      const main = slot().parentNode!;
      await act(async () => main.parentNode!.props.onLayout(at(body)));
      await act(async () => slot().props.onLayout(at(text)));
    },
    keyboard: (bottom: number) => all().find(({ kind }) => kind === "Viewport")!.props.onKeyboardInset({ nativeEvent: { bottom } }),
    scrolled: (y: number) => act(async () => scroll().props.onScroll({ nativeEvent: { contentOffset: { y } } })),
    tabs: () => all().filter(({ props }) => props.accessibilityRole === "tab").map(({ text, props }) => (props.accessibilityState.selected ? `[${text}]` : text)),
    choose: async (name: string) => {
      const found = all().find(({ props, text }) => props.accessibilityRole === "tab" && text === name)!;
      await act(async () => found.props.onPress());
    },
    /** Somebody types in the text. */
    type: () =>
      act(async () => {
        ui.text.typing = true;
        ui.text.onTyping!(true);
      }),
    cells: () => all().flatMap(({ kind, props }) => (kind === "Cell" || kind === "Editor" ? [props.prop.id as string] : [])),
    cell: (id: string, which = 0) => all().filter(({ kind, props }) => (kind === "Cell" || kind === "Editor") && props.prop.id === id)[which]!,
    kinds: (...kinds: string[]) => all().flatMap(({ kind }) => (kinds.includes(kind) ? [kind] : [])),
    arrange: async (document: PresentationDocument | null, next: number) => {
      projection.nextFrames([shown(document, next)]);
      await act(async () => expect(await d.model.refresh(selection)).toBe("current"));
    },
  };
}
const Surface = (): ReactNode => null;
const hiddenFrom = (element: { props: Record<string, any> }) => element.props.accessibilityElementsHidden as boolean;

describe("the header", () => {
  it.each([
    ["above", true, ["Cover", "Icon"]],
    ["beside", false, ["Icon"]],
    ["none", true, ["Cover"]],
  ] as const)("has its icon %s and its cover %s, and what is pinned under the title", async (icon, cover, wanted) => {
    const f = await mount(arrangement([work], { icon, cover, pinned: ["budget", "kind"] }));
    await f.show();
    expect(f.kinds("Cover", "Icon")).toEqual(wanted);
    // Pinned ones stand in their section too, as on the web.
    expect(f.cells()).toEqual(["budget", "kind", "kind", "budget", "steps"]);
    const title = f.all().find(({ props }) => props.accessibilityRole === "header" && props.accessibilityLabel === "one")!;
    const line = f.all().find(({ kind }) => kind === "Icon")?.parentNode?.parentNode;
    if (icon === "beside") expect(line!.all()).toContain(title);
  });

  it("edits a pinned property where it is, and not a second time in its section", async () => {
    const f = await mount(arrangement([work], { icon: "above", cover: true, pinned: ["budget"] }));
    await f.show();
    await act(async () => f.cell("budget").props.onEdit());
    expect([f.cell("budget").kind, f.cell("budget", 1).kind]).toEqual(["Editor", "Cell"]);
    await act(async () => f.cell("budget").props.cancel());
    await act(async () => f.cell("budget", 1).props.onEdit());
    expect([f.cell("budget").kind, f.cell("budget", 1).kind]).toEqual(["Cell", "Editor"]);
  });
});

describe("a section of a feature", () => {
  const section = { ...plain("plugin"), pluginId: "product_management", name: "progress", fallback: "Off here" };
  const arranged = arrangement([work, tab("plan", "Plan", [section])]);
  const shownWith = async (features: Features) => {
    const f = await mount(arranged);
    const given = (node: ReactNode) => f.tree.render(<FeaturesContext.Provider value={features}>{node}</FeaturesContext.Provider>);
    await f.show("one", {}, given);
    return f;
  };
  // The space of the fixture's pages.
  const known = { members: new Set([page("one").workspaceId]), spaces: new Map() };

  it("stands on its tab, and says what the layout has for when the feature is off", async () => {
    const f = await shownWith({ supported: true, ...known });
    expect(f.tabs()).toEqual(["[Work]", "Plan"]);
    await f.choose("Plan");
    expect(f.all().some(({ props }) => props.accessibilityRole === "header" && props.accessibilityLabel === t("trackerSetup.progress"))).toBe(true);
    expect(f.all().some(({ kind, text }) => kind === "Text" && text === "Off here")).toBe(true);
  });

  it("asks again once an item of its database has changed", async () => {
    const { workspaceId } = page("one");
    const space = { id: workspaceId, features: [{ id: "product_management", name: "Product management" }] };
    const counts = { databaseId: selection.databaseId, started: 0, total: 2, cancelled: 0 };
    ui.progress.mockReset().mockResolvedValue({ ...counts, done: 0 });
    const f = await mount(arrangement([tab("plan", "Plan", [section])]));
    const features: Features = { supported: true, members: new Set([workspaceId]), spaces: new Map([[workspaceId, space]]) };
    await f.show("one", { online: true }, (node) => f.tree.render(<FeaturesContext.Provider value={features}>{node}</FeaturesContext.Provider>));
    const says = (done: number, percent: string) =>
      f.until(() => expect(f.tree.container.text).toContain(t("trackerSetup.progressDone", { done, total: 2, percent })));
    await says(0, "0%");
    expect(ui.progress).toHaveBeenCalledTimes(1);
    ui.progress.mockResolvedValue({ ...counts, done: 1 });
    f.projection.nextFrames([row("two", "one", { kind: "bug", budget: 6, steps: "Open it" })]);
    await act(async () => void (await f.model.refresh(selection)));
    await says(1, "50%");
    expect(ui.progress).toHaveBeenCalledTimes(2);
  });

  it("isn't there with a server that says nothing of features", async () => {
    const f = await shownWith({ supported: false, ...known });
    expect(f.tabs()).toEqual([]);
  });
});

describe("the tabs", () => {
  it("stand in their order with their names, a nameless one with its number, and show their own sections", async () => {
    const f = await mount(three);
    await f.show();
    expect(f.tabs()).toEqual(["[Work]", t("page.tabNumber", { number: 2 }), "Details"]);
    expect(f.kinds("Discussion", "Backlinks")).toEqual([]);
    await f.choose(t("page.tabNumber", { number: 2 }));
    expect([f.tabs()[1], f.kinds("Discussion", "Backlinks"), f.cells()]).toEqual([`[${t("page.tabNumber", { number: 2 })}]`, ["Discussion"], []]);
    await f.choose("Details");
    expect(f.kinds("Discussion", "Backlinks")).toEqual(["Backlinks"]);
  });

  it("aren't drawn where there is one, and none is offered for comments that a server doesn't have", async () => {
    const f = await mount(three);
    await f.show("one", { comments: false });
    expect(f.tabs()).toEqual(["[Work]", "Details"]);
    const single = await mount(arrangement([work]));
    await single.show();
    expect(single.tabs()).toEqual([]);
  });

  it("are offered for the files alone, from a server that lists them for an iPad", async () => {
    const files = arrangement([work, tab("files", "Files", [plain("files")])]);
    const f = await mount(files);
    await f.show();
    expect(f.tabs()).toEqual([]);
    ui.files = true;
    const listed = await mount(files);
    await listed.show();
    expect(listed.tabs()).toEqual(["[Work]", "Files"]);
    await listed.choose("Files");
    const section = () => listed.all().find(({ kind }) => kind === "Files")!.props;
    expect(section()).toMatchObject({ rowId: "one", rowTitle: "one", editable: true });
    // A locked item offers no changes.
    await listed.show("one", { canEdit: false });
    expect(section().editable).toBe(false);
  });

  it("open where they were last chosen in the database, for every item, also without a connection and after a start", async () => {
    const f = await mount(three);
    await f.show();
    await f.choose("Details");
    await f.until(async () => expect(await f.replica.read("SELECT tab, name FROM database_last_tab")).toEqual([{ tab: "more", name: "Details" }]));
    await f.show("two");
    await f.until(() => expect(f.tabs().at(-1)).toBe("[Details]"));
    // It is this iPad's own: nothing of it is sent.
    expect(await f.replica.read("SELECT 1 FROM sync_outbox")).toEqual([]);
    // What a comment or a link opens is not a person's choice of a tab.
    await act(async () => showPassage("two", { passage: "x" }));
    await f.until(() => expect(f.tabs()[0]).toBe("[Work]"));
    expect(await f.replica.read("SELECT tab FROM database_last_tab")).toEqual([{ tab: "more" }]);
  });

  it("are each scrolled to where they were left, and a new one to its tabs at most", async () => {
    const f = await mount(three);
    await f.show();
    const bar = f.all().find(({ props }) => props.accessibilityRole === "tablist")!.parentNode!;
    await act(async () => bar.props.onLayout({ nativeEvent: { layout: { x: 0, y: 150, width: 0, height: 44 } } }));
    await f.scrolled(400);
    await f.choose("Details");
    expect(ui.scrollTo).toHaveBeenLastCalledWith({ y: 150, animated: false });
    await f.scrolled(30);
    await f.choose("Work");
    expect(ui.scrollTo).toHaveBeenLastCalledWith({ y: 400, animated: false });
    await f.choose("Details");
    expect(ui.scrollTo).toHaveBeenLastCalledWith({ y: 30, animated: false });
  });
});

describe("the text", () => {
  it("is one and the same editor on every tab: left before it is hidden, and typed in again when its tab is back", async () => {
    const f = await mount(three);
    await f.show();
    await f.measure();
    const reader = f.reader()!;
    const height = f.slot().props.style.height;
    expect(height).toBe(500);
    await f.type();
    await f.choose("Details");
    expect(ui.text.log).toEqual(["leave"]);
    expect(f.reader()).toBe(reader);
    // Hidden where it is and as large as it was, so that nothing in it is measured again.
    expect(hiddenFrom(f.slot())).toBe(true);
    expect(f.slot().props).toMatchObject({ pointerEvents: "none", style: [expect.anything(), { height: expect.any(Number) }] });
    // What it says of itself late doesn't bring its tab back.
    await act(async () => ui.text.onTyping!(true));
    expect(f.tabs().at(-1)).toBe("[Details]");
    await f.choose("Work");
    expect(ui.text.log).toEqual(["leave", "come back"]);
    expect(hiddenFrom(f.slot())).toBe(false);
    expect([f.reader() === reader, ui.text.mounted]).toEqual([true, 1]);
  });

  it("isn't typed in when its tab is back if it wasn't before", async () => {
    const f = await mount(three);
    await f.show();
    await f.choose("Details");
    await f.choose("Work");
    expect(ui.text.log).toEqual(["leave (not typed in)"]);
  });

  it("brings no keyboard when its tab opens because the open one was taken away by somebody else", async () => {
    const f = await mount(three);
    await f.show();
    await f.type();
    await f.choose("Details");
    await f.arrange(arrangement([tab("t1", "Work", [plain("text")])]), 2);
    await f.until(() => expect(hiddenFrom(f.slot())).toBe(false));
    expect(ui.text.log).toEqual(["leave"]);
  });

  it("is left when somebody else moves it to another tab while it isn't typed in: a menu open in it closes, and the tab stays", async () => {
    const f = await mount(three);
    await f.show();
    const moved = arrangement([tab("t1", "Work", [fields("Plan", ["kind"])]), tab("text", "The text", [plain("text")])]);
    await f.arrange(moved, 2);
    await f.until(() => expect(hiddenFrom(f.slot())).toBe(true));
    expect(f.tabs()).toEqual(["[Work]", "The text"]);
    expect(ui.text.log).toEqual(["leave (not typed in)"]);
  });

  it("goes along when somebody else moves it to another tab while it is typed in, and the page is where the typing is", async () => {
    const f = await mount(three);
    await f.show();
    const reader = f.reader()!;
    await f.type();
    const moved = arrangement([tab("new", "New", [fields("Plan", ["kind"])]), tab("text", "The text", [plain("text")])], undefined, "other");
    await f.arrange(moved, 2);
    await f.until(() => expect(f.tabs()).toEqual(["New", "[The text]"]));
    expect([f.reader() === reader, ui.text.mounted, hiddenFrom(f.slot())]).toEqual([true, 1, false]);
    expect(ui.text.log).toEqual([]);
    // The tab stays when the typing ends.
    await act(async () => ui.text.onTyping!(false));
    expect(f.tabs()).toEqual(["New", "[The text]"]);
  });

  it("fills the page while it is typed in with too little room above the keyboard, and the page goes back after", async () => {
    const f = await mount(three);
    await f.show();
    await f.measure({ height: 700, body: 200, text: 100 });
    await f.scrolled(20);
    ui.scrollTo.mockClear();
    await f.type();
    expect(ui.scrollTo).not.toHaveBeenCalled();
    const keyboard = (bottom: number) => act(async () => f.keyboard(bottom));
    await keyboard(400);
    expect(ui.scrollTo).toHaveBeenLastCalledWith({ y: 300, animated: true });
    expect(f.slot().props.style.height).toBe(700);
    await f.scrolled(300);
    await keyboard(0);
    expect(ui.scrollTo).toHaveBeenLastCalledWith({ y: 20, animated: true });
  });

  it("opens with its tab for a comment picked in the list, again for the same one, and for a place the page is opened at", async () => {
    const f = await mount(three);
    await f.show();
    await f.measure();
    for (let time = 0; time < 2; time++) {
      await f.choose("Details");
      await act(async () => showPassage("one", { passage: "anchor" }));
      await f.until(() => expect(f.tabs()[0]).toBe("[Work]"));
      await f.until(() => expect(ui.scrollTo).toHaveBeenLastCalledWith({ y: 300, animated: false }));
    }
    // One asked for in another page doesn't.
    await f.choose("Details");
    await act(async () => showPassage("two", { passage: "anchor" }));
    expect(f.tabs().at(-1)).toBe("[Details]");
    await f.until(async () => expect(await f.replica.read("SELECT tab FROM database_last_tab")).toEqual([{ tab: "more" }]));
    await f.show("two", { place: { block: "b1", visit: 1 } });
    await f.until(() => expect(f.tabs()[0]).toBe("[Work]"));
    expect(f.reader()!.props.place).toEqual({ block: "b1", visit: 1 });
  });

  it("is as long as it is, in the page, for somebody who may only read it", async () => {
    ui.editable = false;
    const f = await mount(three, { role: "viewer" });
    await f.show();
    await f.measure();
    expect(f.reader()!.props.fill).toBe(false);
    expect(f.slot().props.style).toBeUndefined();
    expect(f.reader()!.props.scroller).toBeDefined();
  });
});

describe("the columns of a tab", () => {
  /** What stands above the text, and what beside it. */
  const places = (f: Awaited<ReturnType<typeof mount>>) => {
    const body = f.slot().parentNode!.parentNode!;
    return body.childNodes.map((column) => ("all" in column ? column.all().flatMap(({ kind, props }) => (kind === "Cell" ? [props.prop.id] : [])) : []));
  };
  it("stand beside each other with enough room; else the side one is above the text, folded, and the text keeps its place", async () => {
    const f = await mount(three);
    await f.show();
    const reader = f.reader()!;
    expect(places(f)).toEqual([["kind", "budget"], ["steps"]]);
    await f.measure({ width: 500 });
    expect(places(f)).toEqual([["kind", "budget"]]);
    const heading = f.all().find(({ kind, props }) => kind === "Pressable" && props.accessibilityLabel === "Beside")!;
    expect(heading.props.accessibilityState).toEqual({ expanded: false });
    await act(async () => heading.props.onPress());
    await f.until(() => expect(places(f)).toEqual([["kind", "budget", "steps"]]));
    expect([f.reader() === reader, ui.text.mounted]).toEqual([true, 1]);
  });
});

describe("a new arrangement from the web", () => {
  const renamed = arrangement([{ ...work, name: "Renamed" }, talk, more]);
  it("arrives on the open page", async () => {
    const f = await mount(three);
    await f.show();
    await f.arrange(renamed, 2);
    await f.until(() => expect(f.tabs()[0]).toBe("[Renamed]"));
  });

  it("waits while a comment is written, and while a property is edited", async () => {
    const f = await mount(three);
    await f.show();
    await act(async () => f.cell("budget").props.onEdit());
    const editor = f.cell("budget");
    const settle = () => act(async () => new Promise<void>((done) => void setTimeout(done, 50)));
    await f.arrange(renamed, 2);
    await settle();
    expect([f.tabs()[0], f.cell("budget") === editor]).toEqual(["[Work]", true]);
    await act(async () => editor.props.cancel());
    await f.until(() => expect(f.tabs()[0]).toBe("[Renamed]"));

    await f.choose(t("page.tabNumber", { number: 2 }));
    const panel = f.all().find(({ kind }) => kind === "Discussion")!;
    await act(async () => panel.props.onWriting(true));
    await f.arrange(arrangement([work, more]), 3);
    await settle();
    expect(f.all()).toContain(panel);
    await act(async () => panel.props.onWriting(false));
    await f.until(() => expect(f.tabs()).toHaveLength(2));
  });
});

describe("the field of a comment on the page", () => {
  it("is scrolled to as far as needed, with its end in sight when it is higher than what is left", () => {
    const at = (y: number, height = 100) => scrollToShow({ y, height, shown: 500, margin: 12 });
    expect([12, 200, 388].map((y) => at(y))).toEqual([0, 0, 0]);
    expect([at(389), at(700)]).toEqual([1, 312]);
    // Above the visible part, too.
    expect([at(0), at(-50)]).toEqual([-12, -62]);
    expect(at(12, 600)).toBe(124);
    // At its end already: no way back up to its beginning.
    expect(at(-112, 600)).toBe(0);
  });

  it("stays above the keyboard when that comes and while the field grows, until it is left", async () => {
    const f = await mount(three);
    await f.show();
    await f.measure({ height: 800 });
    await f.choose(t("page.tabNumber", { number: 2 }));
    await act(async () => f.scroll().props.onContentSizeChange(1000, 2000));
    await f.scrolled(50);
    ui.scrollTo.mockClear();
    const frame = { y: 600, height: 100 };
    const field = { measureInWindow: (done: (...at: number[]) => void) => done(0, frame.y, 300, frame.height) } as never;
    await act(async () => ui.page!.keepInSight(field));
    expect(ui.scrollTo).not.toHaveBeenCalled();
    await act(async () => f.keyboard(300));
    // 600 + 100 and a margin of 12, where 500 are left.
    expect(ui.scrollTo).toHaveBeenLastCalledWith({ y: 262, animated: true });
    await f.scrolled(262);
    Object.assign(frame, { y: 388, height: 120 });
    await act(async () => ui.page!.keepInSight(field));
    expect(ui.scrollTo).toHaveBeenLastCalledWith({ y: 282, animated: true });
    await f.scrolled(282);
    // Something above it grew by 40.
    Object.assign(frame, { y: 408 });
    await act(async () => f.scroll().props.onContentSizeChange(1000, 2040));
    expect(ui.scrollTo).toHaveBeenLastCalledWith({ y: 322, animated: true });
    // Not once they scrolled by hand, until something is typed again.
    ui.scrollTo.mockClear();
    await act(async () => f.scroll().props.onScrollBeginDrag());
    await act(async () => f.scroll().props.onContentSizeChange(1000, 2080));
    expect(ui.scrollTo).not.toHaveBeenCalled();
    await act(async () => ui.page!.keepInSight(field));
    expect(ui.scrollTo).toHaveBeenCalledOnce();
    ui.scrollTo.mockClear();
    await act(async () => ui.page!.letGo(field));
    await act(async () => f.keyboard(0));
    await act(async () => f.keyboard(400));
    expect(ui.scrollTo).not.toHaveBeenCalled();
  });
});

it("shows somebody with one item the header and tabs they are sent, and nothing of theirs can be arranged", async () => {
  // The server leaves out what they may not know of: here the arrangement as it sends their part.
  const f = await mount(arrangement([work, talk], { icon: "above", cover: true, pinned: ["budget"] }), { role: "editor", version: null, single: true });
  await f.show();
  await f.until(() => expect(f.tabs()).toEqual(["[Work]", t("page.tabNumber", { number: 2 })]));
  expect(f.cells()[0]).toBe("budget");
  expect(f.all().some(({ kind, props }) => kind === "Menu" && props.menu.includes(t("arrange.title")))).toBe(false);
  await f.choose(t("page.tabNumber", { number: 2 }));
  expect(f.kinds("Discussion")).toEqual(["Discussion"]);
});

it("gives a canvas the page below what is on its tab, and the whole page to the other tabs", async () => {
  const f = await mount(three, { pageType: "whiteboard" });
  const visible: boolean[] = [];
  await f.show("one", { renderSurface: (_id: string, _type: string, now: boolean) => (visible.push(now), (<Surface />)) });
  expect(f.scroll().props.style).toMatchObject({ maxHeight: "40%" });
  // Its title alone: the web shows neither icon nor cover there.
  expect(f.kinds("Cover", "Icon")).toEqual([]);
  await f.choose("Details");
  expect(f.scroll().props.style).not.toHaveProperty("maxHeight");
  expect(visible.at(-1)).toBe(false);
});

describe("a view", () => {
  const shownRows = { rowTypes: [], open: vi.fn(), inspect: vi.fn(), canEdit: () => true };
  const items = { ...plain("view"), title: "Items", databaseId: "items", viewId: "v", within: "project" };

  it("alone on a tab is offered, and is told which page it is on", async () => {
    const f = await mount(arrangement([work, tab("items", "Items", [items])]));
    await f.show("one", { shownRows });
    expect(f.tabs()).toEqual(["[Work]", "Items"]);
    expect(f.kinds("ShownView")).toEqual([]);
    await f.choose("Items");
    const { props } = f.all().find(({ kind }) => kind === "ShownView")!;
    expect(props).toMatchObject({ host: selection.databaseId, pageId: "one", section: items, folded: false, waits: false });
  });

  it("holds a new arrangement back while somebody types in one of its cells", async () => {
    const f = await mount(arrangement([tab("items", "Items", [items]), work]));
    await f.show("one", { shownRows });
    let done = () => {};
    await act(async () => void (done = f.all().find(({ kind }) => kind === "ShownView")!.props.onEditing()));
    await f.arrange(arrangement([work, tab("other", "Other", [plain("comments")])]), 2);
    expect(f.tabs()).toEqual(["[Items]", "Work"]);
    await act(async () => done());
    await f.until(() => expect(f.tabs().join()).toContain("Other"));
  });
});

describe("the activity", () => {
  const entry = (id: string, more: Partial<ActivityEntry> = {}) =>
    ({
      id,
      at: "2026-12-01T10:42:00.000Z",
      person: { id: "ada", name: "Ada Lind", avatarUrl: null },
      type: "change",
      kind: "row.changed",
      source: "web",
      via: null,
      cells: [{ propertyId: "budget", name: `Budget ${id}`, type: "number", change: { type: "some" } }],
      ...more,
    }) as ActivityEntry;
  const several = (count: number) => Array.from({ length: count }, (_, at) => entry(String(count - at)));
  const answer = (entries: ActivityEntry[], next: string | null = null) => ({ entries, next, unrecorded: !next });
  const alone = arrangement([work, tab("past", "Past", [plain("activity")])]);
  const lines = (f: Awaited<ReturnType<typeof mount>>) => f.all().flatMap(({ kind, text }) => (kind === "Text" && /^Ada Lind changed Budget \S+ ·/.test(text) ? [/Budget (\S+)/.exec(text)![1]!] : []));
  const press = (f: Awaited<ReturnType<typeof mount>>, label: string) =>
    act(async () => f.all().find(({ props }) => props.accessibilityLabel === label && props.onPress)!.props.onPress());

  it("alone on a tab is offered, and asked for when that is opened: all of it, with its filter and older ones", async () => {
    const f = await mount(alone, { activity: ({ filter, cursor }) => (filter === "comments" ? answer([]) : cursor ? answer([entry("old")]) : answer(several(8), "next")) });
    await f.show("one", { online: true });
    expect(f.tabs()).toEqual(["[Work]", "Past"]);
    expect(f.asked).toEqual([]);
    await f.choose("Past");
    await f.until(() => expect(lines(f)).toEqual(["8", "7", "6", "5", "4", "3", "2", "1"]));
    expect(f.asked).toEqual(["all"]);
    await press(f, t("itemActivity.showOlder"));
    await f.until(() => expect(lines(f).at(-1)).toBe("old"));
    expect(f.all().some(({ text }) => text === t("itemActivity.unrecorded"))).toBe(true);
    const filter = f.all().find(({ kind }) => kind === "Segmented")!;
    expect(JSON.parse(filter.props.items).map(({ title }: { title: string }) => title)).toEqual(["All", "Changes", "Comments"]);
    await act(async () => filter.props.onSelect({ nativeEvent: { id: "comments" } }));
    await f.until(() => expect(f.all().some(({ text }) => text === t("itemActivity.emptyComments"))).toBe(true));
  });

  it("isn't offered by a server that can't tell", async () => {
    const f = await mount(alone);
    await f.show("one", { online: true });
    expect(f.tabs()).toEqual([]);
  });

  it("with the text starts folded, then with the newest five, and nothing is asked before it is unfolded", async () => {
    const f = await mount(arrangement([tab("one", "", [plain("text"), plain("activity")])]), { activity: () => answer(several(8)) });
    await f.show("one", { online: true });
    const heading = () => f.all().find(({ props }) => props.accessibilityRole === "header" && props.accessibilityLabel === "Activity")!;
    expect(heading().props.accessibilityState).toEqual({ expanded: false });
    expect(f.asked).toEqual([]);
    await act(async () => heading().props.onPress());
    await f.until(() => expect(lines(f)).toEqual(["8", "7", "6", "5", "4"]));
    expect(f.kinds("Segmented")).toEqual([]);
    await press(f, t("itemActivity.showMore"));
    expect(lines(f)).toHaveLength(8);
    expect(f.kinds("Segmented")).toEqual(["Segmented"]);
  });

  it("under a text that is read is asked for when that text is there and the page is scrolled near it", async () => {
    ui.editable = false;
    let y = 3000;
    ui.y = ({ onLayout, style }) => (onLayout && (style as { minHeight?: number })?.minHeight === 1 ? y : 0);
    const f = await mount(arrangement([tab("one", "", [plain("text"), plain("activity")])]), { activity: () => answer(several(2)) });
    await f.show("one", { online: true });
    y = 300;
    await f.scrolled(10);
    // It stands there only because the text is still short.
    expect(f.asked).toEqual([]);
    y = 1500;
    await act(async () => f.reader()!.props.onReady());
    await f.scrolled(20);
    expect(f.asked).toEqual([]);
    y = 990;
    await f.scrolled(500);
    await f.until(() => expect(lines(f)).toEqual(["2", "1"]));
    expect(f.asked).toEqual(["all"]);
  });

  it("without a connection is what was loaded last, and says that it may be old; before that, that it needs one", async () => {
    const f = await mount(alone, { activity: () => answer(several(3), "next") });
    await f.show("one", { online: false });
    await f.choose("Past");
    await f.until(() => expect(f.all().some(({ text }) => text === t("mobileActivity.needsConnection"))).toBe(true));
    await f.show("one", { online: true });
    await f.until(() => expect(lines(f)).toEqual(["3", "2", "1"]));
    const old = () => f.all().find(({ kind, text }) => kind === "Text" && text.endsWith("This may be out of date."))?.text;
    expect(old()).toBeUndefined();
    await f.tree.render(null);
    await f.show("one", { online: false });
    await f.until(() => expect(lines(f)).toEqual(["3", "2", "1"]));
    expect(old()).toMatch(/^As of \d+ \w+|^As of \w+ \d+/);
    expect(f.asked).toEqual(["all"]);
    expect(f.all().some(({ text }) => text === t("itemActivity.showOlder"))).toBe(false);
    expect(f.all().some(({ text }) => text === t("mobileActivity.olderNeedsConnection"))).toBe(true);
  });

  it("opens the items it names and the comments it tells of", async () => {
    const item = { type: "row" as const, id: "other", title: "Other", icon: null, pageType: "document", key: "WEB-2" };
    const comment = entry("c", { type: "comment", threadId: "thread", reply: false, text: "Looks good" } as Partial<ActivityEntry>);
    const relation = property("project", "relation", "Project", { databaseId: "projects" });
    const linked = (propertyId: string | null, id: string) =>
      entry("l" + id, { cells: [{ propertyId, name: "Project", type: "relation", change: { type: "list", removed: [], added: [{ ...item, id }], moreRemoved: 0, moreAdded: 0 } }] } as Partial<ActivityEntry>);
    const f = await mount(alone, { properties: [...columns, relation], activity: () => answer([comment, linked("project", "other"), linked(null, "two"), linked(null, "unknown")]) });
    const openPage = vi.fn();
    const openComments = vi.fn();
    await f.show("one", { online: true, openPage, openComments });
    await f.choose("Past");
    await f.until(() => expect(f.all().filter(({ props }) => props.accessibilityRole === "link")).toHaveLength(3));
    const links = f.all().filter(({ props }) => props.accessibilityRole === "link");
    expect(links[0]!.text).toBe("WEB-2 Other");
    for (const link of links) await act(async () => link.props.onPress());
    // One is of a column's database, one is known here, and nothing is known of the last.
    expect(openPage.mock.calls).toEqual([["other", "projects"], ["two", selection.databaseId]]);
    await press(f, "Looks good");
    expect(openComments).toHaveBeenCalledOnce();
  });
});
