// The Properties sheet as people use it, over a replica: what each control queues, and what the sheet says.
import { createRequire } from "node:module";
import { act, isValidElement, useId, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import type { DatabaseTransport, ViewInfo } from "../../src/database/model";
import { straightQuote } from "../../src/database/schema/FormulaEditor";
import { PropertySettings } from "../../src/database/schema/PropertySettings";
import { TaskListSheet } from "../../src/database/schema/TaskListSheet";
import { CREATABLE_TYPES, STRUCTURAL_TYPES, type DatabaseProperty, type MobileDatabaseFrame, type NumberingPreview } from "../../src/reuse/database";
import { tIn } from "../../src/reuse/i18n";
import { readOutbox } from "../../src/sync/outbox";
import type { PageFrame } from "../../src/sync/types";
import { device, fakeProjection, follow, price, property, relation, row, selection, target, opened } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

type NativeProps = {
  children?: ReactNode;
  accessibilityLabel?: string;
  accessibilityState?: { checked?: boolean };
  accessibilityRole?: string;
  accessibilityValue?: { text: string };
  disabled?: boolean;
  value?: string | boolean;
  data?: { id: string; label: string }[];
  renderItem?: (item: { item: { id: string; label: string } }) => ReactNode;
  onPress?: () => void;
  onBlur?: () => void;
  onChangeText?: (text: string) => void;
  onValueChange?: (on: boolean) => void;
};
type AlertButton = { text: string; onPress?: () => void };
const native = vi.hoisted(() => ({
  elements: new Map<string, { kind: string; props: NativeProps }>(),
  alert: vi.fn<(title: string, message?: string, buttons?: AlertButton[]) => void>(),
  states: new Set<(state: string) => void>(),
  ids: 0,
}));

function record(kind: string, renderChildren = true) {
  return function Native(props: NativeProps) {
    const id = useId();
    useLayoutEffect(() => {
      native.elements.set(id, { kind, props });
      return () => {
        native.elements.delete(id);
      };
    }, [id, props]);
    if (props.data) return props.data.map((item) => <Item key={item.id}>{props.renderItem!({ item })}</Item>);
    return renderChildren ? props.children : null;
  };
}
const Item = ({ children }: { children: ReactNode }) => children;

vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility() {} },
  Alert: { alert: native.alert },
  AppState: {
    addEventListener(_type: string, listener: (state: string) => void) {
      native.states.add(listener);
      return { remove: () => native.states.delete(listener) };
    },
  },
  FlatList: record("list"),
  KeyboardAvoidingView: record("view"),
  Modal: record("modal"),
  Pressable: record("pressable"),
  ScrollView: record("scroll"),
  StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
  Switch: record("switch"),
  Text: record("text", false),
  TextInput: record("input"),
  useWindowDimensions: () => ({ width: 800, height: 720, fontScale: 1 }),
  View: record("view"),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: record("safe") }));
