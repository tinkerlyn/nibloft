import { cloneElement, createContext, isValidElement, useContext, type ReactNode } from "react";
import { act } from "react";
import { onTestFinished, vi } from "vitest";
import { createRequire } from "node:module";
import { tIn, type MessageKey } from "../../src/reuse/i18n";

/**
 * Renders the Library, Graph and saved-search screens with the real React DOM renderer, native components replaced by recorders.
 * `tree()` reads the recording the way VoiceOver walks it: in document order, skipping hidden subtrees and the text inside a button.
 */
export type Props = {
  children?: unknown;
  style?: unknown;
  accessibilityLabel?: string;
  accessibilityRole?: string;
  accessibilityState?: { selected?: boolean; disabled?: boolean };
  accessibilityValue?: { text: string };
  accessibilityHint?: string;
  accessible?: boolean;
  disabled?: boolean;
  prompt?: string;
  numberOfLines?: number;
  maxFontSizeMultiplier?: number;
  allowFontScaling?: boolean;
  data?: unknown[];
  ListHeaderComponent?: ReactNode;
  ListEmptyComponent?: ReactNode;
  ListFooterComponent?: ReactNode;
  renderItem?: (props: { item: unknown }) => ReactNode;
  onPress?: () => void;
  onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
  onInput?: (event: { nativeEvent: { text: string } }) => void;
  onCommand?: (event: { nativeEvent: { command: string } }) => void;
  accessibilityElementsHidden?: boolean;
  importantForAccessibility?: string;
};
export type Entry = { kind: string; props: Props; hidden: boolean; inButton: boolean };

const state = vi.hoisted(() => ({
  locale: "en" as "en" | "fr" | "de",
  scheme: "light" as "light" | "dark",
  scale: 1,
  width: 1024,
  frame: [] as Entry[],
  sheet: vi.fn(),
  alert: vi.fn(),
  prompt: vi.fn(),
  announce: vi.fn(),
}));
export const ui = state;
const hiddenContext = createContext(false);
const buttonContext = createContext(false);

function record(kind: string) {
  return function Native(props: Props) {
    const hidden = useContext(hiddenContext);
    const inButton = useContext(buttonContext);
    const hides = props.accessibilityElementsHidden === true || props.importantForAccessibility === "no-hide-descendants";
    ui.frame.push({ kind, props, hidden: hidden || hides, inButton });
    if (kind === "list")
      return (
        <>
          {props.ListHeaderComponent}
          {props.data?.length ? props.data.map((item, index) => <Row key={index} props={props} item={item} />) : props.ListEmptyComponent}
          {props.ListFooterComponent}
        </>
      );
    if (kind === "view" && hides) return <hiddenContext.Provider value>{props.children as ReactNode}</hiddenContext.Provider>;
    if (kind === "button" && props.accessible !== false) return <buttonContext.Provider value>{props.children as ReactNode}</buttonContext.Provider>;
    return kind === "text" ? null : (props.children as ReactNode);
  };
}
function Row({ props, item }: { props: Props; item: unknown }) {
  return <>{props.renderItem!({ item })}</>;
}

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  View: record("view"),
  Pressable: record("button"),
  Text: record("text"),
  FlatList: record("list"),
  Alert: { alert: ui.alert, prompt: ui.prompt },
  ActionSheetIOS: { showActionSheetWithOptions: ui.sheet },
  AccessibilityInfo: { announceForAccessibility: ui.announce },
  findNodeHandle: () => 1,
  useWindowDimensions: () => ({ fontScale: ui.scale, width: ui.width, height: 768 }),
  StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
}));
vi.mock("../../modules/shell", () => ({
  NativeSearchField: record("field"),
  NativeSearchGlyph: record("glyph"),
  NativeShellSymbol: record("symbol"),
}));
vi.mock("../../modules/popover", () => ({ NativeMenuButton: record("menu") }));
vi.mock("../../src/shell/GutterFrame", () => ({ usePageInsetStyle: () => ({}) }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: ui.scheme, locale: ui.locale, dateOrder: undefined, t }),
}));
export const t = (key: MessageKey, params?: Record<string, string | number>) => tIn(ui.locale, key, params);

