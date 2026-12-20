import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { act, useId, useLayoutEffect, useSyncExternalStore, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { MenuButton, PopUpButton, SearchField, SegmentedControl, Stepper, nativeMenu } from "../../modules/controls";
import { Choices } from "../../src/account/preferences/SettingsUI";
import { ReaderPreferences } from "../../src/account/preferences/ReaderPreferences";
import { OfflineSettings } from "../../src/downloads/OfflineSettings";
import { emptyView } from "../../src/downloads/model";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import type { ServerProfile } from "../../src/connection/types";
import { useTemplateGallery } from "../../src/gallery/useTemplateGallery";
import { TemplateGallery } from "../../src/gallery/TemplateGallery";
import { builtins } from "../../src/gallery/builtins.generated";
import { CoverSheet } from "../../src/page-actions/CoverSheet";
import { TasksView } from "../../src/tasks/TasksView";
import { COVER_SOURCES } from "../../src/reuse/covers";
import { LOCALES, tIn, type Locale } from "../../src/reuse/i18n";
import { colors, space, typeScale, typography } from "../../src/design/tokens";

type Props = Record<string, unknown> & { style?: unknown };
const native = vi.hoisted(() => ({
  fontScale: 1,
  locale: "en" as Locale,
  scheme: "light",
  elements: new Map<string, { kind: string; props: Record<string, unknown> }>(),
}));

function record(kind: string) {
  return function Native(props: Props) {
    const id = useId();
    useLayoutEffect(() => {
      native.elements.set(id, { kind, props });
      return () => {
        native.elements.delete(id);
      };
    }, [id, props]);
    return kind === "view" ? (props.children as ReactNode) : null;
  };
}

vi.mock("react-native", () => ({
  View: record("view"),
  ScrollView: record("view"),
  Pressable: record("view"),
  FlatList: ({ ListHeaderComponent }: { ListHeaderComponent: ReactNode }) => ListHeaderComponent,
  AppState: { addEventListener: () => ({ remove() {} }) },
  Text: record("text"),
  Switch: record("switch"),
  TextInput: record("input"),
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 0.5 },
  useWindowDimensions: () => ({ width: 375, fontScale: native.fontScale }),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: record("view") }));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("../../src/connection/runtime", () => ({ connection: {} }));
vi.mock("../../src/account/preferences/runtime", () => ({ subscribeEmpty: () => () => {} }));
vi.mock("../../src/design/Sheet", () => ({ Sheet: record("view") }));
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: record("symbol"), NativeSheetBar: record("bar"), NativeTaskKeys: record("keys") }));
vi.mock("../../modules/popover", () => ({ NativePopoverAnchor: record("popover") }));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  return { useAccountPresentation: () => ({ scheme: native.scheme, locale: native.locale, t: tIn.bind(null, native.locale) }) };
});
vi.mock("../../modules/controls/native", () => ({
  NativeSegmentedControl: record("segmented"),
  NativeMenuButton: record("menu"),
  NativeStepper: record("stepper"),
  NativeSearchField: record("search"),
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});

const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as {
  createRoot: (container: unknown) => { render: (node: ReactNode) => void; unmount: () => void };
};

afterEach(() => {
  native.elements.clear();
  native.fontScale = 1;
  native.locale = "en";
  native.scheme = "light";
  vi.unstubAllGlobals();
});

function mount() {
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
    textContent: "",
  });
}

function only(kind: string) {
  const found = [...native.elements.values()].filter((element) => element.kind === kind);
  expect(found).toHaveLength(1);
  return found[0]!.props as Record<string, (event: { nativeEvent: unknown }) => void> & Record<string, unknown>;
}

function flatStyle(style: unknown): Record<string, unknown> {
  return Array.isArray(style) ? Object.assign({}, ...style.map(flatStyle)) : ((style as Record<string, unknown> | undefined) ?? {});
}

async function render(node: ReactNode) {
  const root = mount();
  await act(async () => root.render(node));
  return root;
}

