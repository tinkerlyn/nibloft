import { createRequire } from "node:module";
import { act, useId, useLayoutEffect, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { MenuButton, PopUpButton, SearchField, SegmentedControl, Stepper, nativeMenu } from "../../modules/controls";

type Props = Record<string, unknown> & { style?: unknown };
const native = vi.hoisted(() => ({ elements: new Map<string, { kind: string; props: Record<string, unknown> }>() }));

function record(kind: string) {
  return function Native(props: Props) {
    const id = useId();
    useLayoutEffect(() => {
      native.elements.set(id, { kind, props });
      return () => {
        native.elements.delete(id);
      };
    }, [id, props]);
    return null;
  };
}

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
    <MenuButton title="Filter" symbol="line.3.horizontal.decrease" variant="tinted" items={[{ id: "dated", title: "With a date", checked: false }]} onPick={onPick} />,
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
    <SearchField placeholder="Search to-dos" value="" onChangeText={onChangeText} onSubmit={onSubmit} onKeyCommand={onKeyCommand} onFocusChange={onFocusChange} />,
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
