import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { DatabasePage } from "../src/database/DatabasePage";
import { DatabaseRowPage } from "../src/database/DatabaseRowPage";
import { tableColumns } from "../src/database/table/columns";
import { layout, paneArrangement } from "../src/design/tokens";
import { DocumentInputPrototypeScreen } from "../src/document/input/DocumentInputPrototypeScreen";
import { InspectorPane } from "../src/shell/InspectorPane";
import { PaneScroll } from "../src/tabs/PaneScroll";

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useEffect: () => {},
  useLayoutEffect: () => {},
  useMemo: (get: () => unknown) => get(),
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [typeof initial === "function" ? initial() : initial, vi.fn()],
}));
vi.mock("react-native", () => ({
  View: "View",
  ScrollView: "ScrollView",
  Text: "Text",
  Pressable: "Pressable",
  StyleSheet: { create: (rules: object) => rules, hairlineWidth: 0.5 },
  useColorScheme: () => "light",
  useWindowDimensions: () => ({ width: 1366, fontScale: 1 }),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: "SafeAreaView" }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
const frame = vi.hoisted(() => ({ inset: 0 }));
vi.mock("../src/shell/GutterFrame", () => ({
  usePageInset: () => frame.inset,
  usePageInsetStyle: () => (frame.inset ? { paddingHorizontal: frame.inset } : undefined),
}));
vi.mock("../modules/document-input", () => ({}));
vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));
vi.mock("../modules/shell", () => ({ NativeShellSymbol: "Symbol" }));
vi.mock("../modules/popover", () => ({ NativeSegmented: "Segmented", NativeMenuButton: "Menu" }));
vi.mock("../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ t: (key: string) => key, scheme: "light", locale: "en" }) }));
vi.mock("../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => undefined }));
vi.mock("../src/plugins/fallback/PluginPage", () => ({}));
vi.mock("../src/sync/native", () => ({ nativePageId: vi.fn() }));
vi.mock("../src/document/read/DocumentReader", () => ({ DocumentReader: "Reader", useDocumentEditable: () => false }));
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
    useDatabase: () => ({ model: { supportsPropertyCommands: () => false } }),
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
  const full = DatabaseRowPage({ ...row, pages: new Map(), offline: true, renderSurface: vi.fn() });
  expectPaneWidth(full.props.contentContainerStyle);
  const hasReader = (node: ReactNode) => Children.toArray(node).some((child) => isValidElement(child) && child.type === "Reader");
  expect(hasReader(full.props.children)).toBe(true);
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
    const full = DatabaseRowPage({ ...row, pages: new Map(), offline: true, renderSurface });
    expect(renderSurface).toHaveBeenCalledWith("row", pageType);
    const [properties, canvas] = full.props.children;
    expectPaneWidth(properties.props.contentContainerStyle);
    expect(canvas).toBe("Canvas");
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
    const full = DatabaseRowPage({ ...row, pages: new Map(), offline: true, renderSurface: vi.fn() });
    expect(full.props.contentContainerStyle).toMatchObject({ width: "100%", paddingHorizontal: frame.inset });
    // The inspector's preview ignores the frame: its pane supplies the inset.
    const preview = DatabaseRowPage({ ...row, openFull: vi.fn() });
    expect(preview.props.contentContainerStyle).not.toHaveProperty("paddingHorizontal");
  } finally {
    frame.inset = 0;
  }
});