it("drives a UISegmentedControl from a value and reports only real changes", async () => {
  const onChange = vi.fn();
  const choices = [
    { label: "By page", value: "page" },
    { label: "By date", value: "date" },
  ] as const;
  const root = await render(<SegmentedControl label="Group" choices={choices} value="date" onChange={onChange} />);
  const props = only("segmented");
  expect(props).toMatchObject({ label: "Group", labels: ["By page", "By date"], selectedIndex: 1, enabled: true });
  await act(async () => props.onChange!({ nativeEvent: { index: 1 } }));
  expect(onChange).not.toHaveBeenCalled();
  await act(async () => props.onChange!({ nativeEvent: { index: 0 } }));
  expect(onChange).toHaveBeenCalledWith("page");
  await act(async () => props.onChange!({ nativeEvent: { index: 7 } }));
  expect(onChange).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
});

it("takes the size UIKit reports, so the control keeps system metrics at every text size", async () => {
  const root = await render(<SegmentedControl label="Group" choices={[{ label: "A", value: 1 }]} value={1} onChange={() => {}} />);
  expect(flatStyle(only("segmented").style)).toMatchObject({ width: 160, height: 32 });
  await act(async () => only("segmented").onIntrinsicSize!({ nativeEvent: { width: 212, height: 41 } }));
  expect(flatStyle(only("segmented").style)).toMatchObject({ width: 212, height: 41 });
  await act(async () => root.unmount());
});

it("serialises a pull-down menu with toggles, a single-selection submenu and inline sections", () => {
  expect(
    nativeMenu([
      { type: "menu", title: "", inline: true, children: [{ id: "mine", title: "Mentioning me", symbol: "at", checked: true }] },
      { type: "menu", title: "Space", subtitle: "All spaces", single: true, children: [{ id: "space:", title: "All spaces", checked: false }] },
      { id: "trash", title: "Move to trash", destructive: true },
    ]),
  ).toEqual([
    {
      type: "menu",
      title: "",
      inline: true,
      children: [{ type: "action", id: "mine", title: "Mentioning me", symbol: "at", state: "on" }],
    },
    {
      type: "menu",
      title: "Space",
      subtitle: "All spaces",
      single: true,
      children: [{ type: "action", id: "space:", title: "All spaces", state: "off" }],
    },
    { type: "action", id: "trash", title: "Move to trash", destructive: true },
  ]);
});

it("passes a menu button's configuration to UIKit and routes picks by id", async () => {
  const onPick = vi.fn();
  const root = await render(
    <MenuButton
      title="Filter"
      symbol="line.3.horizontal.decrease"
      variant="tinted"
      items={[{ id: "dated", title: "With a date", checked: false }]}
      onPick={onPick}
    />,
  );
  const props = only("menu");
  expect(JSON.parse(String(props.configuration))).toMatchObject({
    title: "Filter",
    symbol: "line.3.horizontal.decrease",
    style: "tinted",
    textStyle: "subheadline",
    items: [{ type: "action", id: "dated", state: "off" }],
  });
  await act(async () => props.onPick!({ nativeEvent: { id: "dated" } }));
  expect(onPick).toHaveBeenCalledWith("dated");
  await act(async () => root.unmount());
});

it("marks the current value of a pop-up button and ignores unknown or unchanged picks", async () => {
  const onChange = vi.fn();
  const options = [
    { value: "dmy", label: "Day, month, year" },
    { value: "mdy", label: "Month, day, year" },
  ] as const;
  const root = await render(<PopUpButton label="Date order" options={options} value="dmy" onChange={onChange} />);
  const props = only("menu");
  const configuration = JSON.parse(String(props.configuration));
  expect(configuration).toMatchObject({ popup: true, indicator: true, label: "Date order", style: "plain" });
  expect(configuration.items.map((item: { state: string }) => item.state)).toEqual(["on", "off"]);
  await act(async () => props.onPick!({ nativeEvent: { id: "dmy" } }));
  await act(async () => props.onPick!({ nativeEvent: { id: "nope" } }));
  expect(onChange).not.toHaveBeenCalled();
  await act(async () => props.onPick!({ nativeEvent: { id: "mdy" } }));
  expect(onChange).toHaveBeenCalledWith("mdy");
  await act(async () => root.unmount());
});

it("clamps a stepper's value to its range and gives VoiceOver a readable value", async () => {
  const onChange = vi.fn();
  const root = await render(<Stepper label="Focus length" value={25} min={5} max={90} step={5} valueText="25 minutes" onChange={onChange} />);
  const props = only("stepper");
  expect(props).toMatchObject({ label: "Focus length", valueText: "25 minutes", value: 25, minimumValue: 5, maximumValue: 90, stepValue: 5, wraps: false });
  await act(async () => props.onChange!({ nativeEvent: { value: 120 } }));
  expect(onChange).toHaveBeenLastCalledWith(90);
  await act(async () => props.onChange!({ nativeEvent: { value: 30 } }));
  expect(onChange).toHaveBeenLastCalledWith(30);
  await act(async () => root.unmount());
});

