import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { DatabasePage } from "../src/database/DatabasePage";
import { DatabaseRowPage } from "../src/database/DatabaseRowPage";
import { ItemPage } from "../src/database/page/ItemPage";
import { tableColumns } from "../src/database/table/columns";
import { layout, paneArrangement } from "../src/design/tokens";
import { DocumentInputPrototypeScreen } from "../src/document/input/DocumentInputPrototypeScreen";
import { InspectorPane } from "../src/shell/InspectorPane";
import { PaneScroll } from "../src/tabs/PaneScroll";

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
  useEffect: () => {},
  useLayoutEffect: () => {},
  useContext: (context: { _currentValue: unknown }) => context._currentValue,
  useMemo: (get: () => unknown) => get(),
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [typeof initial === "function" ? initial() : initial, vi.fn()],
}));
vi.mock("react-native", () => ({
  View: "View",
  ScrollView: "ScrollView",
  Text: "Text",
  Pressable: "Pressable",
  Keyboard: { addListener: () => ({ remove() {} }), dismiss() {} },
  StyleSheet: { create: (rules: object) => rules, hairlineWidth: 0.5, absoluteFill: {} },
  useColorScheme: () => "light",
  useWindowDimensions: () => ({ width: 1366, fontScale: 1 }),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: "SafeAreaView" }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
const frame = vi.hoisted(() => ({ inset: 0 }));
vi.mock("../src/shell/GutterFrame", () => ({
  usePageInset: () => frame.inset,
  GutterBleed: "Bleed",
  usePageInsetStyle: () => (frame.inset ? { paddingHorizontal: frame.inset } : undefined),
}));
vi.mock("../modules/document-input", () => ({}));
vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));
vi.mock("../modules/shell", () => ({ NativeShellSymbol: "Symbol", NativeDiscussionViewport: "Viewport" }));
vi.mock("../modules/popover", () => ({ NativeSegmented: "Segmented", NativeMenuButton: "Menu" }));
vi.mock("../src/discussion/DiscussionPanel", () => ({ DiscussionPanel: "Discussion" }));
vi.mock("../src/database/ProjectionAction", () => ({
  ProjectionAction: "ProjectionAction",
  ProjectionStatus: "ProjectionStatus",
  useProjection: () => ({ message: "common.loading" }),
}));
vi.mock("../src/database/page/BacklinksSection", () => ({ BacklinksSection: "Backlinks" }));
vi.mock("../src/pageLinks/host", () => ({ useLinks: () => undefined }));
vi.mock("../src/database/page/ViewSection", () => ({ ViewSection: "ShownView" }));
vi.mock("../src/database/page/FilesSection", () => ({ FilesSection: "Files" }));
vi.mock("../src/database/files/useFileCells", () => ({ usePageFilesSupported: () => false }));
vi.mock("../src/database/page/ItemCover", () => ({ ItemCover: "Cover" }));
vi.mock("../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ t: (key: string) => key, scheme: "light", locale: "en" }) }));
vi.mock("../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => undefined }));
vi.mock("../src/plugins/fallback/PluginPage", () => ({}));
vi.mock("../src/sync/native", () => ({ nativePageId: vi.fn() }));
vi.mock("../src/document/read/DocumentReader", () => ({ DocumentReader: "Reader", useDocumentEditable: () => false, rowFrame: () => undefined }));
vi.mock("../src/database/cells", () => ({}));
vi.mock("../src/database/schema/PropertySettings", () => ({ canEditProperties: () => false, PropertySettings: "PropertySettings" }));
vi.mock("../src/database/view-config/ViewControls", () => ({}));
vi.mock("../src/forms/admin/FormControls", () => ({}));
vi.mock("../src/database/table/TableView", () => ({ TableView: "Table" }));
vi.mock("../src/database/list/ListView", () => ({ ListView: "List" }));
vi.mock("../src/database/gallery/GalleryView", () => ({ GalleryView: "Gallery" }));
vi.mock("../src/database/board/BoardView", () => ({ BoardView: "Board" }));
vi.mock("../src/database/windows/useKeyedWindows", () => ({ useKeyedWindows: () => ({ snapshot: {} }) }));
const rowData = vi.hoisted(() => ({ pageType: "document", title: "Row" }));
vi.mock("../src/database/useDatabase", () => {
  const info = { schema: { properties: [] }, views: [], count: 1 };
  return {
    useDatabase: () => ({ model: { supportsPropertyCommands: () => false, activity: { supported: () => false } } }),
    useViewport: () => ({ snapshot: { info, layout: {} } }),
    useDatabaseRow: () => ({
      window: { info, rows: [{ row: rowData }], rowOrigin: { individual: false, databaseCached: true, databaseHasRow: true } },
    }),
  };
});

const common = {
  identity: { issuer: "https://example.test", instanceId: "test", userId: "user" },
  databaseId: "db",
  online: false,
  weekStartsOn: 1,
  send: vi.fn(),
} as const;
const row = { ...common, rowId: "row", canEdit: true, held: [] };

/** The full page of a row, drawn: what scrolls, and what follows it. */
function itemPage(renderSurface = vi.fn()) {
  const { type, props } = DatabaseRowPage({ ...row, pages: new Map(), offline: true, renderSurface });
  expect(type).toBe(ItemPage);
  // Around it is only what its sections ask where they stand.
  const page = ItemPage(props).props.children;
  const drawn = Children.toArray(page.props.children) as { type: unknown; props: { contentContainerStyle: object; children: ReactNode } }[];
  // It only measures the keyboard.
  return drawn.filter((child) => child.type !== "Viewport");
}

// The parent is the safe-area slot, which can be much narrower than useWindowDimensions().
function expectPaneWidth(style: object) {
  expect(style).toMatchObject({ width: "100%", minWidth: 0 });
  expect(Object.keys(style)).not.toContain("maxWidth");
  expect(Object.keys(style).filter((key) => /^(padding|margin)(Horizontal|Left|Right|Start|End)?$/.test(key))).toEqual([]);
}

it("lets the document scroll content and native editor fill the same pane", () => {
  const scroll = PaneScroll({ label: "Document", initialOffset: 0, saveOffset: vi.fn(), children: null });
  expectPaneWidth(scroll.props.contentContainerStyle);
  const editor = DocumentInputPrototypeScreen();
  expect(editor.type).toBe("SafeAreaView");
  expectPaneWidth(editor.props.children.props.style);
});

it("fills the page with the database and row reader, keeping the properties inspector inset", () => {
  const database = DatabasePage({ ...common, title: "Database", openRow: vi.fn(), inspectRow: vi.fn(), selectView: vi.fn(), canEditRow: () => true });
  const page = database.type(database.props);
  expectPaneWidth(Object.assign({}, ...page.props.style));
  const [full] = itemPage();
  expectPaneWidth(full!.props.contentContainerStyle);
  const hasReader = (node: ReactNode): boolean =>
    Children.toArray(node).some((child) => isValidElement<{ children?: ReactNode }>(child) && (child.type === "Reader" || hasReader(child.props.children)));
  expect(hasReader(full!.props.children)).toBe(true);
  const preview = DatabaseRowPage({ ...row, openFull: vi.fn() });
  const pane = InspectorPane({ width: 320, height: 600, onSelect: vi.fn(), children: preview });
  expect(Object.assign({}, ...pane.props.style)).toMatchObject({ paddingHorizontal: layout.sidebarRow.horizontalInset });
  // The pane supplies the horizontal inset once, so preview headers line up with the other tabs.
  expect(preview.props.contentContainerStyle).not.toHaveProperty("padding");
  expect(preview.props.contentContainerStyle).not.toHaveProperty("paddingHorizontal");
  expect(preview.props.contentContainerStyle.paddingBottom).toBeGreaterThan(0);
  expect(hasReader(preview.props.children)).toBe(false);
});

it.each(["file", "notebook", "whiteboard"])("keeps a %s row canvas outside the properties scroller", (pageType) => {
  rowData.pageType = pageType;
  try {
    const renderSurface = vi.fn(() => "Canvas");
    const [properties, canvas] = itemPage(renderSurface);
    expect(renderSurface).toHaveBeenCalledWith("row", pageType, true);
    expectPaneWidth(properties!.props.contentContainerStyle);
    expect(canvas!.props.children).toBe("Canvas");
  } finally {
    rowData.pageType = "document";
  }
});

it.each([
  [640, 480, "sideBySide", 320],
  [834, 1194, "stacked", 834],
  [1194, 834, "sideBySide", 597],
  [1366, 1024, "sideBySide", 683],
] as const)("uses the available pane at %i × %i", (width, height, arrangement, paneWidth) => {
  const split = paneArrangement(width, height);
  expect(split).toBe(arrangement);
  const available = split === "sideBySide" ? width / 2 : width;
  const title = { id: "title", name: "Name", type: "title", position: 0, config: {} } as const;
  const [column] = tableColumns([title], [{ propertyId: title.id, width: 900 }], available, 1);
  expect(column).toMatchObject({ pinned: true, width: Math.floor(paneWidth * 0.53) });
});

it("applies the page frame's gutter once, to the content of every page, and not to the pane itself", () => {
  frame.inset = layout.pageGutter.regular;
  try {
    const scroll = PaneScroll({ label: "Document", initialOffset: 0, saveOffset: vi.fn(), children: null });
    expect(scroll.props.contentContainerStyle).toMatchObject({ width: "100%", minWidth: 0, paddingHorizontal: frame.inset });
    const database = DatabasePage({ ...common, title: "Database", openRow: vi.fn(), inspectRow: vi.fn(), selectView: vi.fn(), canEditRow: () => true });
    const page = database.type(database.props);
    // The page fills the pane: the title, the toolbar and the views take the gutter, as the document does.
    expect(Object.assign({}, ...page.props.style)).not.toHaveProperty("paddingHorizontal");
    const [title] = Children.toArray(page.props.children) as { props: { style: object[] } }[];
    expect(Object.assign({}, ...title.props.style)).toMatchObject({ paddingHorizontal: frame.inset });
    const [full] = itemPage();
    expect(full!.props.contentContainerStyle).toMatchObject({ width: "100%", paddingHorizontal: frame.inset });
    // The inspector's preview ignores the frame: its pane supplies the inset.
    const preview = DatabaseRowPage({ ...row, openFull: vi.fn() });
    expect(preview.props.contentContainerStyle).not.toHaveProperty("paddingHorizontal");
  } finally {
    frame.inset = 0;
  }
});
