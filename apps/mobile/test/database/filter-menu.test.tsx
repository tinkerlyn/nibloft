// The filter menu as people use it, over a replica: choosing rows, "This page", "Make exact", limits, and what it says offline.
import { createRequire } from "node:module";
import { act, isValidElement, useId, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import type { DatabaseSelection } from "../../src/database/model";
import type { DatabaseTransport } from "../../src/database/model/types";
import { relatedRowsOf } from "../../src/database/view-config/relatedRows";
import { ViewControls } from "../../src/database/view-config/ViewControls";
import type { DatabaseProperty, DatabaseViewInfo, MobileDatabaseFrame, MobileDatabaseRows, ViewFilter } from "../../src/reuse/database";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import { tIn } from "../../src/reuse/i18n";
import { readOutbox } from "../../src/sync/outbox";
import { device, fakeProjection, follow, opened, property, relation, row, selection, session, target } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

type NativeProps = {
  children?: ReactNode;
  accessibilityLabel?: string;
  accessibilityRole?: string;
  accessibilityState?: { checked?: boolean; disabled?: boolean };
  accessibilityValue?: { text: string };
  onSubmitEditing?: () => void;
  style?: unknown;
  disabled?: boolean;
  value?: string | boolean;
  data?: { id: string; label: string }[];
  ListFooterComponent?: ReactNode;
  renderItem?: (item: { item: { id: string; label: string } }) => ReactNode;
  onPress?: () => void;
  onBlur?: () => void;
  onChangeText?: (text: string) => void;
  onValueChange?: (on: boolean) => void;
};
const native = vi.hoisted(() => ({
  elements: new Map<string, { kind: string; props: NativeProps }>(),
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
    if (props.data)
      return [...props.data.map((item) => <Item key={item.id}>{props.renderItem!({ item })}</Item>), <Item key="footer">{props.ListFooterComponent}</Item>];
    return renderChildren ? props.children : null;
  };
}
const Item = ({ children }: { children: ReactNode }) => children;

vi.mock("react-native", () => ({
  Alert: { alert() {} },
  AppState: { addEventListener: () => ({ remove() {} }) },
  FlatList: record("list"),
  Keyboard: { dismiss() {} },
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
vi.mock("../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ scheme: "light", t }) }));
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
/** The replica, the server and the pause while typing take their own time; what they bring is drawn as each `act` ends. */
async function until(check: () => void) {
  for (const start = Date.now(); ;) {
    try {
      return check();
    } catch (error) {
      if (Date.now() - start > 5_000) throw error;
    }
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  }
}
async function element(kind: string, label: string) {
  await until(() => expect(find(kind, label), `${kind} "${label}"`).toBeDefined());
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

const cleanup: (() => Promise<unknown>)[] = [];
beforeEach(() => {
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

const title = property("title", "title", "Name");
const page = (id: string, kind: "database" | "page" = "database"): MobileCatalogEntry => ({
  type: "page",
  id,
  workspaceId: "space",
  parentId: null,
  title: id,
  icon: null,
  pageType: null,
  kind,
  role: "full",
  position: 0,
  tree: null,
});
const related = (id: string, label: string, keys?: Record<string, string>): MobileDatabaseFrame => ({
  type: "relatedRow",
  databaseId: target.databaseId,
  raw: { id, title: label, values: {}, ...(keys && { keys }) },
  label: { title: label, databaseId: target.databaseId, icon: null },
});
const sprint = (id: string, label: string, after: string | null): MobileDatabaseFrame => {
  const frame = row(id, after, {});
  return { ...frame, row: { ...frame.row, title: label } };
};
const sprints: MobileDatabaseFrame[] = [
  { type: "schema", databaseId: target.databaseId, database: opened, properties: [title], role: "full" },
  sprint("s1", "Sprint 1", null),
  sprint("s2", "Sprint 12", "s1"),
  sprint("s3", "Autumn", "s2"),
];
const found = (...rows: [id: string, title: string, key?: string][]): MobileDatabaseRows => ({
  rows: rows.map(([id, title, key]) => ({ id, title, icon: null, pageType: "document", ...(key && { key }) })),
  more: false,
});

type Options = {
  config?: DatabaseViewInfo["config"];
  properties?: DatabaseProperty[];
  frames?: MobileDatabaseFrame[];
  /** The related database is kept on the iPad. */
  whole?: boolean;
  /** The server's answers. Without it there is no connection. */
  rows?: (text: string) => MobileDatabaseRows;
  owner?: { pageId: string; blockId: string };
};
async function menu({ config = {}, properties = [relation], frames = [related("s1", "Sprint 1")], whole, rows, owner }: Options = {}) {
  const linked = owner && { linked: { ...owner, canEditViews: true, inherited: false } };
  const projection = fakeProjection([
    { type: "schema", ...selection, database: opened, properties: [title, ...properties], role: "full", ...linked },
    { type: "view", view: { id: "view", type: "table", name: "Table", position: 0, config } },
    ...frames,
  ]);
  const asked: string[] = [];
  const transport: DatabaseTransport = {
    ...projection.transport,
    session: async () => session,
    supportsRowSearch: () => !!rows,
    rows: async (_databaseId, text) => {
      asked.push(text);
      return rows!(text);
    },
  };
  const local = await device(transport, undefined, { catalog: [page("source"), page("target"), page("s1", "page")], viewCommands: true });
  cleanup.push(local.close);
  const { model } = local;
  const scope: DatabaseSelection = owner ? { ...selection, owner } : selection;
  await follow(model, scope);
  if (whole) {
    projection.snapshot(target.databaseId, sprints);
    await follow(model, target);
  }
  const view = model.openView(scope);
  cleanup.push(async () => view.close());
  const info = (await view.read(0, 0))!.info;
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
    textContent: "",
  });
  const relatedRows = relatedRowsOf(model, scope, !!rows);
  const close = vi.fn();
  await act(async () =>
    root.render(
      <ViewControls
        info={info}
        creatable={[]}
        newId={() => "new"}
        editorOptions={() => view.editorOptions()}
        relatedRows={relatedRows}
        submit={async (action) => void (await model.changeView(scope, action))}
        open="menu"
        onClose={close}
      />,
    ),
  );
  cleanup.push(async () => act(async () => root.unmount()));
  const count = (config.filters?.length ?? 0) + (config.simpleFilters?.length ?? 0);
  await press(`${t("view.filter")}, ${count || t("calc.none")}`);
  await element("text", t("filter.advanced"));
  const sent = async () => (await local.replica.readSnapshot((tx) => readOutbox(tx))).at(-1);
  /** Saves, and gives back the filters that are sent. */
  const save = async () => {
    await press(t("common.save"));
    await until(() => expect(close).toHaveBeenCalled());
    const entry = await sent();
    return entry && (entry.command.payload as { config: DatabaseViewInfo["config"] }).config;
  };
  return { ...local, asked, save, sent, close };
}
/** What VoiceOver reads of the picker's rows, with the chosen ones marked. */
const listed = () =>
  [...native.elements.values()]
    .filter(({ props }) => props.accessibilityRole === "checkbox")
    .map(({ props }) => (props.accessibilityState!.checked ? "✓ " : "") + props.accessibilityLabel);
const lists = (...rows: string[]) => until(() => expect(listed().sort()).toEqual([...rows].sort()));
const value = () => find("pressable", t("filter.value"))?.accessibilityValue?.text;
const condition = () => find("pressable", t("filter.condition"))?.accessibilityValue?.text;
const addFilter = async (name: string) => {
  await press(t("filter.add"));
  await press(name);
};
const search = t("filter.searchRows");
const is = (...rowIds: string[]): ViewFilter => ({ propertyId: relation.id, operator: "contains", rowIds });

it("filters a relation on rows chosen offline from the kept database, then turns the condition around", async () => {
  const s = await menu({ whole: true });
  await addFilter("Related");
  expect([condition(), value()]).toEqual(["is", t("common.choose")]);
  await press(t("filter.value"));
  await lists("Sprint 1", "Sprint 12", "Autumn");
  expect(says(t("mobileView.rowsOffline"))).toBe(false);
  await type(search, "sprint 12", false);
  await lists("Sprint 12");
  // Return takes the best one and leaves the field ready for the next.
  await act(async () => find("input", search)!.onSubmitEditing!());
  expect(find("input", search)!.value).toBe("");
  await lists("Sprint 1", "✓ Sprint 12", "Autumn");
  await press("Autumn");
  await press(t("common.back"));
  expect([condition(), value()]).toEqual(["is any of", "Sprint 12, Autumn"]);
  await choose(t("filter.condition"), "is none of");
  expect([condition(), value()]).toEqual(["is none of", "Sprint 12, Autumn"]);
  expect(JSON.stringify(await s.save())).toBe('{"simpleFilters":[{"propertyId":"relation","operator":"not_contains","rowIds":["s2","s3"]}]}');
});

it("lists the chosen rows first and takes one out", async () => {
  const s = await menu({ whole: true, config: { filters: [is("s3", "s1")] } });
  expect(value()).toBe("Autumn, Sprint 1");
  await press(t("filter.value"));
  await lists("✓ Autumn", "✓ Sprint 1", "Sprint 12");
  expect(listed()[0]).toBe("✓ Autumn");
  await press("Autumn");
  await lists("Autumn", "✓ Sprint 1", "Sprint 12");
  await press(t("common.back"));
  expect([condition(), value()]).toEqual(["is", "Sprint 1"]);
  expect(await s.save()).toEqual({ filters: [is("s1")] });
});

it("says offline that there are more rows than those here, and that none can be chosen without any", async () => {
  await menu();
  await addFilter("Related");
  await press(t("filter.value"));
  await lists("Sprint 1");
  expect(says(t("mobileView.rowsOffline"))).toBe(true);
  await type(search, "autumn", false);
  await lists();
  expect(says(t("mobileView.noRowsOffline"))).toBe(true);
});

it("finds rows on the server that aren't here, and keeps their titles with the edit", async () => {
  const s = await menu({ rows: (text) => (text ? found(["far", "Empty sprint", "WEB-4"]) : { ...found(["s1", "Sprint 1"], ["x", ""]), more: true }) });
  await addFilter("Related");
  await press(t("filter.value"));
  await lists("Sprint 1", t("common.untitled"));
  expect(says(t("filter.moreRows"))).toBe(true);
  await type(search, "web-4", false);
  await lists("WEB-4, Empty sprint");
  expect(s.asked).toEqual(["", "web-4"]);
  await press("WEB-4, Empty sprint");
  await press(t("common.back"));
  expect(value()).toBe("Empty sprint");
  expect(await s.save()).toEqual({ simpleFilters: [is("far")] });
  expect((await s.sent())!.effect.view?.named).toMatchObject({ far: { title: "Empty sprint", databaseId: target.databaseId } });
});

it("shows a row taken by a search as chosen, also when it isn't among the first rows", async () => {
  const first = Array.from({ length: 20 }, (_, i): [string, string] => [`r${i}`, `Row ${i}`]);
  const s = await menu({ rows: (text) => (text ? found(["far", "Empty sprint", "WEB-4"]) : { ...found(...first), more: true }) });
  await addFilter("Related");
  await press(t("filter.value"));
  const others = first.slice(1).map(([, title]) => title);
  await lists("Row 0", ...others);
  await type(search, "empty", false);
  await lists("WEB-4, Empty sprint");
  await act(async () => find("input", search)!.onSubmitEditing!());
  await lists("✓ WEB-4, Empty sprint", "Row 0", ...others);
  // One of the first rows is listed once, and the row taken by the search can be taken out again.
  await press("Row 0");
  await lists("✓ WEB-4, Empty sprint", "✓ Row 0", ...others);
  await press("WEB-4, Empty sprint");
  await lists("WEB-4, Empty sprint", "✓ Row 0", ...others);
  await press(t("common.back"));
  expect(await s.save()).toEqual({ simpleFilters: [is("r0")] });
});

it("offers what is here when the server can't be reached, and nothing of a database it no longer opens", async () => {
  const failing: { status?: number } = {};
  await menu({
    whole: true,
    rows: () => {
      throw new ConnectionError(failing.status ? "api_error" : "offline", { status: failing.status });
    },
  });
  await addFilter("Related");
  await press(t("filter.value"));
  await lists("Sprint 1", "Sprint 12", "Autumn");
  failing.status = 404;
  await type(search, "sprint", false);
  await until(() => expect(says(t("cell.relatedUnavailable"))).toBe(true));
  expect(listed()).toEqual([]);
});

it("offers this page where the view lies on a row of the related database, and nowhere else", async () => {
  const s = await menu({ whole: true, owner: { pageId: "s1", blockId: "block" } });
  await addFilter("Related");
  await press(t("filter.value"));
  await lists(t("filter.thisPage"), "Sprint 1", "Sprint 12", "Autumn");
  await press(t("filter.thisPage"));
  await press(t("common.back"));
  expect(value()).toBe("This page");
  expect(await s.save()).toEqual({ simpleFilters: [is("@page")] });
});

it("doesn't offer this page in the database itself", async () => {
  await menu({ whole: true });
  await addFilter("Related");
  await press(t("filter.value"));
  await lists("Sprint 1", "Sprint 12", "Autumn");
});

const makeExact = (title: string) => t("filter.makeExact", { title });
const text = (value: string): ViewFilter => ({ propertyId: relation.id, operator: "not_contains", value });

it("makes a text exact when all rows are here and one title fits", async () => {
  const s = await menu({ whole: true, config: { filters: [text("sprint 12")] } });
  expect(condition()).toBe("does not contain");
  await press(makeExact("Sprint 12"));
  expect([condition(), value()]).toEqual(["is not", "Sprint 12"]);
  expect(JSON.stringify(await s.save())).toBe('{"filters":[{"propertyId":"relation","operator":"not_contains","rowIds":["s2"]}]}');
});

it("doesn't make a text exact that several titles fit, or offline without all rows", async () => {
  await menu({ whole: true, config: { filters: [text("sprint 1")] } });
  await type(t("filter.value"), "sprint", false);
  await element("input", t("filter.value"));
  expect([has(makeExact("Sprint 1")), has(makeExact("Sprint 12"))]).toEqual([false, false]);
});

it("asks the server whether a text means one row when not all are here", async () => {
  const s = await menu({
    config: { filters: [text("sprint 1")] },
    rows: (text) => (text === "sprint 1" ? found(["s1", "Sprint 1"], ["s2", "Sprint 12"]) : found(["s2", "Sprint 12"])),
  });
  await until(() => expect(s.asked).toEqual(["sprint 1"]));
  expect(has(makeExact("Sprint 1"))).toBe(false);
  await type(t("filter.value"), "sprint 12", false);
  await press(makeExact("Sprint 12"));
  expect(await s.save()).toEqual({ filters: [{ ...is("s2"), operator: "not_contains" }] });
  expect((await s.sent())!.effect.view?.named).toMatchObject({ s2: { title: "Sprint 12" } });
});

it("never makes a text exact offline from a part of the rows", async () => {
  await menu({ config: { filters: [text("sprint 1")] } });
  await element("input", t("filter.value"));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 100)));
  expect(has(makeExact("Sprint 1"))).toBe(false);
});

it("names what it can, and shows no id", async () => {
  const s = await menu({ config: { filters: [is("s1", "hidden-row"), { ...is("s1"), propertyId: "gone-column" }] } });
  const shown = JSON.stringify(
    [...native.elements.values()].map(({ props }) => [props.accessibilityLabel, props.accessibilityValue, childText(props.children)]),
  );
  expect(value()).toBe("Sprint 1, An item you can’t see");
  expect(shown).toContain(t("mobileDatabase.deletedProperty"));
  expect(shown).not.toMatch(/hidden-row|gone-column/);
  await s.replica.write((tx) => tx.run({ table: "database_frames" }, "DELETE FROM database_frames WHERE kind = 'relatedRow'"));
});

it("stops at 100 rows in a condition and at 1,000 in a view, and says so", async () => {
  const ids = (name: string, count: number) => Array.from({ length: count }, (_, i) => `${name}${i}`);
  await menu({ whole: true, config: { filters: [is("s1", ...ids("a", 99))] } });
  await press(t("filter.value"));
  await element("pressable", "Autumn");
  expect(find("pressable", "Autumn")!.disabled).toBe(true);
  expect(find("pressable", "Sprint 1")!.disabled).toBe(false);
  expect(says(t("filter.rowsLimit", { max: 100 }))).toBe(true);
  await press("Sprint 1");
  expect(find("pressable", "Autumn")!.disabled).toBe(false);
});

it("counts the rows of all conditions of the view", async () => {
  const ids = (name: string, count: number) => Array.from({ length: count }, (_, i) => `${name}${i}`);
  const others = Array.from({ length: 10 }, (_, n) => is(...ids(`${n}-`, 100)));
  await menu({ whole: true, config: { simpleFilters: [{ propertyId: relation.id, operator: "contains", value: null }], filters: others } });
  await press(t("filter.value"));
  await element("pressable", "Autumn");
  expect(find("pressable", "Autumn")!.disabled).toBe(true);
  expect(says(t("filter.viewRowsLimit", { max: 1000 }))).toBe(true);
});

it("shows a condition it doesn't know as kept, and leaves it alone while others change", async () => {
  const future = { propertyId: relation.id, operator: "linked_within", depth: 2 } as unknown as ViewFilter;
  const s = await menu({ whole: true, config: { filters: [future, is("s1")] } });
  expect(says(`Related · ${t("mobileView.keptCondition")}`)).toBe(true);
  await press(t("filter.value"));
  await press("Autumn");
  await press(t("common.back"));
  expect(await s.save()).toEqual({ filters: [future, is("s1", "s3")] });
});

it("offers 'is blocked' in a database with dependencies", async () => {
  const own = (id: string, name: string, role: string) =>
    property(id, "relation", name, { databaseId: selection.databaseId, role, twinPropertyId: id === "a" ? "b" : "a" } as never);
  const s = await menu({ properties: [own("a", "Blocked by", "blockedBy"), own("b", "Blocks", "blocks")] });
  await addFilter(t("filter.blocked"));
  expect(condition()).toBe("is blocked");
  await choose(t("filter.condition"), "is not blocked");
  expect(await s.save()).toEqual({ simpleFilters: [{ propertyId: "$blocked", operator: "unchecked", value: null }] });
});