vi.mock("../../modules/shell", () => ({ NativeSheetContent: record("sheet"), NativeShellSymbol: () => null }));
const t = (key: Parameters<typeof tIn>[1], vars?: Parameters<typeof tIn>[2]) => tIn("en", key, vars);
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", t }),
  useAccountPreferences: () => ({ account: { id: "me", name: "Me" } }),
}));
vi.mock("../../src/plugins/usePluginCatalog", () => ({
  usePluginCatalog: () => [
    {
      id: "rating",
      name: "Rating",
      enabled: true,
      blocks: [],
      propertyTypes: [{ id: "stars", name: "Stars", icon: "★" }],
      formulaFunctions: [{ name: "stars", help: "stars(x)" }],
    },
    { id: "off", name: "Off", enabled: false, blocks: [], propertyTypes: [{ id: "none", name: "Switched off", icon: "" }] },
  ],
}));
vi.mock("../../src/sync/native", () => ({ nativePageId: () => String(++native.ids).padStart(8, "0") + "-0000-4000-8000-000000000000" }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as {
  createRoot: (container: unknown) => { render: (node: ReactNode) => void; unmount: () => void };
};

function childText(child: ReactNode): string | undefined {
  if (typeof child === "string") return child;
  if (Array.isArray(child)) return childText(child[0] as ReactNode);
  if (isValidElement<{ children: ReactNode; name?: string }>(child)) return child.props.name ?? childText(child.props.children);
}
const find = (kind: string, label: string) =>
  [...native.elements.values()].find(({ kind: type, props }) => type === kind && (props.accessibilityLabel ?? childText(props.children)) === label)?.props;
const has = (label: string) => !!find("pressable", label);
const says = (text: string) => [...native.elements.values()].some(({ kind, props }) => kind === "text" && childText(props.children) === text);
async function element(kind: string, label: string) {
  // The replica answers in its own time.
  await act(async () => vi.waitFor(() => expect(find(kind, label), `${kind} "${label}"`).toBeDefined(), 5_000));
  return find(kind, label)!;
}
async function press(label: string) {
  const button = await element("pressable", label);
  expect(button.disabled, label).toBeFalsy();
  await act(async () => button.onPress!());
}
async function choose(field: string, option: string) {
  await press(field);
  await press(option);
}
async function type(label: string, text: string, leave = true) {
  const field = await element("input", label);
  await act(async () => field.onChangeText!(text));
  if (leave) await act(async () => find("input", label)!.onBlur!());
}
const toggle = async (label: string, on: boolean) => {
  const control = await element("switch", label);
  await act(async () => control.onValueChange!(on));
};
async function answer(button: string) {
  const buttons = native.alert.mock.calls.at(-1)?.[2];
  await act(async () => buttons!.find(({ text }) => text === button)!.onPress!());
}

const page = (id: string, title: string, patch: Partial<PageFrame> = {}): PageFrame => ({
  type: "page",
  id,
  title,
  kind: "database",
  role: "full",
  icon: null,
  pageType: null,
  parentId: null,
  workspaceId: "workspace",
  position: 0,
  tree: null,
  locked: false,
  ...patch,
});
const title = property("title", "title", "Name");

const cleanup: (() => Promise<unknown>)[] = [];
beforeEach(() => {
  native.alert.mockClear();
  native.ids = 0;
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
  native.elements.clear();
  vi.unstubAllGlobals();
});

async function sheet(
  properties: DatabaseProperty[],
  rows: MobileDatabaseFrame[] = [],
  column?: string,
  { online = false, server, tasks }: { online?: boolean; server?: Partial<DatabaseTransport>; tasks?: boolean } = {},
) {
  const all = [title, ...properties].map((entry, position) => ({ ...entry, position }));
  const projection = fakeProjection([
    { type: "schema", ...selection, database: opened, properties: all, role: "full" },
    { type: "relatedSchema", databaseId: target.databaseId, properties: [price] },
    ...rows,
  ]);
  const local = await device({ ...projection.transport, ...server }, undefined, {
    catalog: [page(selection.databaseId, "Journal"), page(target.databaseId, "Places")],
    propertyCommands: true,
  });
  cleanup.push(local.close);
  await follow(local.model);
  const view = local.model.openView(selection);
  const info = (await view.read(0, 0))!.info;
  view.close();
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
    textContent: "",
  });
  const send = vi.fn();
  const close = vi.fn();
  const openRow = vi.fn();
  const visibility = { hidden: () => false, setHidden: vi.fn(async () => {}) };
  const render = (patch: Partial<ViewInfo> = {}, on: object = selection, connected = online) =>
    act(async () =>
      root.render(
        tasks ? <TaskListSheet {...{ selection, send, close }} model={local.model} /> :
        <PropertySettings
          model={local.model}
          selection={{ ...selection, ...on }}
          info={{ ...info, ...patch }}
          online={connected}
          send={send}
          visibility={visibility}
          openRow={openRow}
          column={column}
          open
          onClose={close}
        />,
      ),
    );
  let mounted = true;
  const unmount = async () => {
    if (mounted) await act(async () => root.unmount());
    mounted = false;
  };
  cleanup.push(unmount);
  await render();
  const commands = async () => (await local.replica.readSnapshot((tx) => readOutbox(tx))).map(({ command }) => command);
  /** Waits for the one command there is to look like this. */
  const queues = (expected: object) => act(async () => vi.waitFor(async () => expect((await commands()).at(-1)).toMatchObject(expected), 5_000));
  return { ...local, info, projection, render, unmount, commands, queues, send, close, openRow, visibility };
}
const label = (entry: DatabaseProperty) => `${entry.name}, ${t(`type.${entry.type}`)}`;

it.each(CREATABLE_TYPES.filter((type) => type !== "plugin" && type !== "relation" && type !== "rollup"))(
  "makes a %s column at once and opens it",
  async (type_) => {
    const s = await sheet([property("other", "text", t(`type.${type_}`))]);
    await press(t(`type.${type_}`));
    // A second column of a name gets a number, as on the web.
    const name = t(`type.${type_}`) + " 2";
    await s.queues({ type: "property.create", payload: { type: type_, name } });
    if (type_ === "formula") {
      await element("input", t("formula.expression"));
      await press(t("common.back"));
    }
    expect((await element("input", t("property.name"))).value).toBe(name);
    await type(t("property.name"), "Renamed");
    await s.queues({ type: "property.create", payload: { name: "Renamed" } });
    expect(await s.commands()).toHaveLength(1);
    expect(s.send).toHaveBeenCalled();
  },
);

it("makes a plugin's column, and offers those of enabled plugins only", async () => {
  const s = await sheet([]);
  await press("★ Stars");
  await s.queues({ type: "property.create", payload: { type: "plugin", name: "Stars", config: { plugin: { id: "rating", type: "stars" } } } });
  expect(has("Switched off")).toBe(false);
});

it("makes a relation both ways after a database is chosen, and one way if asked", async () => {
  const s = await sheet([property("places", "text", "Places")]);
  await press(t("type.relation"));
  expect(has(t("relation.create"))).toBe(false);
  await choose(t("relation.which"), "Places");
  expect((await element("switch", t("relation.alsoShowIn") + " Places")).value).toBe(true);
  await press(t("relation.create"));
  await s.queues({ type: "property.create", payload: { type: "relation", name: "Places 2", config: { databaseId: target.databaseId }, twoWay: true } });
  await press(t("common.back"));
  await press(t("type.relation"));
  await choose(t("relation.which"), "Places");
  await toggle(t("relation.alsoShowIn") + " Places", false);
  await press(t("relation.create"));
  await s.queues({ type: "property.create", payload: { name: "Places 3" } });
  expect((await s.commands()).at(-1)?.payload).not.toHaveProperty("twoWay");
});