it("forwards search field text, submit, key commands and focus, and stretches to its container", async () => {
  const onChangeText = vi.fn();
  const onSubmit = vi.fn();
  const onKeyCommand = vi.fn();
  const onFocusChange = vi.fn();
  const root = await render(
    <SearchField
      placeholder="Search to-dos"
      value=""
      onChangeText={onChangeText}
      onSubmit={onSubmit}
      onKeyCommand={onKeyCommand}
      onFocusChange={onFocusChange}
    />,
  );
  const props = only("search");
  expect(props).toMatchObject({ placeholder: "Search to-dos", label: "Search to-dos", returnKey: "search", autoFocus: false });
  expect(flatStyle(props.style)).toMatchObject({ alignSelf: "stretch", height: 36 });
  await act(async () => {
    props.onChangeText!({ nativeEvent: { text: "water" } });
    props.onSubmit!({ nativeEvent: { text: "water" } });
    props.onKeyCommand!({ nativeEvent: { command: "next" } });
    props.onFocusChange!({ nativeEvent: { focused: true } });
  });
  expect(onChangeText).toHaveBeenCalledWith("water");
  expect(onSubmit).toHaveBeenCalledWith("water");
  expect(onKeyCommand).toHaveBeenCalledWith("next");
  expect(onFocusChange).toHaveBeenCalledWith(true);
  await act(async () => root.unmount());
});

it("exposes a stored size dispatcher on each concrete host, where Expo's Mirror searches", () => {
  const swift = readFileSync(new URL("../../modules/controls/ios/NibloftControlsModule.swift", import.meta.url), "utf8");
  const hosts = [...swift.matchAll(/final class (\w+): ControlsHostView[^\n]*\{([\s\S]*?)^\}/gm)];
  expect(hosts).toHaveLength(4);
  for (const [, name, body] of hosts) {
    expect(body, name).toContain("let onIntrinsicSize = EventDispatcher()");
    expect(body, name).toContain("override var sizeEvent: EventDispatcher { onIntrinsicSize }");
  }
});

function recorded(kind: string) {
  return [...native.elements.values()].filter((element) => element.kind === kind).map((element) => element.props);
}

function resize(width: number) {
  return act(async () => {
    const layout = recorded("view").find((view) => view.onLayout)?.onLayout as (event: unknown) => void;
    layout({ nativeEvent: { layout: { width } } });
  });
}

it("switches between segments and a full row according to the host and measured translated titles", async () => {
  const onChange = vi.fn();
  const options = [
    { label: "Ajustar al ancho", value: "fit-width" },
    { label: "Página completa", value: "fit-page" },
    { label: "100 %", value: 1 },
  ];
  const row = () => <Choices label="Abrir los archivos con" choices={options} value="fit-page" segmented onChange={onChange} />;
  const root = await render(row());
  await resize(370);
  await act(async () => only("segmented").onIntrinsicSize!({ nativeEvent: { width: 325, height: 32 } }));
  expect(flatStyle(only("segmented").style)).toMatchObject({ width: 325, maxWidth: "100%", minHeight: 44 });
  await resize(248);
  expect(recorded("segmented")).toHaveLength(0);
  expect(JSON.parse(String(only("menu").configuration))).toMatchObject({ label: "Abrir los archivos con", valueText: "Página completa" });
  await act(async () => only("menu").onPick!({ nativeEvent: { id: "1" } }));
  expect(onChange).toHaveBeenCalledWith(1);
  await resize(540);
  expect(only("segmented").selectedIndex).toBe(1);
  native.fontScale = typeScale.accessibility;
  await act(async () => root.render(row()));
  expect(recorded("segmented")).toHaveLength(0);
  expect(flatStyle(only("menu").style)).toMatchObject({ width: "100%", height: "100%" });
  await act(async () => root.unmount());
});

