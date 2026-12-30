import { createRequire } from "node:module";
import { act, useId, useLayoutEffect, type ComponentProps, type ReactNode } from "react";
import { expect, it, onTestFinished, vi } from "vitest";
import { DatabaseToolbar } from "../../src/database/DatabaseToolbar";
import { newRowChoices } from "../../src/database/rowActions";
import { tableColumns } from "../../src/database/table/columns";
import { colors, hitTarget, space, type Scheme } from "../../src/design/tokens";
import { tIn, type MessageKey } from "../../src/reuse/i18n";
import { property } from "./fixture";

type Props = {
  children?: ReactNode;
  label?: string;
  title?: string;
  style?: unknown;
  menu?: string;
  onPress?: () => void;
  onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
  onMenuAction?: (event: { nativeEvent: { id: string } }) => void;
  onContentWidth?: (event: { nativeEvent: { width: number } }) => void;
  onSelect?: (event: { nativeEvent: { id: string } }) => void;
};
const ui = vi.hoisted(() => ({ nodes: new Map<string, { kind: string; props: Props }>(), scheme: "light" as Scheme }));
function record(kind: string) {
  return function Native(props: Props) {
    const id = useId();
    useLayoutEffect(() => {
      ui.nodes.set(id, { kind, props });
      return () => {
        ui.nodes.delete(id);
      };
    }, [id, props]);
    return kind === "text" ? null : props.children;
  };
}

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  Pressable: record("pressable"),
  View: record("view"),
  Text: record("text"),
  StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5, absoluteFill: { position: "absolute" } },
}));
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: record("symbol") }));
vi.mock("../../modules/popover", () => ({ NativeMenuButton: record("menu"), NativeSegmented: record("segments") }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ scheme: ui.scheme, t }) }));
const t = (key: MessageKey) => tIn("fr", key);
const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as { createRoot(container: unknown): { render(node: ReactNode): void; unmount(): void } };
function mount(scheme: Scheme = "light") {
  ui.scheme = scheme;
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
  const views = ["Cours", "Devoirs", "Examens"].map((name, position) => ({ id: String(position), name, position, type: "table" as const, config: {} }));
  const props = {
    info: { views, view: views[0]! },
    scale: 1,
    selectView: vi.fn(),
    addView: vi.fn(),
    rowChoices: newRowChoices(t, []),
    insert: vi.fn(),
    moreMenu: JSON.stringify([{ id: "settings", title: t("mobileView.settings") }]),
    showPanel: vi.fn(),
  };
  return {
    ...props,
    show: (changes: Partial<ComponentProps<typeof DatabaseToolbar>> = {}) => act(async () => root.render(<DatabaseToolbar {...props} {...changes} />)),
    /** The room for the views, beside the actions. */
    resize: (width: number, actions = 150) =>
      act(async () => {
        const [buttons, row] = nodes("view").filter((view) => view.onLayout);
        buttons!.onLayout!({ nativeEvent: { layout: { width: actions } } });
        row!.onLayout!({ nativeEvent: { layout: { width: width + actions + space[1] } } });
      }),
  };
}

function nodes(kind: string) {
  return [...ui.nodes.values()].filter((node) => node.kind === kind).map((node) => node.props);
}
function style(props: Props, pressed = false) {
  const rules = typeof props.style === "function" ? props.style({ pressed }) : props.style;
  return Array.isArray(rules) ? Object.assign({}, ...rules) : rules;
}
const menu = (label: string) => nodes("menu").find((button) => button.label === label);
const pick = (button: Props, id: string) => button.onMenuAction!({ nativeEvent: { id } });

it.each(["light", "dark"] as const)("uses the same neutral New row and More controls in %s, preserving direct and typed creation", async (scheme) => {
  const toolbar = mount(scheme);
  await toolbar.show();
  const color = colors.labelSecondary[scheme];
  const label = t("table.newRow");
  const direct = nodes("pressable")[0]!;
  expect(direct).toMatchObject({ accessibilityRole: "button", accessibilityLabel: label, disabled: false });
  expect(style(direct)).toMatchObject({ minWidth: 44, minHeight: 44, maxWidth: "100%" });
  expect(style(direct, true)).toMatchObject({ backgroundColor: colors.fillPressed[scheme] });
  expect(nodes("symbol")[0]).toMatchObject({ name: "plus", color });
  expect(style(nodes("text").find((node) => node.children === label)!)).toMatchObject({ color });
  direct.onPress!();
  expect(toolbar.insert).toHaveBeenCalledExactlyOnceWith("document");

  const rowChoices = newRowChoices(t, ["notebook"], true);
  await toolbar.show({ rowChoices });
  expect(nodes("pressable")).toHaveLength(0);
  expect(menu(label)).toMatchObject({ title: label, symbol: "plus", color, menu: JSON.stringify(rowChoices) });
  expect(nodes("text").find((node) => node.children === label)).toMatchObject({ accessible: false, accessibilityElementsHidden: true });
  pick(menu(label)!, "notebook");
  pick(menu(label)!, "file");
  expect(toolbar.insert.mock.calls).toEqual([["document"], ["notebook"], ["file"]]);
  const more = menu(t("mobileSidebar.more"))!;
  expect(more).toMatchObject({ symbol: "ellipsis", color });
  expect(style(more)).toMatchObject({ width: 44, minHeight: 44 });
  pick(more, "settings");
  expect(toolbar.showPanel).toHaveBeenCalledExactlyOnceWith("settings");
});