it("makes a rollup once the relation, the property and the calculation are chosen, and changes it later", async () => {
  const s = await sheet([relation]);
  await press(t("type.rollup"));
  await choose(t("rollup.relationLabel"), relation.name);
  expect(has(t("common.create"))).toBe(false);
  await choose(t("rollup.propertyLabel"), price.name);
  await choose(t("rollup.calcLabel"), t("calc.sum"));
  await press(t("common.create"));
  const config = { relationPropertyId: relation.id, targetPropertyId: price.id, rollupFunction: "sum" };
  await s.queues({ type: "property.create", payload: { type: "rollup", name: t("type.rollup"), config } });
  await choose(t("rollup.calcLabel"), t("calc.average"));
  await s.queues({ type: "property.create", payload: { config: { ...config, rollupFunction: "average" } } });
});

it("changes the settings of each type that has some", async () => {
  const s = await sheet([
    property("cost", "currency", "Cost", { currency: "EUR", decimals: 2 }),
    property("rate", "percent", "Rate"),
    property("day", "date", "Day"),
    property("number", "unique_id", "Number"),
    property("sum", "formula", "Sum", { expression: "1" }),
  ]);
  const last = async (config: object) => s.queues({ type: "property.update", payload: { config } });
  await press("Cost, " + t("type.currency"));
  await choose(t("property.currency"), "CHF");
  await last({ currency: "CHF", decimals: 2 });
  await choose(t("property.decimals"), t("property.decimalsAuto"));
  await last({ currency: "CHF" });
  expect((await s.commands()).at(-1)?.payload).not.toHaveProperty("config.decimals");
  await press(t("common.back"));
  await press("Rate, " + t("type.percent"));
  await choose(t("property.showAs"), t("property.showAsBar"));
  await last({ showAs: "bar" });
  await press(t("common.back"));
  await press("Day, " + t("type.date"));
  await toggle(t("property.includeTime"), true);
  await last({ includeTime: true });
  await press(t("common.back"));
  await press("Number, " + t("type.unique_id"));
  await type(t("property.prefix"), "TA SK-!");
  await last({ prefix: "TASK" });
  await press(t("common.back"));
  await press("Sum, " + t("type.formula"));
  await choose(t("formula.numberFormat"), t("type.currency"));
  await last({ expression: "1", formulaFormat: "currency", currency: "EUR", decimals: 2 });
});

it("writes a formula with columns from the list, and saves it only when it is right", async () => {
  const s = await sheet([property("amount", "number", "Amount"), property("sum", "formula", "Sum", { expression: "" })]);
  await press("Sum, " + t("type.formula"));
  await press(t("type.formula"));
  await type(t("formula.expression"), "2 * ", false);
  await press("Amount");
  expect((await element("input", t("formula.expression"))).value).toBe('2 * prop("Amount")');
  await type(t("formula.expression"), 'prop("Nothing")', false);
  expect(says(t("formula.error.unknownColumn", { name: "Nothing" }))).toBe(true);
  expect(find("pressable", t("formula.save"))?.disabled).toBe(true);
  // A plugin's function is known by its name only.
  await type(t("formula.expression"), 'stars(prop("Amount"))', false);
  expect(await s.commands()).toEqual([]);
  await press(t("formula.save"));
  await s.queues({ type: "property.update", payload: { config: { expression: 'stars(prop("Amount"))' } } });
  await element("input", t("property.name"));
});

it("takes a curly quote that was typed for a straight one, and leaves pasted text alone", () => {
  expect(straightQuote("prop(", "prop(“")).toBe('prop("');
  expect(straightQuote('prop("A)', 'prop("A”)')).toBe('prop("A")');
  expect(straightQuote("", "prop(“A”)")).toBe("prop(“A”)");
});

it("asks before the type changes, and says which feature uses the column and that one entry only ends", async () => {
  const s = await sheet([property("who", "person", "Assignee", { single: true, meaning: ["task.assignee"] })]);
  await press("Assignee, " + t("type.person"));
  await choose(t("property.type"), t("type.text"));
  const [, message] = native.alert.mock.calls.at(-1)!;
  expect(message).toBe(
    [t("property.confirmType", { name: "Assignee", type: t("type.text") }), t("property.oneEntryEnds"), t("taskList.ends.assignee")].join("\n\n"),
  );
  expect(await s.commands()).toEqual([]);
  await answer(t("type.text"));
  await s.queues({ type: "property.update", payload: { type: "text" }, base: { property: expect.any(String), cells: expect.any(String) } });
  await act(async () => vi.waitFor(() => expect(says(t("mobileProperty.typeWaits"))).toBe(true)));
});

it("offers no other type for a column with its own settings, nor for the title", async () => {
  const s = await sheet([relation, property("sum", "formula", "Sum", { expression: "1" })]);
  for (const entry of [title, relation]) {
    await press(label(entry));
    expect((await element("pressable", `${t("property.type")}, ${t(`type.${entry.type}`)}`)).accessibilityRole).toBe("text");
    if (entry === title) expect(has(t("property.delete"))).toBe(false);
    await press(t("common.back"));
  }
  expect(STRUCTURAL_TYPES).toContain("relation");
  expect(await s.commands()).toEqual([]);
});