it.each(["light", "dark"] as const)("keeps the full date choice visible and accessible in %s mode and distinguishes automatic from unknown", async (scheme) => {
  native.scheme = scheme;
  const onChange = vi.fn();
  const automatic = "Automatique (selon la langue)";
  const choices = [
    { label: automatic, value: null },
    { label: "Jour d’abord : 23/01/2027", value: "dmy" },
  ];
  const row = (value: string | null | undefined, disabled = false) => (
    <Choices label="Ordre de la date" choices={choices} value={value} onChange={onChange} disabled={disabled} />
  );
  const root = await render(row(null));
  const read = () => JSON.parse(String(only("menu").configuration));
  expect(read()).toMatchObject({ valueText: automatic, items: [{ state: "on" }, { state: "off" }] });
  const value = recorded("text").find((props) => props.children === automatic);
  expect(value?.numberOfLines).toBeUndefined();
  expect(flatStyle(value?.style)).toMatchObject({ flexShrink: 1, color: colors.tint[scheme] });
  expect(recorded("view").some(({ style }) => flatStyle(style).flexWrap === "wrap")).toBe(true);
  await act(async () => root.render(row(undefined, true)));
  expect(read()).toMatchObject({ disabled: true, items: [{ state: "off" }, { state: "off" }] });
  await act(async () => only("menu").onPick!({ nativeEvent: { id: "null" } }));
  expect(onChange).not.toHaveBeenCalled();
  await act(async () => root.render(row("dmy")));
  await act(async () => only("menu").onPick!({ nativeEvent: { id: "null" } }));
  expect(onChange).toHaveBeenCalledWith(null);
  await act(async () => root.unmount());
});

it("shows reader values at accessibility sizes and saves only the chosen local field", async () => {
  native.fontScale = 2.5;
  const save = vi.fn();
  const root = await render(<ReaderPreferences input={{ defaultZoom: 1.25, defaultColor: "green" }} save={save} />);
  const menus = recorded("menu").map((props) => JSON.parse(String(props.configuration)));
  expect(menus.map(({ label, valueText }) => [label, valueText])).toEqual([
    ["Open files at", "125%"],
    ["Quotes go to", "The page open beside the file"],
    ["Color of new highlights", "Green"],
  ]);
  const inputs = recorded("input");
  expect(inputs).toHaveLength(8);
  expect(inputs[0]).toMatchObject({ multiline: true, scrollEnabled: false, maxLength: 60, submitBehavior: "blurAndSubmit" });
  expect(recorded("switch").every(({ style }) => flatStyle(style).alignSelf === "center")).toBe(true);
  for (const [index, title] of ["Fit page", "A page I choose each time", "Blue"].entries()) {
    const pick = recorded("menu")[index]!.onPick as (event: unknown) => void;
    const item = menus[index].items.find((option: { title: string }) => option.title === title);
    await act(async () => pick({ nativeEvent: { id: item.id } }));
  }
  expect(save.mock.calls).toEqual([[{ defaultZoom: "fit-page" }], [{ quoteTarget: "ask" }], [{ defaultColor: "blue" }]]);
  await act(async () => root.unmount());
});

it("keeps the active account and issuer readable and never retargets a stale menu item after a reorder", async () => {
  const onChange = vi.fn();
  const first = { value: "A", label: "Alex · https://first.example" };
  const second = { value: "B", label: "Alex · https://second.example" };
  const row = (choices: (typeof first)[]) => <Choices label="Account and server" hideLabel choices={choices} value="A" onChange={onChange} />;
  const root = await render(row([first, second]));
  const menu = JSON.parse(String(only("menu").configuration));
  expect(menu).toMatchObject({ label: "Account and server", valueText: first.label, indicator: false });
  const pick = () => only("menu").onPick!({ nativeEvent: { id: menu.items[1].id } });
  await act(async () => root.render(row([second, first])));
  await act(async () => pick());
  expect(onChange).toHaveBeenCalledWith("B");
  await act(async () => root.render(row([first])));
  await act(async () => pick());
  expect(onChange).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});

// A narrow iPad window. The segment measurements use the 33 pt semibold system
// font and the same 24 pt per-title allowance as ControlsSegmentedView.
const paneWidth = 375 - 2 * space[5];
const largeScale = 33 / typography.sidebarRow.size;

