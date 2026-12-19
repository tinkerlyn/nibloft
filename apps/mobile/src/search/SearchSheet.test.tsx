import { expect, it, vi } from "vitest";
import { SearchSheet } from "./SearchSheet";
import type { SyncEngine } from "../sync";

const hooks = vi.hoisted(() => ({ state: undefined as Map<number, unknown> | undefined, index: 0 }));
vi.mock("../library/SavedSearchMenu", () => ({
  SavedSearchMenu: "SavedSearchMenu",
  useSavedSearchList: (source: unknown) =>
    source && {
      searches: [
        { id: "one", name: "First", query: "first query", filters: {} },
        { id: "two", name: "Second", query: "second query", filters: { kind: "database" } },
      ],
    },
}));

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useEffect: () => undefined,
  useState: (initial: unknown) => {
    if (!hooks.state) return [initial, vi.fn()];
    const slot = hooks.index++;
    if (!hooks.state.has(slot)) hooks.state.set(slot, initial);
    return [hooks.state.get(slot), (value: unknown) => hooks.state?.set(slot, value)];
  },
  useRef: (initial: unknown) => ({ current: initial }),
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: {},
  Image: "Image",
  Modal: "Modal",
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  Text: "Text",
  View: "View",
  useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: "SafeAreaView" }));
vi.mock("../../modules/shell", () => ({ NativeSearchField: "SearchField", NativeSearchGlyph: "SearchGlyph", NativeSheetContent: "Sheet" }));
vi.mock("../account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ scheme: "light", t: (key: string) => key }) }));
vi.mock("../icons/images", () => ({ useCustomIconImages: () => new Map(), useWantCustomIcons: () => undefined }));

it("clears the parent on swipe even when only the request-close event arrives", () => {
  const close = vi.fn();
  const sheet = SearchSheet({ offline: false, actions: [], run: vi.fn(), open: vi.fn(), close });
  sheet.props.onRequestClose();
  expect(close).toHaveBeenCalledTimes(1);
  sheet.props.onDismiss();
  expect(close).toHaveBeenCalledTimes(1);
});

it("navigates saved searches with the native arrow and Return commands", () => {
  const close = vi.fn();
  const engine = { savedSearches: { supported: () => true } } as SyncEngine;
  const render = () => {
    hooks.index = 0;
    return SearchSheet({ engine, offline: true, actions: [], run: vi.fn(), open: vi.fn(), close });
  };
  function field(node: unknown): ((action: string) => void) | undefined {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.map(field).find(Boolean);
    const element = node as { type?: string; props?: { onCommand?(event: { nativeEvent: { command: string } }): void; children?: unknown } };
    if (element.type === "SearchField") return (command) => element.props?.onCommand?.({ nativeEvent: { command } });
    return field(element.props?.children);
  }
  hooks.state = new Map();
  try {
    field(render())!("next");
    field(render())!("open");
    expect(hooks.state.get(0)).toBe("second query");
    expect(hooks.state.get(1)).toEqual({ kind: "database" });
    expect(close).not.toHaveBeenCalled();
  } finally {
    hooks.state = undefined;
  }
});