it("moves a column in the database's order and deletes it after a question", async () => {
  const s = await sheet([property("a", "text", "A"), property("b", "text", "B", { meaning: ["number.key"] })]);
  await press("B, " + t("type.text"));
  await press(t("button.moveUp"));
  await s.queues({ type: "properties.reorder", payload: { propertyIds: ["title", "b", "a"] } });
  await press(t("property.delete"));
  expect(native.alert.mock.calls.at(-1)?.[1]).toBe(
    [t("property.confirmDelete", { name: "B" }), t("property.usedBy", { features: t("property.usedBy.number") })].join("\n\n"),
  );
  await answer(t("common.delete"));
  await s.queues({ type: "property.delete", payload: { id: "b" } });
  await element("pressable", "A, " + t("type.text"));
  expect(has("B, " + t("type.text"))).toBe(false);
});

it("asks before the relation goes that an ID column counts by, and offers that column no prefix", async () => {
  const s = await sheet([
    property("project", "relation", "Project", { databaseId: target.databaseId, single: true }),
    property("number", "unique_id", "Number", { numberBy: { relationPropertyId: "project", keyPropertyId: "short" } }),
  ]);
  const ends = t("numberPer.ends", { name: "Project" });
  await press("Number, " + t("type.unique_id"));
  await element("input", t("property.name"));
  expect(find("input", t("property.prefix"))).toBeUndefined();
  await press(t("common.back"));
  await press("Project, " + t("type.relation"));
  await press(t("property.delete"));
  expect(native.alert.mock.calls.at(-1)?.[1]).toContain(ends);
  await toggle(t("property.oneEntry"), false);
  expect(native.alert.mock.calls.at(-1)?.[1]).toBe(ends);
  expect(await s.commands()).toEqual([]);
  await answer(t("twoFactor.disable"));
  await s.queues({ type: "property.setMeaning", payload: { id: "project", single: false } });
});

it("hides a column in the view that is on screen, but not one the server doesn't have yet", async () => {
  const s = await sheet([property("a", "text", "A")]);
  await press("A, " + t("type.text"));
  await toggle(t("property.hideInView"), true);
  expect(s.visibility.setHidden).toHaveBeenCalledExactlyOnceWith("a", true);
  await press(t("common.back"));
  await press(t("type.url"));
  await element("input", t("property.name"));
  expect(find("switch", t("property.hideInView"))).toBeUndefined();
});

describe("options", () => {
  const options = [
    { id: "plan", name: "Plan", color: "gray", group: "todo" },
    { id: "build", name: "Build", color: "blue", group: "in_progress" },
    { id: "test", name: "Test", color: "pink", group: "in_progress" },
  ] as const;
  const status = () => property("stage", "status", "Stage", { options: options.map((option) => ({ ...option })) });

  it("adds one to its category, and renames, colours, sorts, moves and deletes one", async () => {
    const s = await sheet([status()]);
    const now = async () => {
      const command = (await s.commands()).at(-1);
      return command?.type === "property.update"
        ? (command.payload.config?.options as { id: string; name: string; color: string; group: string }[])
        : undefined;
    };
    const names = (expected: string[]) => act(async () => vi.waitFor(async () => expect((await now())?.map(({ name }) => name)).toEqual(expected), 5_000));
    await press("Stage, " + t("type.status"));
    await element("pressable", t("status.addOption"));
    // One for each category: backlog, to do, in progress, done, cancelled.
    const add = [...native.elements.values()].filter(
      ({ kind, props }) => kind === "pressable" && (props.accessibilityLabel ?? childText(props.children)) === t("status.addOption"),
    );
    expect(add).toHaveLength(5);
    await act(async () => add[1]!.props.onPress!());
    await names(["Plan", "Build", "Test", t("status.newOption")]);
    await type(t("option.name"), "Review");
    await names(["Plan", "Review", "Build", "Test"]);
    await choose(t("option.colorOf", { name: "Review" }), t("color.red"));
    await act(async () => vi.waitFor(async () => expect((await now())?.[1]).toMatchObject({ name: "Review", color: "red", group: "todo" })));
    await choose(t("status.groupOf", { name: "Review" }), t("status.group.in_progress"));
    await act(async () => vi.waitFor(async () => expect((await now())?.find(({ name }) => name === "Review")?.group).toBe("in_progress")));
    const listed = (await now())!.map(({ name }) => name);
    await press(t("button.moveDown"));
    await act(async () => vi.waitFor(async () => expect((await now())!.map(({ name }) => name)).not.toEqual(listed)));
    await press(t("option.delete"));
    expect(native.alert.mock.calls.at(-1)?.[1]).toBe(t("option.confirmDelete", { name: "Review" }));
    await answer(t("common.delete"));
    await names(["Plan", "Build", "Test"]);
    // Everything went into the one change that waits.
    expect(await s.commands()).toHaveLength(1);
  });

  it("shows one without a name as hidden, leaves it alone, and sends it without a name and colour", async () => {
    const hidden = { id: "secret", group: "todo" } as unknown as (typeof options)[number];
    const s = await sheet([property("stage", "status", "Stage", { options: [hidden, ...options] })]);
    await press("Stage, " + t("type.status"));
    await press(t("option.hidden"));
    expect(says(t("mobileProperty.hiddenOption"))).toBe(true);
    expect(has(t("option.delete"))).toBe(false);
    expect(find("input", t("option.name"))).toBeUndefined();
    await press(t("common.back"));
    await press("Plan");
    await type(t("option.name"), "Idea");
    await s.queues({ type: "property.update" });
    const [command] = await s.commands();
    expect(command?.type === "property.update" && command.payload.config?.options?.find(({ id }) => id === "secret")).toEqual({ id: "secret", group: "todo" });
  });
});