it("wraps both Italian storage texts at 375 pt / 33 pt and saves a numeric or automatic limit without changing download flags", async () => {
  native.locale = "it";
  native.fontScale = largeScale;
  const settings = vi.fn(async () => {});
  const controller = {
    subscribe: () => () => {},
    getSnapshot: () => emptyView,
    settings,
    pin: vi.fn(),
    retry: vi.fn(),
    removeDownloads: vi.fn(),
  };
  const screen = () => <OfflineSettings goBack={vi.fn()} controller={controller} />;
  const root = await render(screen());
  const label = "Limite di spazio in MiB";
  const automatic = "Imposta il limite automaticamente";
  expect(JSON.parse(String(only("menu").configuration))).toMatchObject({ label, valueText: automatic });
  await act(async () => only("menu").onIntrinsicSize!({ nativeEvent: { width: 472, height: 48 } }));
  expect(flatStyle(only("menu").style)).toMatchObject({ width: "100%", height: "100%", position: "absolute" });
  expect(recorded("view").some(({ style }) => flatStyle(style).flexWrap === "wrap" && flatStyle(style).columnGap === space[3])).toBe(true);
  for (const text of [label, automatic]) {
    const props = recorded("text").find(({ children }) => children === text);
    expect(props).toBeDefined();
    expect(props?.numberOfLines).toBeUndefined();
  }
  const budget = 256 * 1024 * 1024;
  await act(async () => only("menu").onPick!({ nativeEvent: { id: String(budget) } }));
  expect(settings).toHaveBeenCalledWith({ ...emptyView.settings, budget });
  const custom = { ...emptyView, settings: { automatic: false, budget: 1234567 } };
  controller.getSnapshot = () => custom;
  await act(async () => root.render(screen()));
  expect(JSON.parse(String(only("menu").configuration)).items).toContainEqual(expect.objectContaining({ id: "1234567", state: "on" }));
  await act(async () => only("menu").onPick!({ nativeEvent: { id: "null" } }));
  expect(settings).toHaveBeenLastCalledWith({ ...custom.settings, budget: null });
  await act(async () => root.unmount());
});

async function checkStandalonePicker(labels: string[], width: number) {
  expect(only("segmented").labels).toEqual(labels);
  await resize(paneWidth);
  await act(async () => only("segmented").onIntrinsicSize!({ nativeEvent: { width, height: 44 } }));
  expect(recorded("segmented")).toHaveLength(0);
  const host = () => flatStyle(recorded("view").find((view) => view.onLayout)?.style);
  expect(host()).toMatchObject({ width: "100%", maxWidth: "100%" });
  await resize(600);
  expect(only("segmented").labels).toEqual(labels);
  expect(host()).toMatchObject({ width, maxWidth: "100%" });
  await resize(paneWidth);
  expect(recorded("segmented")).toHaveLength(0);
}

it("keeps all three gallery sources selectable at 375 pt / 33 pt and updates the search source", async () => {
  const gallery = { sources: async () => [...COVER_SOURCES], search: vi.fn() };
  const screen = () => (
    <CoverSheet
      t={tIn.bind(null, "en")}
      scheme="light"
      online
      canUpload={false}
      gallery={gallery}
      setCover={vi.fn()}
      choosePhoto={vi.fn()}
      pickUpload={vi.fn()}
      close={vi.fn()}
    />
  );
  const root = await render(screen());
  const labels = ["Openverse", "Unsplash", "Pexels"];
  await checkStandalonePicker(labels, 474);
  native.fontScale = largeScale;
  await act(async () => root.render(screen()));
  const menu = JSON.parse(String(only("menu").configuration));
  expect(menu).toMatchObject({ label: "Gallery", valueText: "Openverse" });
  expect(menu.items.map((item: { title: string }) => item.title)).toEqual(labels);
  await act(async () => only("menu").onPick!({ nativeEvent: { id: menu.items[2].id } }));
  expect(only("search").placeholder).toContain("Pexels");
  await act(async () => root.unmount());
});