it("keeps the reason spoken and removes unavailable actions when creation and view configuration are denied", async () => {
  const toolbar = mount();
  const reason = t("mobileDatabase.readOnly");
  await toolbar.show({ rowChoices: newRowChoices(t, ["notebook"]), disabledReason: reason, moreMenu: "[]", addView: undefined });
  expect(nodes("pressable")[0]).toMatchObject({ disabled: true, accessibilityState: { disabled: true }, accessibilityHint: reason, onPress: undefined });
  expect(nodes("menu")).toHaveLength(1);
  expect(JSON.parse(nodes("menu")[0]!.menu!)).toHaveLength(3);
  expect(toolbar.insert).not.toHaveBeenCalled();
});

it("uses the current pane width even without a native size event, then responds to measurement, localization and Dynamic Type", async () => {
  const toolbar = mount();
  await toolbar.show();
  await toolbar.resize(150);
  const views = nodes("menu").find(({ label }) => label?.includes("Cours"))!;
  expect(views).toMatchObject({ title: "Cours", symbol: "chevron.down", color: colors.labelSecondary.light });
  expect(JSON.parse(views.menu!)[0]).toMatchObject({ id: "0", symbol: "checkmark" });
  pick(views, "0");
  pick(views, "2");
  pick(views, "add-view");
  expect(toolbar.selectView).toHaveBeenCalledExactlyOnceWith("2");
  expect(toolbar.addView).toHaveBeenCalledOnce();
  await toolbar.resize(400);
  const segments = nodes("segments")[0]!;
  expect(style(segments)).toMatchObject({ height: 44, maxWidth: "100%" });
  expect(style(segments).width).toBeGreaterThanOrEqual(3 * hitTarget.min);
  segments.onSelect!({ nativeEvent: { id: "1" } });
  expect(toolbar.selectView).toHaveBeenLastCalledWith("1");
  await act(async () => segments.onContentWidth!({ nativeEvent: { width: 410 } }));
  expect(nodes("segments")).toHaveLength(0);
  await toolbar.resize(500);
  expect(nodes("segments")).toHaveLength(1);
  await toolbar.show({ scale: 2 });
  expect(nodes("segments")).toHaveLength(0);
  const view = { ...toolbar.info.view, name: "Séminaire de littérature comparée ".repeat(5) };
  await toolbar.show({ info: { view, views: [view] } });
  expect(nodes("segments")).toHaveLength(0);
  expect(nodes("menu").some(({ label }) => label?.includes(view.name))).toBe(true);
});

it("gives the name of the view all the room it takes, and moves the actions to a second line before it is cut", async () => {
  const toolbar = mount();
  const views = ["WEB table", "Board", "List", "Calendar", "Timeline"].map((name, position) => ({
    ...toolbar.info.view,
    position,
    id: String(position),
    name,
  }));
  await toolbar.show({ info: { views, view: views[0]! } });
  await toolbar.resize(500);
  const containing = (type: string) =>
    nodes("view").find(({ children }) => [children].flat().some((child) => (child as { type?: { name: string } } | undefined)?.type?.name === type))!;
  // The box of the names is as wide as they are, not a fixed width, and the row wraps.
  expect(style(containing("PageMenu"))).toMatchObject({ flexBasis: "auto", flexGrow: 1, maxWidth: "100%" });
  expect(style(containing("PageMenu"))).not.toHaveProperty("flexShrink");
  expect(nodes("view").map((view) => style(view))).toContainEqual(expect.objectContaining({ flexDirection: "row", flexWrap: "wrap" }));
  // What is reserved for UIKit's button: the symbol and the 3 points that the button takes on top of its parts.
  expect(nodes("view").map((view) => style(view)?.width)).toContain(22);
  expect(nodes("text").find((node) => node.children === "WEB table")).toMatchObject({ numberOfLines: 1 });
});

it("decides by the row and its actions, not by where they are, so that segments and menu don't take turns", async () => {
  const toolbar = mount();
  const view = { ...toolbar.info.view, name: "Séminaire de littérature" };
  await toolbar.show({ info: { view, views: [view] } });
  await toolbar.resize(100, 200);
  expect([nodes("segments").length, menu(t("view.tabs") + ", " + view.name)?.title]).toEqual([0, view.name]);
  await toolbar.resize(400, 200);
  expect(nodes("segments")).toHaveLength(1);
});

it("keeps the native menu for many views, with the localized fallback name and the view cap intact", async () => {
  const toolbar = mount();
  const views = Array.from({ length: 64 }, (_, position) => ({ ...toolbar.info.view, position, id: String(position), name: "" }));
  await toolbar.show({ info: { views, view: views[0]! } });
  await toolbar.resize(1024);
  expect(nodes("segments")).toHaveLength(0);
  const viewsButton = menu(t("view.tabs") + ", " + t("view.table"))!;
  expect(JSON.parse(viewsButton.menu!).at(-1)).toMatchObject({ id: "add-view", disabled: true });
});

it("leaves three hit targets in a narrow pinned title even with a tiny saved width", () => {
  const [column] = tableColumns([property("title", "title")], [{ propertyId: "title", width: 60 }], 280, 1);
  expect(column!.width).toBeGreaterThanOrEqual(3 * hitTarget.min + 1);
});