it("lists the rows with more than one entry, and limits the column once told to keep the first", async () => {
  const s = await sheet([property("who", "person", "Assignee")], [row("Mow", null, { who: ["a", "b"] }), row("Rake", "Mow", { who: ["a"] })]);
  await press("Assignee, " + t("type.person"));
  await toggle(t("property.oneEntry"), true);
  // A row in the list opens, and the sheet makes way for it.
  await press("Mow, 2");
  expect(s.close).toHaveBeenCalledOnce();
  expect(s.openRow).toHaveBeenCalledExactlyOnceWith("Mow");
  expect(says(t("error.severalEntries", { name: "Assignee", count: 1 }))).toBe(true);
  expect(await s.commands()).toEqual([]);
  await press(t("property.oneEntryKeepFirst"));
  await s.queues({
    type: "property.setMeaning",
    payload: { id: "who", single: true, keep: "first" },
    base: { property: expect.any(String), cells: expect.any(String) },
  });
  await act(async () => vi.waitFor(() => expect(find("switch", t("property.oneEntry"))?.value).toBe(true)));
});

it("opens on the column whose header was tapped, and closes from there or once it is deleted", async () => {
  const s = await sheet(
    [property("a", "text", "A"), property("stage", "select", "Stage", { options: [{ id: "plan", name: "Plan", color: "gray" }] })],
    [],
    "stage",
  );
  expect((await element("input", t("property.name"))).value).toBe("Stage");
  expect(has("A, " + t("type.text"))).toBe(false);
  // From an option it goes back to the column first.
  await press("Plan");
  await press(t("common.back"));
  await press(t("common.close"));
  expect(s.close).toHaveBeenCalledOnce();
  await press(t("property.delete"));
  await answer(t("common.delete"));
  await act(async () => vi.waitFor(() => expect(s.close).toHaveBeenCalledTimes(2), 5_000));
  expect(await s.commands()).toMatchObject([{ type: "property.delete", payload: { id: "stage" } }]);
});

it.each(["closing the sheet", "leaving the app"])("saves a name being typed on %s", async (way) => {
  const s = await sheet([property("a", "text", "A")]);
  await press("A, " + t("type.text"));
  await type(t("property.name"), "  Typed  ", false);
  expect(await s.commands()).toEqual([]);
  if (way === "leaving the app") await act(async () => native.states.forEach((listener) => listener("background")));
  else await s.unmount();
  await vi.waitFor(async () => expect((await s.commands())[0]).toMatchObject({ type: "property.update", payload: { name: "Typed" } }), 5_000);
  expect(await s.commands()).toHaveLength(1);
});

it("doesn't write a name over one somebody else gave the column meanwhile", async () => {
  const s = await sheet([property("a", "text", "A")]);
  await press("A, " + t("type.text"));
  await type(t("property.name"), "Mine", false);
  s.projection.snapshot(selection.databaseId, [
    { type: "schema", ...selection, database: opened, properties: [title, property("a", "text", "Theirs")], role: "full" },
  ]);
  s.projection.nextFrames([{ type: "schema", ...selection, database: opened, properties: [title, property("a", "text", "Theirs")], role: "full" }]);
  await act(async () => void (await s.model.refresh(selection)));
  await act(async () => find("input", t("property.name"))!.onBlur!());
  await act(async () => vi.waitFor(() => expect(says(t("mobileProperty.changed"))).toBe(true)));
  expect(find("input", t("property.name"))!.value).toBe("Theirs");
  expect(await s.commands()).toEqual([]);
});

it("is not there for a linked placement, a shared row or a locked database", async () => {
  const s = await sheet([]);
  await element("pressable", label(title));
  await s.render({}, { owner: { pageId: "owner", blockId: "block" } });
  expect(native.elements.size).toBe(0);
  await s.render({}, { rowId: "row" });
  expect(native.elements.size).toBe(0);
  await s.render({
    schema: { type: "schema", ...selection, properties: [], role: "full", database: { title: "Journal", icon: null, locked: true } },
  });
  expect(native.elements.size).toBe(0);
});