it("keeps German task grouping and a long space filter inside a 375 pt window at 33 pt", async () => {
  native.locale = "de";
  const name = "Semesterarbeiten ".repeat(20).trim();
  const spaces = [
    { id: "a", name, kind: "shared" },
    { id: "b", name: "B", kind: "shared" },
  ];
  const screen = () => <TasksView available supported offline needsSignIn={false} spaces={spaces} open={vi.fn()} />;
  const root = await render(screen());
  await checkStandalonePicker(["Nach Seite", "Nach Datum"], 395);
  native.fontScale = largeScale;
  await act(async () => root.render(screen()));
  const menu = (label: string) => recorded("menu").find((props) => JSON.parse(String(props.configuration)).label.startsWith(label))!;
  const pick = (label: string, id: string) =>
    act(async () => {
      const onPick = menu(label).onPick as (event: unknown) => void;
      onPick({ nativeEvent: { id } });
    });
  await pick("Aufgaben", JSON.stringify("date"));
  expect(JSON.parse(String(menu("Aufgaben").configuration)).valueText).toBe("Nach Datum");
  await pick("Filter", "space:a");
  expect(JSON.parse(String(menu("Filter").configuration)).label).toBe("Filter: " + name);
  await act(async () => {
    const measure = menu("Filter").onIntrinsicSize as (event: unknown) => void;
    measure({ nativeEvent: { width: 5000, height: 50 } });
  });
  expect(flatStyle(menu("Filter").style)).toMatchObject({ width: 5000, maxWidth: "100%", minHeight: 44 });
  expect(flatStyle(only("search").style).maxWidth).toBe("100%");
  await act(async () => root.unmount());
});

it.each(LOCALES)("reads all built-in previews in %s without a network or creation action", async (locale) => {
  native.locale = locale;
  native.fontScale = largeScale;
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const close = vi.fn();
  const root = await render(<TemplateGallery close={close} />);
  const views = recorded("view");
  const texts = recorded("text");
  const t = tIn.bind(null, locale);
  const sheet = views.find(({ title }) => title === t("gallery.title"));
  expect(sheet).toMatchObject({ leading: "close", cancelLabel: t("common.close"), onCancel: close });
  expect(sheet?.primary).toBeUndefined();
  expect(views.some((view) => view.onPress)).toBe(false);
  expect(only("search").label).toBe(t("gallery.search"));
  expect(JSON.parse(String(only("menu").configuration)).label).toBe(t("gallery.filters"));
  for (const card of builtins[locale]) {
    expect(views).toContainEqual(expect.objectContaining({ accessible: true, accessibilityRole: "header", accessibilityLabel: card.name }));
    const description = card.id === "builtin:budget" ? t("mobileGallery.budget") : card.description;
    expect(texts.find(({ children }) => children === description)).toMatchObject({ dynamicTypeRamp: "body" });
    for (const item of card.contents) {
      const row = views.find(({ accessibilityLabel }) => String(accessibilityLabel).startsWith(item.title + ", "));
      expect(row?.accessibilityLabel).toContain(item.kind === "page" ? t("gallery.page") : t("gallery.rows", { count: item.rows! }));
    }
  }
  expect(texts.every(({ numberOfLines }) => numberOfLines === undefined)).toBe(true);
  await act(async () => only("search").onKeyCommand!({ nativeEvent: { command: "close" } }));
  expect(close).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
  expect(fetch).not.toHaveBeenCalled();
});

it("combines folded words across titles, contents and descriptions with narrow gallery filters", async () => {
  native.locale = "fr";
  const root = await render(<TemplateGallery close={vi.fn()} />);
  const labels = (["all", "work", "personal"] as const).map((key) => tIn("fr", `gallery.filter_${key}`));
  const titles = () =>
    recorded("view")
      .filter((view) => view.accessibilityRole === "header")
      .map((view) => view.accessibilityLabel);
  const query = (text: string) => act(async () => only("search").onChangeText!({ nativeEvent: { text } }));
  const pick = (value: string) => act(async () => only("menu").onPick!({ nativeEvent: { id: JSON.stringify(value) } }));
  await checkStandalonePicker(labels, 400);
  await pick("work");
  expect(titles()).toHaveLength(4);
  await query("  PROJET  taches   priorites ");
  expect(titles()).toEqual(["Suivi de projet"]);
  await pick("personal");
  expect(titles()).toEqual([]);
  expect(recorded("text").some(({ children }) => children === tIn("fr", "gallery.noResults"))).toBe(true);
  await query("");
  expect(titles()).toHaveLength(3);
  await query("bibliotheque");
  expect(titles()).toEqual(["Liste de lecture"]);
  await pick("all");
  await query("");
  expect(titles()).toHaveLength(7);
  await act(async () => root.unmount());
});

