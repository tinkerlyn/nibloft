import { expect, it, vi } from "vitest";
import { SearchSheet } from "./SearchSheet";

vi.mock("react", async (load) => ({
  ...(await load<typeof import("react")>()),
  useEffect: () => undefined,
  useState: (initial: unknown) => [initial, vi.fn()],
  useRef: (initial: unknown) => ({ current: initial }),
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: {},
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

it("clears the parent on swipe even when only the request-close event arrives", () => {
  const close = vi.fn();
  const sheet = SearchSheet({ offline: false, actions: [], run: vi.fn(), open: vi.fn(), close });
  sheet.props.onRequestClose();
  expect(close).toHaveBeenCalledTimes(1);
  sheet.props.onDismiss();
  expect(close).toHaveBeenCalledTimes(1);
});