describe("Number per", () => {
  const project = property("project", "relation", "Project", { databaseId: target.databaseId, single: true });
  const id = property("ref", "unique_id", "ID", { prefix: "TASK" });
  const key = property("key", "text", "Key");
  const numbered: NumberingPreview = {
    several: 0,
    total: 1,
    projects: [{ id: "web", title: "Website", key: "WEB", items: 3, given: 3, next: 1 }],
    without: { items: 1, given: 0, next: 5 },
  };
  async function setting({ online = true, refuse = [] as (Error | undefined)[] } = {}) {
    const numbering = vi.fn(async () => numbered);
    const setMeaning = vi.fn(async () => {
      const error = refuse.shift();
      if (error) throw error;
    });
    const s = await sheet([project, id], [], undefined, { online, server: { supportsItemKeys: () => true, numbering, setMeaning } });
    s.projection.snapshot(target.databaseId, [{ type: "schema", ...target, database: opened, properties: [title, key], role: "full" }]);
    await press("ID, " + t("type.unique_id"));
    await press(t("numberPer.title") + ", " + t("numberPer.all"));
    return { ...s, numbering, setMeaning };
  }
  const by = { relationPropertyId: "project", keyPropertyId: "key", prefix: "TASK" };
  const next = t("numberPer.next") + ": WEB";
  /** The columns of the projects, then the preview, then the preview with the prefix: each follows from what the last one drew. */
  const settles = async (check: () => boolean) => {
    for (let step = 0; step < 100 && !check(); step++) await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(check()).toBe(true);
  };
  const canSave = () => find("pressable", t("common.save"))?.disabled === false;
  const saves = async () => {
    await settles(canSave);
    await press(t("common.save"));
  };

  it("is switched on with the preview and a next number, and nothing waits in the queue", async () => {
    const s = await setting();
    await choose(t("numberPer.title"), "Project");
    await settles(canSave);
    expect((await element("input", next)).value).toBe("1");
    expect(says("3 rows · WEB-1 to WEB-3")).toBe(true);
    expect((await element("input", t("numberPer.prefix", { name: "Project" }))).value).toBe("TASK");
    await type(next, "40", false);
    expect(says("3 rows · WEB-40 to WEB-42")).toBe(true);
    await saves();
    await settles(() => has(t("numberPer.title") + ", " + t("numberPer.all")));
    expect(s.setMeaning.mock.calls).toEqual([
      [selection.databaseId, "ref", { numberBy: by, next: { web: 40 } }, { generation: expect.any(String), id: expect.any(String) }, expect.any(String)],
    ]);
    expect(await s.commands()).toEqual([]);
    expect(s.send).toHaveBeenCalled();
  });

  it("names the projects when the server refuses their keys, and says when it isn't sure", async () => {
    const rows = [{ id: "app", title: "App", key: "WEB", problem: "taken" as const }];
    const s = await setting({
      refuse: [
        new ConnectionError("timeout", { delivery: "unknown" }),
        new ConnectionError("api_error", {
          status: 409,
          serverCode: "project_keys_unfit",
          refusal: "The key of 1 row can't be used.",
          unfitKeys: { total: 1, rows },
        }),
      ],
    });
    await choose(t("numberPer.title"), "Project");
    await saves();
    expect(says(t("mobileProperty.numberPerUnsure"))).toBe(true);
    s.numbering.mockResolvedValue({
      ...numbered,
      projects: [...numbered.projects, { id: "app", title: "App", key: "WEB", items: 0, given: 0, problem: "taken" }],
    });
    await saves();
    await settles(() => says("App"));
    expect(says("The key of 1 row can't be used.")).toBe(true);
    expect(says("App")).toBe(true);
    expect(says(t("error.projectKeyTaken", { key: "WEB" }))).toBe(true);
    expect(find("pressable", t("common.save"))?.disabled).toBe(true);
  });

  it("can only be read without a connection, and says why", async () => {
    const s = await setting({ online: false });
    expect(says(t("mobileProperty.numberPerOffline"))).toBe(true);
    expect(find("pressable", t("numberPer.title"))?.disabled).toBe(true);
    expect(find("pressable", t("common.save"))?.disabled).toBe(true);
    expect(s.numbering).not.toHaveBeenCalled();
  });

  it("checks the prefix before anything is sent", async () => {
    const s = await setting();
    await choose(t("numberPer.title"), "Project");
    await settles(canSave);
    await type(t("numberPer.prefix", { name: "Project" }), "1A", false);
    expect(says(t("error.projectKeyFormat"))).toBe(true);
    expect(find("pressable", t("common.save"))?.disabled).toBe(true);
    expect(s.setMeaning).not.toHaveBeenCalled();
  });

  it("isn't offered by a server that doesn't take it from an iPad", async () => {
    await sheet([project, id]);
    await press("ID, " + t("type.unique_id"));
    await element("input", t("property.prefix"));
    expect(has(t("numberPer.title") + ", " + t("numberPer.all"))).toBe(false);
  });
});