it("keeps the signed gallery selection through offline connection probes and expires it on grant loss", async () => {
  const identity = { issuer: "https://notes.example.test", instanceId: "a".repeat(32), userId: "u" };
  const server = { ...identity, descriptor: { operations: { commands: { galleryCreate: true, galleryBlueprintVersion: 1 } } } } as unknown as ServerProfile;
  const team = { id: "team", role: "editor", kind: "shared", type: "space", name: "Team", icon: null, order: 0 } as const;
  const other = { ...team, id: "other", name: "Other", order: 1 };
  const queueGallery = vi.fn();
  const replica = {
    catalogReady: true,
    authorization: 1,
    profile: { id: identity.userId, role: "member" },
    engine: { queueGallery },
    send: vi.fn(),
    gallerySnapshot: { session: "s", generation: "g", spaces: [other, team] },
  } as unknown as Parameters<typeof useTemplateGallery>[1];
  let disconnect!: () => void;
  const client = new ConnectionClient({
    vault: {
      loadCatalog: async () => ({ accounts: [{ identity, status: "active" }], profiles: [{ profile: server, retired: false }] }),
      read: async () => ({ accessToken: "test", refreshToken: "test", tokenUrl: identity.issuer + "/token" }),
      loadRevocations: async () => [],
      saveCatalog: vi.fn(),
      saveRevocations: vi.fn(),
      write: vi.fn(),
      remove: vi.fn(),
    },
    clock: () => ({ elapsedMs: 1, wallMs: 1, bootId: "test" }),
    crypto: { randomToken: vi.fn(), pkceChallenge: vi.fn() },
    transport: () =>
      new Promise<never>((_, reject) => {
        disconnect = () => reject(new ConnectionError("offline"));
      }),
  });
  await client.initialize();
  function Home() {
    const { accounts, profiles } = useSyncExternalStore(client.subscribe, client.getSnapshot);
    const gallery = useTemplateGallery(accounts[0]!, replica, profiles[0]!.profile);
    return <TemplateGallery close={gallery.close} creation={gallery.creation && { ...gallery.creation, newId: () => "root", open: vi.fn() }} />;
  }
  const card = builtins.en[0]!;
  const button = (label: string) => recorded("view").find((view) => view.accessibilityLabel === label)?.onPress as (() => void) | undefined;
  const confirm = () => recorded("view").find((view) => view.title === card.name)?.primary as { enabled: boolean; onPress(): void } | undefined;
  const root = await render(<Home />);
  await act(async () => button([tIn("en", "gallery.use"), card.name].join(", "))!());
  await act(async () => button(team.name)!());
  const stale = confirm()!;
  expect(stale.enabled).toBe(true);
  for (let attempt = 0; attempt < 2; attempt++) {
    let probe!: Promise<unknown>;
    await act(async () => {
      probe = client.forAccount(identity).request(mobileApiPrefix + "/sessions/current");
    });
    expect(client.getSnapshot().accounts[0]?.state).toBe("connecting");
    expect(confirm()?.enabled).toBe(true);
    await act(async () => {
      disconnect();
      await expect(probe).rejects.toMatchObject({ code: "offline" });
    });
    expect(client.getSnapshot().accounts[0]?.state).toBe("offline");
    expect(recorded("view").find((view) => view.accessibilityLabel === team.name)?.accessibilityState).toMatchObject({ checked: true });
  }
  replica.gallerySnapshot!.spaces = [other];
  await act(async () => root.render(<Home />));
  await act(async () => stale.onPress());
  expect(confirm()?.enabled).toBeFalsy();
  expect(queueGallery).not.toHaveBeenCalled();
  await act(async () => root.unmount());

  // A cold launch restores the journal and grant before a signed profile.
  replica.profile = undefined;
  replica.gallerySnapshot!.status = {
    state: "queued",
    command: {
      type: "gallery.create",
      id: "cmd",
      dependsOn: [],
      base: {},
      payload: { id: "root", templateId: "builtin:project", workspaceId: other.id, locale: "en", anchorDate: "2026-03-01", blueprintVersion: 1 },
    },
    reason: null,
  };
  const cold = await render(<Home />);
  expect(recorded("text").some(({ children }) => children === tIn("en", "mobileDiscussion.queued"))).toBe(true);
  expect(button([tIn("en", "gallery.use"), card.name].join(", "))).toBeUndefined();
  expect(button(tIn("en", "common.open"))).toBeUndefined();
  expect(replica.send).not.toHaveBeenCalled();
  await act(async () => cold.unmount());
});