const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as { createRoot(container: unknown): { render(node: ReactNode): void; unmount(): void } };

export function resetUi() {
  ui.locale = "en";
  ui.scheme = "light";
  ui.scale = 1;
  ui.width = 1024;
  ui.sheet.mockReset();
  ui.alert.mockReset();
  ui.prompt.mockReset();
  ui.announce.mockReset();
}

export function mount() {
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
  });
  onTestFinished(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
  let current: ReactNode = null;
  let tick = 0;
  function Frame({ children }: { tick: number; children: ReactNode }) {
    ui.frame = [];
    return <>{children}</>;
  }
  // A full re-render rebuilds `ui.frame` in document order after any state change.
  const paint = () => act(async () => root.render(<Frame tick={++tick}>{isValidElement(current) ? cloneElement(current) : current}</Frame>));
  // Let the reads of the stub replica settle, then paint once more so that `ui.frame` holds exactly one complete render.
  const refresh = async () => {
    await paint();
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    await paint();
  };
  return {
    async render(node: ReactNode) {
      current = node;
      await refresh();
    },
    refresh,
  };
}

export function flat(style: unknown): Record<string, unknown> {
  const rules = typeof style === "function" ? style({ pressed: false }) : style;
  if (Array.isArray(rules)) return Object.assign({}, ...rules.map(flat));
  return (rules ?? {}) as Record<string, unknown>;
}

export const entries = (kind: string) => ui.frame.filter((entry) => entry.kind === kind);
export const visibleButtons = () => entries("button").filter(({ props, hidden }) => !hidden && props.accessible !== false);
export const button = (label: string) => {
  const found = visibleButtons().find(({ props }) => props.accessibilityLabel === label);
  if (!found) throw new Error("No button named " + label + " in " + JSON.stringify(tree()));
  return found.props;
};
export const buttonStarting = (prefix: string) => visibleButtons().find(({ props }) => props.accessibilityLabel?.startsWith(prefix))?.props;

const textOf = (children: unknown): string => (Array.isArray(children) ? children.map(textOf).join("") : children == null ? "" : String(children));

/** The accessibility tree as one line per element, in reading order. */
export function tree() {
  return ui.frame.flatMap(({ kind, props, hidden, inButton }) => {
    if (hidden) return [];
    if (kind === "field") return ["search: " + props.prompt];
    if (kind === "button" && props.accessible !== false) {
      const state = [props.accessibilityState?.selected ? "selected" : "", props.accessibilityState?.disabled || props.disabled ? "disabled" : ""].filter(
        Boolean,
      );
      const value = props.accessibilityValue?.text ? " = " + props.accessibilityValue.text : "";
      return [`${props.accessibilityRole}: ${props.accessibilityLabel}${value}${state.length ? " (" + state.join(", ") + ")" : ""}`];
    }
    if (kind === "text" && !inButton) return [`${props.accessibilityRole === "header" ? "header" : "text"}: ${textOf(props.children)}`];
    return [];
  });
}

/** Everything that must grow with the text size: no fixed height, no line limit, no opt-out of scaling. */
export function growsWithText() {
  const problems: string[] = [];
  for (const { kind, props, hidden } of ui.frame) {
    if (hidden) continue;
    const style = flat(props.style);
    if (kind === "text") {
      if (props.numberOfLines !== undefined) problems.push("numberOfLines on " + textOf(props.children));
      if (props.maxFontSizeMultiplier !== undefined) problems.push("maxFontSizeMultiplier on " + textOf(props.children));
      if (props.allowFontScaling === false) problems.push("allowFontScaling off on " + textOf(props.children));
    }
    if (kind === "button" && props.accessible !== false) {
      if ("height" in style || "maxHeight" in style) problems.push("fixed height on " + props.accessibilityLabel);
      if (!(Number(style.minHeight) >= 44)) problems.push("target under 44 points: " + props.accessibilityLabel);
      if (kind === "button" && !(Number(style.minWidth ?? 44) >= 44) && style.width !== undefined && Number(style.width) < 44)
        problems.push("narrow " + props.accessibilityLabel);
    }
  }
  return problems;
}

export async function tap(view: ReturnType<typeof mount>, label: string) {
  await act(async () => button(label).onPress!());
  await view.refresh();
}