describe("what options are offered for", () => {
  const by = (propertyId: string, ...isAnyOf: string[]) => ({ propertyId, isAnyOf });
  const option = (id: string, when?: ReturnType<typeof by>, name = id) => ({ id, name, color: "gray" as const, ...(when && { when }) });
  const project = (id: string, name: string): MobileDatabaseFrame => ({
    type: "relatedRow",
    databaseId: target.databaseId,
    raw: { id, title: name, values: {} },
    label: { title: name, databaseId: target.databaseId, icon: null },
  });
  const projects = [project("app", "App"), project("web", "Web")];
  const urgent = property("urgent", "checkbox", "Urgent");
  const area = (...options: ReturnType<typeof option>[]) => property("area", "select", "Area", { options });
  const search = {
    supportsRowSearch: () => true,
    rows: async () => ({ rows: [{ id: "web", title: "Web", icon: null, pageType: "document" as const }], more: false }),
  };
  const options = async (s: Awaited<ReturnType<typeof sheet>>) =>
    (await s.commands()).at(-1)!.payload as { config: { options: { id: string; when?: unknown }[] } };
  const checkbox = (name: string) =>
    act(async () =>
      vi.waitFor(() => {
        const found = [...native.elements.values()].find(({ props }) => props.accessibilityRole === "checkbox" && props.accessibilityLabel === name);
        expect(found, name).toBeDefined();
      }, 5_000),
    );

  it("asks for the column that decides, then for the values of each option, and keeps each tap", async () => {
    const s = await sheet([area(option("ui"), option("api")), urgent], [], "area");
    expect(has("ui")).toBe(true);
    await choose(t("option.offerBy"), "Urgent");
    // Nothing is limited yet, so nothing is sent.
    expect(await s.commands()).toEqual([]);
    expect(says(t("option.offerHelp"))).toBe(true);
    await press(`ui: ${t("option.offeredForAll")}`);
    await press(t("option.offeredForAll"));
    await checkbox(t("arrange.checked"));
    await press(t("arrange.checked"));
    await s.queues({ type: "property.update", payload: { id: "area", config: { options: [{ id: "ui", when: by("urgent", "true") }, { id: "api" }] } } });
    expect((await options(s)).config.options[1]).not.toHaveProperty("when");
    await press(t("common.back"));
    await press(t("option.offeredFor", { names: "Urgent: checked" }));
    // The last value taken off: offered everywhere again, and the column that decides stays.
    await press(t("option.offerForAll"));
    await press(t("common.back"));
    await element("pressable", t("option.offeredForAll"));
    await press(t("common.back"));
    await element("pressable", `ui: ${t("option.offeredForAll")}`);
    expect(find("pressable", t("option.offerBy"))?.accessibilityValue?.text).toBe("Urgent");
  });

  it("ends a limit with null, leaves the others alone, and keeps a value it can't name", async () => {
    const s = await sheet(
      [relation, area(option("ui", by("relation", "app")), option("api", by("relation", "app", "hidden")), option("css"))],
      projects,
      "area",
      { online: true, server: search },
    );
    await press(`api: ${t("option.offeredFor", { names: "App, No related" })}`);
    await press(t("option.offeredFor", { names: "App, No related" }));
    await checkbox("Web");
    await press("Web");
    await s.queues({
      payload: { config: { options: [{ id: "ui", when: by("relation", "app") }, { id: "api", when: by("relation", "app", "hidden", "web") }, { id: "css" }] } },
    });
    await press(t("common.back"));
    await press(t("common.back"));
    await press(`ui: ${t("option.offeredFor", { names: "App" })}`);
    await press(t("option.offeredFor", { names: "App" }));
    await press(t("option.offerForAll"));
    await s.queues({ payload: { config: { options: [{ id: "ui", when: null }, { id: "api" }, { id: "css" }] } } });
    await press(t("common.back"));
    // Another edit before that is sent doesn't bring the limit back.
    await type(t("option.name"), "Screens");
    await s.queues({
      payload: { config: { options: [{ id: "ui", name: "Screens", when: null }, { id: "api", when: by("relation", "app", "hidden", "web") }, { id: "css" }] } },
    });
    expect(await s.commands()).toHaveLength(1);
  });

  it("keeps the search, a tap and what others add when their changes arrive while the values are open", async () => {
    const before = [relation, area(option("ui", by("relation", "app")), option("css"))];
    const found = (id: string, title: string) => ({ id, title, icon: null, pageType: "document" as const });
    const rows = async () => ({ rows: [found("web", "Web"), found("shop", "Shop")], more: false });
    const s = await sheet(before, projects, "area", { online: true, server: { ...search, rows } });
    await press(`ui: ${t("option.offeredFor", { names: "App" })}`);
    await press(t("option.offeredFor", { names: "App" }));
    await checkbox("Web");
    await type(t("filter.searchRows"), "We", false);
    const arrives = (...options: ReturnType<typeof option>[]) =>
      act(async () => {
        s.projection.nextFrames([
          { type: "schema", ...selection, database: opened, properties: [title, relation, area(...options)].map((p, position) => ({ ...p, position })), role: "full" },
          project("shop", "Shop"),
        ]);
        expect(await s.model.refresh(selection)).toBe("current");
      });
    // Drawn as each `act` ends, and the columns are read in their own time.
    const chosen = async (...names: string[]) => {
      const now = () =>
        [...native.elements.values()]
          .flatMap(({ props }) => (props.accessibilityRole === "checkbox" && props.accessibilityState?.checked ? [props.accessibilityLabel] : []))
          .sort();
      for (const start = Date.now(); now().join() !== names.join() && Date.now() - start < 5_000; )
        await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(now()).toEqual(names);
    };
    await arrives(option("ui", by("relation", "app", "shop")), option("css"));
    expect(find("input", t("filter.searchRows"))?.value).toBe("We");
    await type(t("filter.searchRows"), "", false);
    await chosen("App", "Shop");
    await press("Web");
    await s.queues({ payload: { config: { options: [{ id: "ui", when: by("relation", "app", "shop", "web") }, { id: "css" }] } } });
    // The tap isn't sent yet, and stands over what comes next.
    await arrives(option("ui", by("relation", "app", "shop")), option("css"), option("new"));
    await chosen("App", "Shop", "Web");
    expect(await s.commands()).toHaveLength(1);
  });

  it("asks before another column decides, and takes the limits away", async () => {
    const s = await sheet([relation, urgent, area(option("ui", by("relation", "app")), option("css"))], projects, "area");
    await choose(t("option.offerBy"), "Urgent");
    expect(native.alert.mock.lastCall?.[1]).toBe(t("option.confirmOfferBy", { name: "Area" }));
    expect(await s.commands()).toEqual([]);
    await answer(t("mobileImport.continue"));
    await s.queues({ payload: { config: { options: [{ id: "ui", when: null }, { id: "css" }] } } });
    // The other one had none to take away.
    expect((await options(s)).config.options[1]).not.toHaveProperty("when");
    await element("pressable", `ui: ${t("option.offeredForAll")}`);
  });

  it("says how many options lose their limits with the column they depend on", async () => {
    const two = [relation, area(option("ui", by("relation", "app")), option("css", by("relation", "web")), option("api"))];
    await sheet(two, projects, "relation");
    await press(t("property.delete"));
    expect(native.alert.mock.lastCall?.[1]).toContain(t("option.limitsEnd", { count: 2, name: relation.name }));
  });

  it("asks nothing about limits where a type with options becomes another with options", async () => {
    const kind = property("kind", "select", "Kind", { options: [option("bug")] });
    await sheet([kind, area(option("ui", by("kind", "bug")))], [], "kind");
    await choose(t("property.type"), t("type.multi_select"));
    expect(native.alert.mock.lastCall?.[1]).not.toContain(t("option.limitsEnd", { count: 1, name: "Kind" }));
    await choose(t("property.type"), t("type.text"));
    expect(native.alert.mock.lastCall?.[1]).toContain(t("option.limitsEnd", { count: 1, name: "Kind" }));
  });

  it("shows a column that is gone, whose limits can only be taken away", async () => {
    const s = await sheet([area(option("ui", by("deleted", "x")))], [], "area");
    await press(`ui: ${t("option.offeredFor", { names: t("arrange.goneColumn") })}`);
    await press(t("option.offeredFor", { names: t("arrange.goneColumn") }));
    await press(t("option.offerForAll"));
    await s.queues({ payload: { config: { options: [{ id: "ui", when: null }] } } });
  });

  it("writes nothing when a column is only opened, and adds nothing where no column can decide", async () => {
    const s = await sheet([area(option("ui"))], [], "area");
    await press("ui");
    expect(has(t("option.offeredForAll"))).toBe(false);
    await press(t("common.back"));
    await element("pressable", "ui");
    expect(has(t("option.offerBy"))).toBe(false);
    expect(await s.commands()).toEqual([]);
  });

  it("isn't there for whoever can't edit the columns", async () => {
    const s = await sheet([area(option("ui", by("urgent", "true"))), urgent], [], "area");
    await s.render({ schema: { ...s.info.schema, role: "viewer" } });
    expect(native.elements.size).toBe(0);
  });
});