it("requires a deliberate space choice, confirms once in the preview locale and expires stale gallery callbacks", async () => {
  native.locale = "it";
  const t = tIn.bind(null, "it");
  const card = builtins.it[0]!;
  const space = { id: "exact", role: "editor", kind: "shared", type: "space", name: "Team", icon: null, order: 0 } as const;
  const snapshot = { spaces: [space], generation: "g", session: "s" };
  const creation = {
    enabled: true,
    snapshot,
    newId: vi.fn(() => "ABC"),
    open: vi.fn(),
    send: vi.fn(),
    engine: { queueGallery: vi.fn(async () => "cmd"), dismissGallery: vi.fn(), reviewGallery: vi.fn(async () => {}) },
  };
  const close = vi.fn();
  const root = await render(<TemplateGallery close={close} creation={creation} />);
  const button = (label: string) => recorded("view").find((view) => view.accessibilityLabel === label)?.onPress as (() => void) | undefined;
  const choose = async () => {
    await act(async () => button([t("gallery.use"), card.name].join(", "))!());
    const primary = () => recorded("view").find((view) => view.title === card.name)?.primary as { enabled: boolean; onPress(): void };
    expect(primary()).toMatchObject({ enabled: false, label: t("common.create") });
    await act(async () => primary().onPress());
    expect(creation.newId).not.toHaveBeenCalled();
    await act(async () => button(space.name)!());
    expect(primary().enabled).toBe(true);
    return primary().onPress;
  };
  const stale = await choose();
  await act(async () => root.render(<TemplateGallery close={close} creation={{ ...creation, snapshot: { ...snapshot, spaces: [] } }} />));
  await act(async () => stale());
  expect(creation.newId).not.toHaveBeenCalled();
  await act(async () => root.render(<TemplateGallery close={close} creation={creation} />));
  const confirm = await choose();
  await act(async () => {
    confirm();
    confirm();
  });
  expect(creation.newId).toHaveBeenCalledOnce();
  expect(creation.engine.queueGallery).toHaveBeenCalledWith(
    { templateId: card.id, locale: "it", workspaceId: space.id, id: "abc" },
    snapshot,
    expect.any(Function),
  );
  expect(creation.send).toHaveBeenCalledOnce();
  expect(creation.open).toHaveBeenCalledWith("abc");
  creation.open.mockClear();
  const command = {
    type: "gallery.create" as const,
    id: "cmd",
    base: {},
    dependsOn: [],
    payload: { id: "abc", workspaceId: space.id, templateId: "builtin:project" as const, locale: "it" as const, anchorDate: "2026-03-01", blueprintVersion: 1 },
  };
  const pending = { ...snapshot, status: { state: "sent" as const, command, reason: null } };
  await act(async () => root.render(<TemplateGallery close={close} creation={{ ...creation, snapshot: pending }} />));
  expect(button(t("common.open"))).toBeUndefined();
  expect(recorded("text").some(({ children }) => children === t("mobileCapture.dispatching"))).toBe(true);
  const skew = { ...snapshot, status: { ...pending.status, reason: "clock_skew" } };
  await act(async () => root.render(<TemplateGallery close={close} creation={{ ...creation, snapshot: skew }} />));
  expect(button(t("gallery.startOver"))).toBeUndefined();
  const refused = { ...snapshot, status: { ...skew.status, state: "not_sent" as const } };
  await act(async () => root.render(<TemplateGallery close={close} creation={{ ...creation, snapshot: refused }} />));
  await act(async () => button(t("gallery.startOver"))!());
  expect(creation.engine.dismissGallery).toHaveBeenCalledWith(command.id, expect.any(Function));
  expect(creation.engine.queueGallery).toHaveBeenCalledOnce();
  const applied = { ...snapshot, status: { ...pending.status, state: "applied" as const, openId: "abc" } };
  await act(async () => root.render(<TemplateGallery close={close} creation={{ ...creation, snapshot: applied }} />));
  expect(creation.open).not.toHaveBeenCalled();
  creation.engine.reviewGallery.mockRejectedValueOnce(new Error("Result changed"));
  await act(async () => button(t("common.open"))!());
  expect(creation.open).not.toHaveBeenCalled();
  await act(async () => button(t("common.open"))!());
  expect(creation.engine.reviewGallery).toHaveBeenCalledWith(command.id, "abc", expect.any(Function));
  expect(creation.open).toHaveBeenCalledWith("abc");
  await act(async () => root.render(
    <TemplateGallery close={close} creation={creation} placement={{ workspaceId: space.id, parentId: "next-parent" }} />,
  ));
  expect(button([t("gallery.use"), card.name].join(", "))).toBeDefined();
  await act(async () => root.unmount());
});