describe("Use as a task list", () => {
  const stage = property("stage", "status", "Stage");
  const phase = property("phase", "status", "Phase");
  const who = property("who", "person", "Assigned to");
  const contact = property("contact", "person", "Contact");
  const due = property("due", "date", "Bought on");
  const field = async (label: string) => (await element("pressable", label)).accessibilityValue?.text;
  const fields = async () => [await field(t("taskList.status")), await field(t("taskList.assignee")), await field(t("taskList.due"))];
  const means = (entry: DatabaseProperty, meaning: "task.status" | "task.assignee" | "task.due") => ({ ...entry, config: { ...entry.config, meaning: [meaning] } });

  it("suggests the columns that look like it, and declares the chosen ones in one change", async () => {
    const s = await sheet([stage, phase, contact, who, due], [], undefined, { tasks: true });
    expect(await fields()).toEqual(["Stage", "Assigned to", t("taskList.none")]);
    expect(has(t("taskList.stop"))).toBe(false);
    await choose(t("taskList.due"), "Bought on");
    await choose(t("taskList.assignee"), t("taskList.none"));
    await press(t("taskList.use"));
    await s.queues({ type: "properties.setTaskColumns", payload: { status: "stage", assignee: null, due: "due", expected: { status: null, assignee: null, due: null } } });
    expect(await s.commands()).toHaveLength(1);
    expect(s.send).toHaveBeenCalled();
    expect(s.close).toHaveBeenCalledOnce();
  });

  it("changes a list that is there, leaving out what nobody chose", async () => {
    const s = await sheet([means(stage, "task.status"), phase, who, due], [], undefined, { tasks: true });
    // Nobody is responsible in this list, though a column looks like it.
    expect(await fields()).toEqual(["Stage", t("taskList.none"), t("taskList.none")]);
    expect((await element("pressable", t("common.save"))).disabled).toBe(true);
    await choose(t("taskList.status"), "Phase");
    await press(t("common.save"));
    await s.queues({ type: "properties.setTaskColumns", payload: { status: "phase", expected: { status: "stage", assignee: null, due: null } } });
    expect(s.close).toHaveBeenCalledOnce();
  });

  it("switches it off", async () => {
    const s = await sheet([means(stage, "task.status"), means(due, "task.due")], [], undefined, { tasks: true });
    await press(t("taskList.stop"));
    await s.queues({ type: "properties.setTaskColumns", payload: { status: null, assignee: null, due: null, expected: { status: "stage", assignee: null, due: "due" } } });
    expect(s.close).toHaveBeenCalledOnce();
  });

  it("says what is missing: a status column, or one that is the status now", async () => {
    await sheet([who], [], undefined, { tasks: true });
    await act(async () => vi.waitFor(() => expect(says(t("taskList.noStatus"))).toBe(true), 5_000));
    expect((await element("pressable", t("taskList.use"))).disabled).toBe(true);
    native.elements.clear();
    await sheet([stage, means(who, "task.assignee")], [], undefined, { tasks: true });
    await act(async () => vi.waitFor(() => expect(says(t("taskList.ended"))).toBe(true), 5_000));
    expect(has(t("taskList.stop"))).toBe(true);
  });
});
