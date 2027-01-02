// "Customise page" as people use it, opened from the page of an item over a replica: what each control makes of the
// arrangement, against the steps that the web's editor takes (packages/shared), and what is queued.
import { createHash } from "node:crypto";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseRowPage } from "../../src/database/DatabaseRowPage";
import { ArrangeSheet } from "../../src/database/presentation/ArrangeSheet";
import { editorLines, editorLists, dropped, kindName, spotAt, stepped, type Line, type Moved } from "../../src/database/presentation/editor";
import type { DatabaseTransport } from "../../src/database/model";
import { liveTiming } from "../../src/database/model/live";
import type { DatabaseProperty, MobileDatabaseFrame } from "../../src/reuse/database";
import { tIn } from "../../src/reuse/i18n";
import {
  addLayout,
  addSection,
  addSingle,
  addView,
  addTab,
  arrangedSections,
  arrangedTabs,
  deleteLayout,
  deleteSection,
  deleteTab,
  foldSection,
  inLayout,
  limitLayout,
  limitProperty,
  limitSection,
  listedAt,
  moveProperty,
  pinProperty,
  placeSection,
  presentationDocumentSchema,
  renameLayout,
  renameSection,
  renameTab,
  setHeader,
  showProperty,
  SINGLE_KINDS,
  startDocument,
  stepLayout,
  stepPinned,
  stepProperty,
  stepTab,
  unpinProperty,
  withoutColumns,
  type Place as PagePlace,
  type PresentationDocument,
} from "../../src/reuse/presentation";
import { acknowledge, planBatch, readOutbox } from "../../src/sync/outbox";
import type { PageFrame } from "../../src/sync/types";
import { page } from "../downloads/fixtures";
import { at, device, fakeProjection, follow, generation, property, row, selection, session, target } from "./fixture";
import { nativeRoot, type Element } from "./native-tree";

vi.setConfig({ testTimeout: 30_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const ui = vi.hoisted(() => ({ open: vi.fn(), alert: vi.fn(), said: vi.fn(), ids: 0 }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("./native-tree");
  const { createElement, Fragment } = await import("react");
  const List = native("FlatList");
  return {
    AccessibilityInfo: { announceForAccessibility: ui.said },
    ActivityIndicator: native("ActivityIndicator"),
    Alert: { alert: ui.alert },
    Animated: {
      View: native("Ghost"),
      ValueXY: class {
        setValue() {}
        getTranslateTransform() {
          return [];
        }
      },
    },
    AppState: { addEventListener: () => ({ remove() {} }) },
    FlatList: ({ data, renderItem, keyExtractor, ListFooterComponent, ...props }: any) => (
      <List {...props}>
        {data.map((item: unknown) => createElement(Fragment, { key: keyExtractor(item) }, renderItem({ item })))}
        {ListFooterComponent}
      </List>
    ),
    Keyboard: { addListener: () => ({ remove() {} }), dismiss() {} },
    Modal: native("Modal"),
    Platform: { select: () => "Menlo" },
    Pressable: native("Pressable"),
    ScrollView: native("ScrollView"),
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5, absoluteFill: {} },
    Switch: native("Switch"),
    Text: native("Text"),
    TextInput: native("Input"),
    useWindowDimensions: () => ({ width: 1194, height: 834, fontScale: 1 }),
    View: native("View"),
  };
});
vi.mock("react-native-safe-area-context", async () => ({ SafeAreaView: (await import("./native-tree")).native("Safe") }));
vi.mock("../../modules/shell", async () => {
  const { native } = await import("./native-tree");
  return {
    NativeShellSymbol: () => null,
    NativeDiscussionViewport: () => null,
    NativeSheetContent: native("Sheet"),
    NativeSheetBar: native("Bar"),
    NativeTaskKeys: native("Keys"),
  };
});
vi.mock("../../modules/popover", async () => ({ NativeMenuButton: (await import("./native-tree")).native("Menu") }));
vi.mock("../../modules/controls", async () => {
  const { native } = await import("./native-tree");
  return { SegmentedControl: native("Segments"), MenuButton: native("MenuButton") };
});
vi.mock("../../src/discussion/DiscussionPanel", async () => ({ DiscussionPanel: (await import("./native-tree")).native("Discussion") }));
vi.mock("../../src/database/page/BacklinksSection", async () => ({ BacklinksSection: (await import("./native-tree")).native("Backlinks") }));
vi.mock("../../src/database/page/ViewSection", async () => ({ ViewSection: (await import("./native-tree")).native("ShownView") }));
vi.mock("../../src/database/page/FilesSection", async () => ({ FilesSection: (await import("./native-tree")).native("Files") }));
vi.mock("../../src/database/files/useFileCells", () => ({ usePageFilesSupported: () => false }));
vi.mock("../../src/database/page/ItemCover", async () => ({ ItemCover: (await import("./native-tree")).native("Cover") }));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  const presentation = { t: tIn.bind(null, "en"), locale: "en", scheme: "light", dateOrder: null };
  return { useAccountPreferences: () => ({}), useAccountPresentation: () => presentation };
});
vi.mock("../../src/sync/native", () => ({ openAccountDatabaseModel: ui.open, nativePageId: () => "new-" + ++ui.ids }));
vi.mock("../../src/connection/runtime", () => ({ connection: {} }));
vi.mock("../../src/downloads/ReaderActions", () => ({ usePageReader: () => undefined }));
vi.mock("../../src/document/read/DocumentReader", async () => ({
  DocumentReader: (await import("./native-tree")).native("Reader"),
  useDocumentEditable: () => false,
  rowFrame: () => undefined,
}));
vi.mock("../../src/plugins/fallback/PluginPage", () => ({}));
vi.mock("../../src/database/ProjectionAction", () => ({
  ProjectionAction: () => null,
  ProjectionStatus: () => null,
  useProjection: () => ({ message: "common.loading" }),
}));
vi.mock("../../src/database/cells", async () => {
  const { native } = await import("./native-tree");
  return { Cell: native("Cell"), CellEditor: native("Editor") };
});

const t = (key: Parameters<typeof tIn>[1], vars?: Parameters<typeof tIn>[2]) => tIn("en", key, vars);
const option = (id: string) => ({ id, name: id.toUpperCase(), color: "gray" as const });
const link = property("blocks", "relation", "Blocks", { databaseId: selection.databaseId, role: "blocks" });
const columns: DatabaseProperty[] = [
  property("name", "title", "Name"),
  property("kind", "select", "Kind", { options: [option("bug"), option("idea")] }),
  property("state", "status", "State", { options: [option("open"), option("closed")] }),
  property("tags", "multi_select", "Tags", { options: [option("red"), option("blue")] }),
  property("project", "relation", "Project", { databaseId: target.databaseId }),
  property("who", "person", "Who"),
  property("done", "checkbox", "Done"),
  property("steps", "text", "Steps"),
  property("budget", "number", "Budget"),
];
const related = (id: string, title: string): MobileDatabaseFrame => ({
  type: "relatedRow",
  databaseId: target.databaseId,
  raw: { id, title, values: {} },
  label: { title, databaseId: target.databaseId, icon: null },
});
const on = (propertyId: string, ...isAnyOf: string[]) => ({ propertyId, isAnyOf });
const section = (id: string, ids: string[], extra: object = {}) => ({
  id,
  kind: "properties",
  title: id,
  folded: false,
  items: ids.map((propertyId) => ({ propertyId, show: "always" })),
  ...extra,
});
const plain = (kind: string, id = kind) => ({ id, kind, title: "", folded: false });
/** What stands under the properties on the standard page: an arrangement that names it is edited as it is. */
const standard = ["links", "text", "backlinks", "activity"].map((kind) => plain(kind));
const doc = (main: object[], properties: PresentationDocument["properties"] = {}) =>
  presentationDocumentSchema.parse({
    format: 1,
    layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: [...main, ...standard], side: [] }] }],
    properties,
  });
const plan = doc([section("Plan", ["kind", "budget"]), section("Bug", ["steps", "done"], { when: on("kind", "bug") })]);

const revision = (version: number) => `${version}.0.${createHash("sha256").update("presentation").digest("hex")}.${"c".repeat(64)}`;
const signed = (version: number) => ({
  id: selection.databaseId,
  revision: revision(version),
  fields: { presentation: { revision: revision(version), value: version } },
  incarnation: generation,
});
const identity = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "owner" };

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  ui.ids = 0;
});

type Options = {
  properties?: DatabaseProperty[];
  role?: "full" | "editor" | "commenter" | "viewer";
  locked?: boolean;
  /** `null`: somebody with a part of the database. */
  version?: number | null;
  online?: boolean;
  server?: Partial<DatabaseTransport>;
  frames?: MobileDatabaseFrame[];
  /** Databases beside this one, by their ids. */
  others?: Record<string, string>;
  heldId?: string;
};
async function mount(
  document: PresentationDocument | null,
  { properties = columns, role = "editor", locked = false, version = 1, online = false, server, frames = [], others = {} }: Options = {},
) {
  let live = version ?? 0;
  const presentation = (document: PresentationDocument | null, version: number | null): MobileDatabaseFrame => ({
    type: "presentation",
    databaseId: selection.databaseId,
    version,
    document,
  });
  const schema = (properties: DatabaseProperty[]): MobileDatabaseFrame => ({
    type: "schema",
    ...selection,
    role,
    properties: properties.map((entry, position) => ({ ...entry, position })),
    database: { title: "Items", icon: null, locked },
  });
  let state = { properties, document, version, role };
  const whole = (): MobileDatabaseFrame[] => [
    { ...schema(state.properties), role: state.role } as MobileDatabaseFrame,
    { type: "relatedSchema", databaseId: target.databaseId, properties: [property("title", "title")] },
    presentation(state.document, state.version),
    related("web", "Web"),
    related("docs", "Docs"),
    ...frames,
    row("item", null, { kind: "bug", steps: "Open it" }),
    row("other", "item", {}),
  ];
  const projection = fakeProjection(whole());
  const frame: PageFrame = { ...page(selection.databaseId), title: "Items", kind: "database", role, ...(locked && { locked }) };
  const beside = Object.entries(others).map(([id, title]) => ({ ...page(id), title, kind: "database" as const, role }));
  const catalog = [frame, ...beside, { ...page("item"), kind: "row" as const, parentId: selection.databaseId, pageType: "document", role }];
  const d = await device(
    {
      ...projection.transport,
      presentationRevision: async () => signed(live),
      supportsPeople: () => true,
      people: async () =>
        ({
          revision: "p",
          users: [
            { id: "ann", name: "Ann" },
            { id: "bo", name: "Bo" },
          ],
        }) as never,
      ...server,
    },
    undefined,
    { catalog, propertyCommands: true },
  );
  cleanup.push(d.close);
  expect(await follow(d.model)).toBe("current");
  await d.model.people.refresh(selection);
  ui.open.mockResolvedValue(d.model);
  const tree = nativeRoot();
  cleanup.push(tree.unmount);
  const send = vi.fn();
  const all = () => tree.container.all();
  const names = new Set(properties.map(({ id }) => id));
  /** Lets time pass inside `act`, so that answers that come meanwhile are drawn. */
  const until = async (check: () => void | Promise<void>) => {
    const end = Date.now() + 5000;
    for (;;) {
      try {
        return await check();
      } catch (error) {
        if (Date.now() > end) throw error;
      }
      await act(() => new Promise<void>((done) => void setTimeout(done, 5)));
    }
  };
  const inSheet = () =>
    all()
      .find(({ kind }) => kind === "Modal")
      ?.all() ?? [];
  const labelled = (kind: string, label: string) =>
    inSheet().find((element) => element.kind === kind && ((element.props.accessibilityLabel ?? element.props.label ?? element.text) as string) === label);
  const element = async (kind: string, label: string) => {
    await until(() =>
      expect(
        labelled(kind, label),
        `${kind} "${label}" among ${inSheet()
          .filter((e) => e.kind === kind)
          .map((e) => e.props.accessibilityLabel ?? e.text)}`,
      ).toBeDefined(),
    );
    return labelled(kind, label)!;
  };
  /** The line of a property or section, whatever its condition adds to its name. */
  const line = (id: string) => {
    const handle = inSheet().find(({ props }) => props.testID === "handle:" + id)!;
    const others = handle.parentNode!.all();
    return {
      handle,
      main: others.find(({ kind, props }) => kind === "Pressable" && props.accessibilityActions)!,
      menu: others.find(({ kind }) => kind === "Menu"),
    };
  };
  const bar = () => inSheet().find(({ kind }) => kind === "Bar")!.props;
  const command = (command: "close" | "submit") => act(async () => void bar().onSheetCommand({ nativeEvent: { command } }));
  const commands = async () => (await d.replica.readSnapshot((tx) => readOutbox(tx))).map(({ command }) => command);
  return {
    ...d,
    projection,
    send,
    all,
    until,
    tree,
    bar,
    line,
    commands,
    inSheet,
    says: (text: string) => inSheet().some((element) => element.kind === "Text" && element.text === text),
    has: (kind: string, label: string) => !!labelled(kind, label),
    page: async () => {
      await tree.render(
        <DatabaseRowPage
          {...{ identity, ...selection, rowId: "item", held: [], online, weekStartsOn: 1, canEdit: true, send }}
          {...{ offline: !online, pages: new Map(), renderSurface: () => null }}
        />,
      );
      await until(() => expect(all().some(({ kind }) => kind === "Cell")).toBe(true));
    },
    menu: () => all().find(({ kind }) => kind === "Menu"),
    open: async () => {
      await act(async () =>
        all()
          .find(({ kind }) => kind === "Menu")!
          .props.onMenuAction({ nativeEvent: { id: "arrange" } }),
      );
      await until(() => expect(bar().title).toBe(t("arrange.title")));
    },
    review: async (heldId: string, close = vi.fn()) => {
      await tree.render(<ArrangeSheet model={d.model} {...selection} heldId={heldId} online={online} send={send} close={close} />);
      await until(() => expect(bar().title).toBe(t("mobileArrange.review")));
      return close;
    },
    press: async (label: string) => {
      const button = await element("Pressable", label);
      expect(button.props.disabled, label).toBeFalsy();
      await act(async () => button.props.onPress());
    },
    element,
    openLine: (id: string) => act(async () => line(id).main.props.onPress()),
    act: (id: string, actionName: "up" | "down" | "to") => act(async () => line(id).main.props.onAccessibilityAction({ nativeEvent: { actionName } })),
    show: (id: string, value: string) => act(async () => line(id).menu!.props.onMenuAction({ nativeEvent: { id: value } })),
    type: async (label: string, text: string) => {
      const field = await element("Input", label);
      await act(async () => field.props.onChangeText(text));
    },
    back: () => command("close"),
    submit: () => command("submit"),
    answer: (label: string) =>
      act(async () =>
        ui.alert.mock.calls
          .at(-1)![2]
          .find(({ text }: { text: string }) => text === label)
          .onPress?.(),
      ),
    /** What of the properties the list shows: "# Plan", "kind", … */
    outline: () =>
      inSheet().flatMap(({ kind, props, parentNode }) => {
        const id = (props.testID as string | undefined)?.replace("handle:", "");
        if (kind !== "Pressable" || !id) return [];
        const name = parentNode!.all().find(({ props }) => props.accessibilityActions)!.props.accessibilityLabel as string;
        if (name.startsWith(t("arrange.tab") + ", ")) return ["## " + id];
        if (!name.startsWith(t("arrange.section") + ", ")) return [id];
        return SINGLE_KINDS.some((one) => name.startsWith(`${t("arrange.section")}, ${kindName(one, t)}`)) ? [] : ["# " + id];
      }),
    /** Which sections of any kind stand in each column, from top to bottom. */
    columns: () => {
      const columns: string[][] = [];
      for (const { kind, props, text, parentNode } of inSheet()) {
        if (props.testID && parentNode!.all().some(({ props }) => String(props.accessibilityLabel).startsWith(t("arrange.tab") + ", "))) continue;
        const [, how, id] = /^(handle|fixed):(.*)$/.exec((props.testID as string | undefined) ?? "") ?? [];
        if (kind === "Text" && props.accessibilityRole === "header" && [t("arrange.mainColumn"), t("arrange.sideColumn")].includes(text)) columns.push([]);
        else if (how && columns.length && !names.has(id!)) columns.at(-1)!.push(id!);
      }
      return columns;
    },
    /** The columns on the item's page behind the sheet, with its headings. */
    behind: () =>
      all().flatMap(({ kind, props }) =>
        kind === "Cell" ? [props.prop.id as string] : kind === "Pressable" && props.accessibilityRole === "header" ? ["# " + props.accessibilityLabel] : [],
      ),
    sent: async () => {
      const [last] = (await commands()).slice(-1);
      if (last?.type !== "presentation.update") throw new Error("No arrangement was queued.");
      return last.payload.document;
    },
    /** The server has something else now. After a refusal the iPad reads the whole again, not only what changed. */
    theirs: async (next: Partial<typeof state>, refresh = true) => {
      state = { ...state, ...next };
      live = state.version ?? 0;
      projection.snapshot(selection.databaseId, whole());
      projection.nextFrames(whole().slice(0, 3));
      if (refresh) await act(async () => expect(await d.model.refresh(selection)).toBe("current"));
    },
    /** The server's answer to what waits. */
    refused: async (outcome: { outcome: "conflicted"; version: number } | { outcome: "refused"; reason: string; message?: string }) => {
      const services = {
        now: () => at,
        randomBytes: (n: number) => new Uint8Array(n).fill(7),
        transport: {} as never,
        digest: async (v: string) => createHash("sha256").update(v).digest(),
      };
      const plan = () =>
        planBatch(
          d.replica,
          { session, generation },
          async () => true,
          new Set(),
          services,
          async () => signed(live),
        );
      const batch = await plan();
      const answer = (id: string, i: number) =>
        i
          ? { id, outcome: "refused", reason: "dependency_failed" }
          : outcome.outcome === "conflicted"
            ? { id, outcome: "conflicted", current: { id: selection.databaseId, revision: revision(outcome.version), fields: signed(outcome.version).fields } }
            : { id, ...outcome };
      await act(async () => {
        await acknowledge(
          d.replica,
          batch,
          { generation, session },
          { incarnation: generation, outcomes: batch.map(({ command }, i) => answer(command.id, i)) } as never,
          new Set(),
          at,
        );
        await plan();
      });
      const held = await d.sync.readNotSent();
      expect(held).toHaveLength(1);
      return held[0]!.command.id;
    },
  };
}

it("makes, changes and removes a section and a condition as the web's editor does, and the page behind follows at once", async () => {
  const f = await mount(null);
  await f.page();
  expect(f.behind()).toEqual(columns.slice(1).map(({ id }) => id));
  await f.open();
  let next = 0;
  let wanted = startDocument(columns, () => "new-" + ++next);
  const [first] = arrangedSections(wanted);
  expect(f.outline()).toEqual(["# " + first!.id, ...columns.slice(1).map(({ id }) => id)]);
  expect(f.bar().canSubmit).toBe(false);

  await f.press(`${t("arrange.addSection")}: ${t("arrange.mainColumn")}`);
  wanted = addSection(wanted, () => "new-" + ++next);
  const added = arrangedSections(wanted)[1]!.id;
  await f.type(t("arrange.sectionName"), "Bug");
  await act(async () => (await f.element("Switch", t("arrange.startsFolded"))).props.onValueChange(true));
  wanted = foldSection(renameSection(wanted, added, "Bug"), added, true);
  await f.press(t("arrange.condition"));
  await f.press("Kind");
  // Choosing the column leads to its values.
  await f.press("BUG");
  wanted = limitSection(wanted, added, on("kind", "bug"));
  await f.back();
  await f.back();
  await f.back();
  await f.act("steps", "to");
  await f.press("Bug");
  wanted = moveProperty(wanted, "steps", added);
  await f.show("steps", "filled");
  wanted = showProperty(wanted, "steps", "filled");
  await f.act("budget", "up");
  wanted = stepProperty(wanted, columns, "budget", -1);
  await f.act("done", "to");
  await f.press(t("arrange.more"));
  wanted = moveProperty(wanted, "done", null);
  expect(ui.said).toHaveBeenLastCalledWith(t("arrange.moved", { name: "Done", section: t("arrange.more"), position: 1, count: 1 }));
  await f.openLine("budget");
  await f.press(t("arrange.condition"));
  await f.press("Done");
  await f.press(t("arrange.checked"));
  wanted = limitProperty(wanted, "budget", on("done", "true"));
  await f.back();
  await f.back();
  await f.back();
  expect(f.has("Pressable", `Budget, ${t("arrange.when", { name: "Done", values: t("arrange.checked") })}`)).toBe(true);

  expect(f.bar()).toMatchObject({ canSubmit: true, primary: t("arrange.apply", { count: 2 }) });
  await f.submit();
  await f.until(() => expect(f.inSheet()).toEqual([]));
  expect(await f.sent()).toEqual(wanted);
  expect(f.send).toHaveBeenCalledTimes(1);
  // No connection, and nothing refreshed: this iPad shows it.
  await f.until(() => expect(f.behind()).toEqual(["# Properties", "kind", "state", "tags", "project", "who", "# Bug", "# More", "done"]));

  // Changed and removed again.
  await f.open();
  expect(f.outline().slice(-4)).toEqual(["budget", "# " + added, "steps", "done"]);
  await f.openLine(added);
  await f.press(t("arrange.condition"));
  await f.press(t("arrange.noCondition"));
  wanted = limitSection(wanted, added, null);
  await f.press(t("arrange.moveUp"));
  wanted = stepped(wanted, columns, { kind: "section", id: added }, -1);
  await f.back();
  await f.openLine("budget");
  await f.press(t("arrange.isAnyOf"));
  await f.press(t("arrange.unchecked"));
  await f.press(t("arrange.checked"));
  wanted = limitProperty(wanted, "budget", on("done", "false"));
  await f.back();
  await f.back();
  await f.submit();
  await f.until(() => expect(f.inSheet()).toEqual([]));
  expect(await f.sent()).toEqual(wanted);
  const [one, two] = await f.commands();
  expect(two).toMatchObject({ dependsOn: [one!.id], base: { presentation: { commandId: one!.id } } });

  await f.open();
  await f.openLine(added);
  await f.press(t("arrange.deleteSection"));
  wanted = deleteSection(wanted, added);
  await f.submit();
  await f.until(() => expect(f.inSheet()).toEqual([]));
  expect(await f.sent()).toEqual(wanted);

  await f.open();
  await f.press(t("arrange.standard"));
  expect(ui.alert.mock.lastCall![1]).toBe(t("arrange.standardHelp"));
  await f.answer(t("arrange.standard"));
  await f.until(() => expect(f.inSheet()).toEqual([]));
  expect(await f.sent()).toBeNull();
  await f.until(() => expect(f.behind()).toEqual(columns.slice(1).map(({ id }) => id)));
});

it.each([
  ["Kind", "kind", "BUG", "bug"],
  ["State", "state", "CLOSED", "closed"],
  ["Tags", "tags", "BLUE", "blue"],
  ["Project", "project", "Web", "web"],
  ["Who", "who", "Ann", "ann"],
  ["Done", "done", "not checked", "false"],
])("makes a condition on %s", async (name, id, label, value) => {
  const f = await mount(plan);
  await f.page();
  await f.open();
  await f.openLine("budget");
  await f.press(t("arrange.condition"));
  await f.press(name);
  expect(f.bar().title).toBe(`${name}: ${t("arrange.isAnyOf")}`);
  await f.press(label);
  await f.back();
  expect((await f.element("Pressable", t("arrange.isAnyOf"))).props.accessibilityValue.text).toBe(label);
  await f.back();
  await f.submit();
  await f.until(() => expect(f.inSheet()).toEqual([]));
  expect(await f.sent()).toEqual(limitProperty(plan, "budget", on(id, value)));
});

it("asks for a value before a condition can be applied, and lets a column that others ask about have none", async () => {
  const f = await mount(plan);
  await f.page();
  await f.open();
  await f.openLine("budget");
  await f.press(t("arrange.condition"));
  await f.press("State");
  await f.back();
  await f.back();
  expect(f.says(t("arrange.chooseValue"))).toBe(true);
  expect(f.bar().canSubmit).toBe(false);
  await f.submit();
  expect(await f.commands()).toEqual([]);
  await f.openLine("kind");
  expect(f.says(t("arrange.controls", { name: "Kind" }))).toBe(true);
  expect(f.has("Pressable", t("arrange.condition"))).toBe(false);
});

it("names a row this person can't see without its id, and keeps it when something else is saved", async () => {
  const before = limitProperty(plan, "budget", on("project", "web", "hidden-row"));
  const f = await mount(before);
  await f.page();
  await f.open();
  const unseen = t("filter.hiddenRow");
  expect(f.has("Pressable", `Budget, ${t("arrange.when", { name: "Project", values: `Web or ${unseen}` })}`)).toBe(true);
  expect(JSON.stringify(f.inSheet().map((element) => element.text))).not.toContain("hidden-row");
  await f.openLine("budget");
  await f.press(t("arrange.isAnyOf"));
  // It isn't lost by somebody who can't read it.
  expect((await f.element("Pressable", unseen)).props).toMatchObject({ disabled: true, accessibilityState: { checked: true } });
  await f.press("Docs");
  await f.press("Web");
  await f.back();
  await f.back();
  await f.act("kind", "down");
  await f.submit();
  await f.until(() => expect(f.inSheet()).toEqual([]));
  expect(await f.sent()).toEqual(stepProperty(limitProperty(plan, "budget", on("project", "hidden-row", "docs")), columns, "kind", 1));
});

it("keeps link columns out of the list and of what is saved, and says where they stand", async () => {
  const before = limitProperty(doc([section("Plan", ["kind", "blocks", "budget"])]), "blocks", on("kind", "bug"));
  const f = await mount(before, { properties: [...columns, link] });
  await f.page();
  await f.open();
  expect(f.outline()).not.toContain("blocks");
  expect(f.says(t("links.arranged", { names: "Blocks" }))).toBe(true);
  expect(f.bar().canSubmit).toBe(false);
  await f.show("budget", "never");
  await f.submit();
  await f.until(() => expect(f.inSheet()).toEqual([]));
  expect(await f.sent()).toEqual(
    showProperty(
      withoutColumns(before, (id) => id === "blocks"),
      "budget",
      "never",
    ),
  );
  // On the page they stand in the section "Links".
  await f.until(() => expect(f.behind()).not.toContain("blocks"));
});

describe("who is offered it", () => {
  const offered = (menu: Element | undefined) => !!menu && (JSON.parse(menu.props.menu as string) as { id: string }[]).some(({ id }) => id === "arrange");
  it.each([
    ["an editor", {}, true],
    ["full access", { role: "full" }, true],
    ["a commenter", { role: "commenter" }, false],
    ["a viewer", { role: "viewer" }, false],
    ["a locked database", { locked: true }, false],
  ] as const)("%s", async (_who, options, wanted) => {
    const f = await mount(plan, options);
    await f.page();
    expect(offered(f.menu())).toBe(wanted);
  });
});

it("asks before it throws changes away", async () => {
  const f = await mount(plan);
  await f.page();
  await f.open();
  await f.back();
  expect(ui.alert).not.toHaveBeenCalled();
  await f.until(() => expect(f.inSheet()).toEqual([]));
  await f.open();
  await f.act("budget", "up");
  expect(f.inSheet().find(({ kind }) => kind === "Sheet")!.props.modalInPresentation).toBe(true);
  await f.back();
  expect(ui.alert.mock.lastCall!.slice(0, 2)).toEqual([t("mobileCapture.discardTitle"), t("mobileArrange.unsaved")]);
  await f.answer(t("common.cancel"));
  expect(f.outline().slice(0, 3)).toEqual(["# Plan", "budget", "kind"]);
  await f.back();
  await f.answer(t("mobileCapture.discard"));
  await f.until(() => expect(f.inSheet()).toEqual([]));
  expect(await f.commands()).toEqual([]);
});

it("takes a newer version while nothing is changed, and lets the person choose once something is", async () => {
  const theirs = renameSection(plan, "Plan", "Theirs");
  for (const keep of [true, false]) {
    const f = await mount(plan);
    await f.page();
    await f.open();
    await f.theirs({ document: theirs, version: 2 });
    await f.until(() => expect(f.has("Pressable", "Section, Theirs")).toBe(true));
    await f.act("budget", "up");
    const mine = stepProperty(theirs, columns, "budget", -1);
    const newest = renameSection(plan, "Plan", "Newest");
    await f.theirs({ document: newest, version: 3 });
    await f.until(() => expect(f.says(t("arrange.changed"))).toBe(true));
    expect([f.bar().canSubmit, f.has("Pressable", "Section, Theirs")]).toEqual([false, true]);
    await f.press(t(keep ? "arrange.keepMine" : "arrange.loadNewer"));
    expect(f.says(t("arrange.changed"))).toBe(false);
    if (!keep) {
      expect([f.bar().canSubmit, f.has("Pressable", "Section, Newest")]).toEqual([false, true]);
      continue;
    }
    await f.submit();
    await f.until(() => expect(f.inSheet()).toEqual([]));
    expect(await f.sent()).toEqual(mine);
  }
});

it("leaves what isn't saved alone while the open database follows what others change", async () => {
  const { interval } = liveTiming;
  liveTiming.interval = 20;
  cleanup.push(async () => (liveTiming.interval = interval));
  const f = await mount(plan);
  await f.page();
  await f.open();
  const stop = f.model.followLive(selection, { allowed: () => true, lost: () => expect.unreachable("the copy was lost") });
  cleanup.push(async () => stop());
  await f.act("budget", "up");
  const mine = f.outline();
  const title = () => f.all().some(({ text }) => text === "Renamed elsewhere");
  f.projection.nextFrames([{ ...row("item", null, {}), row: { ...row("item", null, {}).row, title: "Renamed elsewhere" } }]);
  await f.until(() => expect(title()).toBe(true));
  expect([f.outline(), f.bar().canSubmit, f.says(t("arrange.changed"))]).toEqual([mine, true, false]);
  await f.theirs({ document: renameSection(plan, "Plan", "Theirs"), version: 2 }, false);
  await f.until(() => expect(f.says(t("arrange.changed"))).toBe(true));
  expect([f.outline(), f.has("Pressable", "Section, Theirs")]).toEqual([mine, false]);
});

/** With a header, a side column and the links in it. */
const withColumns = (document: PresentationDocument, pinned = ["budget", "kind"]): PresentationDocument =>
  presentationDocumentSchema.parse({
    ...document,
    layouts: document.layouts.map((layout) => ({
      ...layout,
      header: { icon: "beside", cover: false, pinned },
      tabs: layout.tabs.map((tab) => ({
        ...tab,
        main: tab.main.filter(({ id }) => id !== "links"),
        side: [section("Beside", ["who", "tags"]), { id: "links", kind: "links", title: "", folded: false }],
      })),
    })),
  });

it("keeps the header and what stands in the columns when something else is changed", async () => {
  const start = withColumns(plan);
  const f = await mount(start);
  await f.page();
  // Everything is on the page: what is pinned under the title and where it is listed, the main column, the side one, then the rest.
  expect(f.behind()).toEqual(["budget", "kind", "# Plan", "kind", "budget", "# Bug", "steps", "done", "# Beside", "who", "tags", "# More", "state", "project"]);
  await f.open();
  expect(f.outline()).toEqual(["# Plan", "kind", "budget", "# Bug", "steps", "done", "# Beside", "who", "tags", "state", "project"]);
  expect(f.columns()).toEqual([["Plan", "Bug", "text", "backlinks", "activity"], ["Beside"]]);
  await f.act("budget", "down");
  await f.act("Bug", "up");
  await f.openLine("Beside");
  await f.type(t("arrange.sectionName"), "At the side");
  await f.back();
  await f.submit();
  await f.until(async () => expect(await f.commands()).toHaveLength(1));
  const sent = await f.sent();
  let wanted = stepProperty(start, columns, "budget", 1);
  wanted = renameSection(stepped(wanted, columns, { kind: "section", id: "Bug" }, -1), "Beside", "At the side");
  expect(sent).toEqual(wanted);
  expect(sent!.layouts[0]!.header).toEqual(start.layouts[0]!.header);
  const [tab] = sent!.layouts[0]!.tabs;
  expect([tab!.main, tab!.side].map((sections) => sections.map(({ id }) => id))).toEqual([
    ["Bug", "Plan", "text", "backlinks", "activity"],
    ["Beside", "links"],
  ]);
  // Up from the first of the side column: the last of the main one.
  await f.open();
  await f.act("Beside", "up");
  expect(f.columns()).toEqual([["Bug", "Plan", "text", "backlinks", "activity", "Beside"], []]);
  expect(ui.said).toHaveBeenLastCalledWith(t("arrange.moved", { name: "At the side", section: t("arrange.mainColumn"), position: 6, count: 6 }));
});

/** Runs what the shared steps make of a document beside what the sheet does. */
const saved = async (f: Awaited<ReturnType<typeof mount>>) => {
  const before = (await f.commands()).length;
  await f.submit();
  await f.until(async () => expect(await f.commands()).toHaveLength(before + 1));
  await f.until(() => expect(f.inSheet()).toEqual([]));
  return f.sent();
};

it("adds, names, orders and removes tabs, and moves sections and the text between them", async () => {
  const f = await mount(plan);
  await f.page();
  await f.open();
  expect(f.outline().filter((line) => line.startsWith("##"))).toEqual([]);
  const main = (tab: string): PagePlace => ({ tab, column: "main" });
  await f.press(t("arrange.addTab"));
  let wanted = addTab(plan, () => "new-1");
  expect(f.bar().title).toBe("Tab 2");
  await f.type(t("arrange.tabName"), "Discussion");
  wanted = renameTab(wanted, "new-1", "Discussion");
  await f.back();
  expect(f.outline().filter((line) => line.startsWith("##"))).toEqual(["## t", "## new-1"]);

  // The first one has no name: it is called by its place.
  await f.act("text", "to");
  expect(f.has("Pressable", `Discussion · ${t("arrange.sideColumn")}`)).toBe(false);
  await f.press(`Discussion · ${t("arrange.mainColumn")}`);
  wanted = placeSection(wanted, "text", main("new-1"));
  expect(ui.said).toHaveBeenLastCalledWith(
    t("arrange.moved", { name: t("arrange.text"), section: `Discussion · ${t("arrange.mainColumn")}`, position: 1, count: 1 }),
  );
  await f.act("Bug", "to");
  await f.press(`Discussion · ${t("arrange.sideColumn")}`);
  wanted = placeSection(wanted, "Bug", { tab: "new-1", column: "side" });
  await f.openLine("backlinks");
  await f.press(t("mobileArrange.place"));
  await f.press(`Discussion · ${t("arrange.mainColumn")}`);
  wanted = placeSection(wanted, "backlinks", main("new-1"));
  await f.back();
  expect(f.columns()).toEqual([["Plan", "activity"], [], ["text", "backlinks"], ["Bug"]]);
  // Where "More" stands is said.
  expect(f.says(`${t("arrange.moreHelp")} ${t("arrange.moreOnTab", { more: t("arrange.more"), tab: "Discussion" })}`)).toBe(true);

  await f.act("new-1", "up");
  wanted = stepTab(wanted, "new-1", -1);
  expect(await saved(f)).toEqual(wanted);
  const tabs = () => f.all().filter(({ props }) => props.accessibilityRole === "tab");
  await f.until(() => expect(tabs().map(({ text }) => text)).toEqual(["Discussion", "Tab 2"]));

  // Nothing leaves the page with a tab.
  await f.open();
  await f.openLine("t");
  expect(f.says(t("arrange.deleteTabHelp", { tab: "Discussion" }))).toBe(true);
  await f.press(t("arrange.deleteTab", { name: "Tab 2" }));
  wanted = deleteTab(wanted, "t");
  expect(f.columns()).toEqual([["text", "backlinks", "Plan", "activity"], ["Bug"]]);
  expect(await saved(f)).toEqual(wanted);
});

it("puts a kind of section on the page and takes it off, except the text and the last one with properties", async () => {
  const f = await mount(doc([section("Plan", ["kind"])]));
  await f.page();
  await f.open();
  const add = (label: string, column: "arrange.mainColumn" | "arrange.sideColumn") => f.press(`${label}: ${t(column)}`);
  await add(t("arrange.addKind"), "arrange.sideColumn");
  expect(f.has("Pressable", t("pageFiles.title"))).toBe(true);
  await f.press(t("comments.title"));
  let wanted = addSingle(doc([section("Plan", ["kind"])]), () => "new-1", "comments", { tab: "t", column: "side" });
  await f.openLine("backlinks");
  expect(f.says(t("arrange.backlinksHelp"))).toBe(true);
  await f.press(t("arrange.removeSection", { name: t("arrange.backlinks") }));
  wanted = deleteSection(wanted, "backlinks");
  expect(f.columns()).toEqual([["Plan", "text", "activity"], ["new-1"]]);
  await f.openLine("text");
  expect(f.has("Pressable", t("arrange.removeSection", { name: t("arrange.text") }))).toBe(false);
  await f.back();
  await f.openLine("Plan");
  expect([f.has("Pressable", t("arrange.deleteSection")), f.says(t("arrange.lastSection", { more: t("arrange.more") }))]).toEqual([false, true]);
  await f.back();
  await add(t("arrange.addSection"), "arrange.sideColumn");
  await f.type(t("arrange.sectionName"), "Beside");
  wanted = renameSection(
    addSection(wanted, () => "new-2", "", { tab: "t", column: "side" }),
    "new-2",
    "Beside",
  );
  await f.back();
  expect(await saved(f)).toEqual(wanted);
});

describe("a view of a database", () => {
  const parent = property("parent", "relation", "Parent", { databaseId: selection.databaseId });
  const spare = property("spare", "relation", "Spare", { databaseId: selection.databaseId });
  const view = (id: string, name: string, position: number): MobileDatabaseFrame => ({ type: "view", view: { id, name, type: "table", config: {}, position } });
  const given = {
    properties: [...columns, parent, spare],
    frames: [view("all", "Everything", 0), view("open", "Still open", 1)],
    others: { [target.databaseId]: "Projects", notes: "Notes" },
  };
  const start = doc([section("Plan", ["kind"])]);
  const addKind = `${t("arrange.addKind")}: ${t("arrange.sideColumn")}`;
  const rowsOf = (f: Awaited<ReturnType<typeof mount>>) =>
    f.inSheet().find(({ props }) => props.accessibilityLabel === t("arrange.viewItems"))?.props.accessibilityValue?.text;

  it("is put on the page with the rows that name it, which can be others, and taken off", async () => {
    const f = await mount(start, given);
    await f.page();
    await f.open();
    await f.press(addKind);
    await f.press(t("arrange.addView"));
    // Those linked with this one first.
    const names = ["Items", "Projects", "Notes"];
    expect(f.inSheet().flatMap(({ kind, text }) => (kind === "Text" && names.includes(text) ? [text] : []))).toEqual(names);
    await f.press("Items");
    await f.press("Still open");
    const place = { tab: "t", column: "side" } as const;
    const shows = (within?: string) => addView(start, place, { id: "new-1", databaseId: selection.databaseId, viewId: "open", ...(within && { within }) });
    await f.until(() => expect(f.says(t("arrange.sharedViewOf", { name: "Still open", database: "Items" }))).toBe(true));
    expect(rowsOf(f)).toBe(t("arrange.viewWithin", { name: "Parent" }));
    await f.press(t("arrange.viewItems"));
    await f.press(t("arrange.viewWithin", { name: "Spare" }));
    expect(rowsOf(f)).toBe(t("arrange.viewWithin", { name: "Spare" }));
    await f.press(t("arrange.viewItems"));
    await f.press(t("arrange.viewAll"));
    expect(rowsOf(f)).toBe(t("arrange.viewAll"));
    await f.press(t("arrange.viewItems"));
    await f.press(t("arrange.viewWithin", { name: "Spare" }));
    await f.back();
    // The list says which view and which rows.
    expect(f.columns()[1]).toEqual(["new-1"]);
    expect(f.line("new-1").main.props.accessibilityLabel).toBe(`${t("arrange.section")}, Items, Still open · ${t("arrange.viewWithin", { name: "Spare" })}`);
    expect(await saved(f)).toEqual(shows("spare"));

    await f.open();
    await f.openLine("new-1");
    await f.press(t("arrange.removeSection", { name: "Items" }));
    expect(await saved(f)).toEqual(start);
  });

  it("waits for a connection where this iPad has no copy of the database, and says so", async () => {
    const f = await mount(start, given);
    await f.page();
    await f.open();
    await f.press(addKind);
    await f.press(t("arrange.addView"));
    await f.press("Notes");
    await f.until(() => expect(f.says(t("mobileView.sectionNeedsConnection"))).toBe(true));
    await f.back();
    await f.back();
    expect(f.has("Pressable", t("arrange.addView"))).toBe(true);
  });

  it("of its own is said to be one, and a column that is gone too", async () => {
    const own = { ...plain("view", "own"), databaseId: selection.databaseId, viewId: "made", within: "former" };
    const f = await mount(doc([section("Plan", ["kind"]), own]), given);
    await f.page();
    await f.open();
    await f.openLine("own");
    await f.until(() => expect(f.says(t("arrange.ownViewOf", { database: "Items" }))).toBe(true));
    expect(rowsOf(f)).toBe(t("arrange.goneColumn"));
  });
});

it("changes the header: the icon, the cover and what stands under the title", async () => {
  const f = await mount(plan);
  await f.page();
  await f.open();
  await f.press(t("arrange.header"));
  let wanted = plan;
  const none = () => expect.unreachable("no id was needed");
  await act(async () => (await f.element("Segments", t("arrange.icon"))).props.onChange("beside"));
  await act(async () => (await f.element("Switch", t("arrange.cover"))).props.onValueChange(false));
  wanted = setHeader(wanted, { icon: "beside", cover: false }, none);
  for (const [id, name] of [
    ["budget", "Budget"],
    ["kind", "Kind"],
    ["who", "Who"],
  ] as const) {
    await f.press(t("arrange.pin"));
    expect(f.has("Pressable", "Name")).toBe(false);
    await f.press(name);
    wanted = pinProperty(wanted, columns, id, null, { max: 15, newId: none });
  }
  expect(ui.said).toHaveBeenLastCalledWith(t("arrange.moved", { name: "Who", section: t("arrange.pinned"), position: 3, count: 3 }));
  await f.press(`${t("arrange.moveUp")}: Who`);
  wanted = stepPinned(wanted, columns, "who", -1);
  await f.press(t("arrange.unpin", { name: "Budget" }));
  wanted = unpinProperty(wanted, columns, "budget");
  expect((await f.element("Pressable", `${t("arrange.moveUp")}: Who`)).props.disabled).toBe(true);
  await f.back();
  const sent = await saved(f);
  expect(sent).toEqual(wanted);
  expect(sent!.layouts[0]!.header).toEqual({ icon: "beside", cover: false, pinned: ["who", "kind"] });

  // Fifteen at most.
  const many = Array.from({ length: 16 }, (_, i) => property("p" + i, "text", "Property " + i));
  const full = setHeader(doc([section("Plan", [])]), { pinned: many.slice(0, 14).map(({ id }) => id) }, none);
  const g = await mount(full, { properties: [columns[0]!, ...many] });
  await g.page();
  await g.open();
  await g.press(t("arrange.header"));
  await g.press(t("arrange.pin"));
  await g.press("Property 14");
  expect((await g.element("Pressable", t("arrange.pin"))).props.disabled).toBe(true);
});

it("makes a layout for a type with its own page, orders them, and deletes one", async () => {
  const f = await mount(plan);
  await f.page();
  await f.open();
  const [row, name] = [t("arrange.layouts"), t("arrange.layoutName")];
  await f.press(`${row}, ${t("arrange.allItems")}`);
  expect(f.says(t("arrange.layoutsIntro"))).toBe(true);
  await f.press(t("arrange.newLayout"));
  // The same columns as for any condition.
  for (const [label, offered] of Object.entries({ Kind: true, Project: true, Budget: false }))
    expect([label, f.has("Pressable", label)]).toEqual([label, offered]);
  await f.press("Kind");
  // Its id, then those of its tab and sections.
  let ids = 0;
  let wanted = addLayout(plan, "l", on("kind"), "", () => "new-" + ++ids);
  expect(f.bar().title).toBe(`Kind: ${t("arrange.isAnyOf")}`);
  await f.back();
  await f.press(t("mobileArrange.arrangeLayout"));
  expect([f.bar().canSubmit, f.says(t("arrange.chooseValue"))]).toEqual([false, true]);
  // Said also while another layout is arranged, where it can't be seen.
  await f.press(`${row}, Kind`);
  await f.press(`${t("arrange.otherItems")}, ${t("arrange.otherItemsHelp")}`);
  await f.press(t("mobileArrange.arrangeLayout"));
  expect(f.says(t("arrange.chooseValueIn", { name: "Kind" }))).toBe(true);
  await f.press(`${row}, ${t("arrange.otherItems")}`);
  await f.press("Kind");
  expect(f.has("Pressable", t("arrange.condition"))).toBe(false);
  await f.press(t("arrange.isAnyOf"));
  await f.press("BUG");
  await f.back();
  wanted = limitLayout(wanted, "new-1", on("kind", "bug"));
  expect(f.bar().title).toBe("BUG");
  await f.type(name, "Bugs");
  wanted = renameLayout(wanted, "new-1", "Bugs");

  // What follows is about this layout alone.
  await f.press(t("mobileArrange.arrangeLayout"));
  expect(f.says(t("arrange.pageOf", { name: "Bugs" }))).toBe(true);
  const [plans] = arrangedSections({ ...wanted, layouts: wanted.layouts.slice(0, 1).map(({ when: _when, ...layout }) => layout) });
  await f.openLine(plans!.id);
  await f.type(t("arrange.sectionName"), "Report");
  await f.back();
  await f.act("budget", "to");
  await f.press(t("arrange.more"));
  wanted = inLayout(wanted, "new-1", (alone) => moveProperty(renameSection(alone, plans!.id, "Report"), "budget", null));

  // A copy with the same rule is never used, and says so. It goes first, then away.
  await f.press(`${row}, Bugs`);
  const rule = (value: string) => t("arrange.when", { name: "Kind", values: value });
  await f.press(`Bugs, ${rule("BUG")}`);
  const before = ids;
  expect(ui.ids).toBe(before);
  await f.press(t("arrange.duplicateLayout"));
  wanted = addLayout(wanted, "new-1", on("kind"), "", () => "new-" + ++ids);
  const copy = `new-${before + 1}`;
  await f.press("BUG");
  await f.back();
  wanted = limitLayout(wanted, copy, on("kind", "bug"));
  expect(f.says(t("arrange.ruleTaken"))).toBe(true);
  await f.back();
  await f.press(`${t("arrange.moveUp")}: BUG`);
  wanted = stepLayout(wanted, copy, -1);
  expect(ui.said).toHaveBeenLastCalledWith(t("arrange.moved", { name: "BUG", section: t("arrange.layouts"), position: 1, count: 2 }));
  expect(f.has("Pressable", `Bugs, ${t("arrange.ruleTaken")}`)).toBe(true);
  await f.back();
  expect(await saved(f)).toEqual(wanted);
  expect(wanted.layouts.map(({ id }) => id)).toEqual([copy, "new-1", "l"]);

  // The item is a bug: its layout is open.
  await f.open();
  expect(f.says(t("arrange.pageOf", { name: "BUG" }))).toBe(true);
  await f.press(`${row}, BUG`);
  await f.press(`BUG, ${rule("BUG")}`);
  await f.press(t("arrange.deleteLayout"));
  wanted = deleteLayout(wanted, copy);
  // The one for all other items stays.
  await f.press(`${t("arrange.otherItems")}, ${t("arrange.otherItemsHelp")}`);
  expect(f.has("Pressable", t("arrange.deleteLayout"))).toBe(false);
  await f.back();
  await f.back();
  expect(await saved(f)).toEqual(wanted);
  // On the page: the budget stands under "More" for a bug.
  await f.until(() => expect(f.behind()).toEqual(["# Report", "kind", "# Bug", "steps", "done", "# More", "state", "tags", "project", "who", "budget"]));
});

it("completes a layout that was saved for the properties alone, as the web's editor does", async () => {
  const bare = presentationDocumentSchema.parse({
    ...plan,
    layouts: [{ id: "bugs", name: "", when: on("kind", "bug"), tabs: [{ id: "b", name: "", main: [section("Report", ["steps"])], side: [] }] }],
  });
  const f = await mount(bare);
  await f.page();
  await f.open();
  expect(f.columns()).toEqual([["Report", "text", "backlinks", "activity"], []]);
  expect(f.bar().canSubmit).toBe(false);
  await f.openLine("Report");
  await f.type(t("arrange.sectionName"), "Bug report");
  await f.back();
  const sent = await saved(f);
  const [bugs, others] = sent!.layouts;
  expect(bugs!.tabs[0]!.main).toEqual([{ ...section("Report", ["steps"]), title: "Bug report" }, ...standard]);
  expect(others!.when).toBeUndefined();
  expect(others!.tabs[0]!.main.map(({ kind }) => kind)).toEqual(["properties", "links", "text", "backlinks", "activity"]);
});

it("keeps what it doesn't know as it is, and all other layouts, and lists what a feature or a plugin draws", async () => {
  const later = [
    { id: "items", kind: "view", title: "Items", folded: false, databaseId: "elsewhere", viewId: "view", within: "relation" },
    { id: "progress", kind: "plugin", title: "", folded: false, pluginId: "product_management", name: "progress", fallback: "" },
    { id: "calls", kind: "plugin", title: "", folded: false, pluginId: "calls", name: "calls", fallback: "Calls" },
    { id: "someday", kind: "of-a-later-version", title: "", folded: false, anything: 1 },
  ];
  const layout = (id: string, when: object | undefined, main: object[], name = id) => ({
    id,
    name,
    ...(when && { when }),
    tabs: [{ id: `${id}-tab`, name: "", main: [...main, ...standard], side: later }],
  });
  const start = presentationDocumentSchema.parse({
    ...plan,
    layouts: [
      layout("ideas", on("kind", "idea"), [section("Idea", ["budget"])]),
      { ...plan.layouts[0]!, tabs: [{ ...plan.layouts[0]!.tabs[0]!, side: later }] },
      layout("bugs", on("kind", "bug"), [section("Report", ["steps", "kind"])]),
      layout("old", on("deleted", "x"), [section("Former", ["done"])]),
    ],
  });
  const f = await mount(start);
  await f.page();
  // The item is a bug, and so is what is arranged first.
  expect(f.behind().slice(0, 3)).toEqual(["# Report", "steps", "kind"]);
  await f.open();
  expect(f.outline().filter((line) => line.startsWith("#"))).toEqual(["# Report", "# items", "# progress", "# calls"]);
  expect(f.columns()).toEqual([
    ["Report", "text", "backlinks", "activity"],
    ["items", "progress", "calls"],
  ]);
  for (const name of [t("trackerSetup.progress"), "calls"])
    expect(f.inSheet().some(({ props }) => props.accessibilityLabel === `${t("arrange.section")}, ${name}`), name).toBe(true);
  await f.act("steps", "down");
  await f.press(`${t("arrange.layouts")}, bugs`);
  // One whose column is gone stays, and is said to be never used.
  expect(f.has("Pressable", `old, ${t("arrange.ruleGone")}`)).toBe(true);
  await f.press(`${t("arrange.otherItems")}, ${t("arrange.otherItemsHelp")}`);
  await f.press(t("mobileArrange.arrangeLayout"));
  await f.openLine("Plan");
  await f.type(t("arrange.sectionName"), "Planning");
  await f.back();
  const sent = await saved(f);
  expect(sent).toEqual(
    inLayout(
      inLayout(start, "bugs", (alone) => stepProperty(alone, columns, "steps", 1)),
      "l",
      (alone) => renameSection(alone, "Plan", "Planning"),
    ),
  );
  for (const at of [0, 3]) expect(sent!.layouts[at]).toEqual(start.layouts[at]);
  for (const { tabs } of sent!.layouts) expect(tabs[0]!.side).toEqual(later);
});

describe("a change that wasn't sent", () => {
  const mine = renameSection(plan, "Plan", "Mine");
  const theirs = renameSection(plan, "Plan", "Theirs");

  it("shows both versions, and puts mine in place of theirs when that is chosen", async () => {
    const f = await mount(plan);
    await f.model.changePresentation(selection.databaseId, plan, mine);
    const id = await f.refused({ outcome: "conflicted", version: 2 });
    await f.theirs({ document: theirs, version: 2 });
    const close = await f.review(id);
    expect(f.says(t("mobileArrange.conflict"))).toBe(true);
    expect(
      f
        .inSheet()
        .filter(({ kind, props }) => kind === "Text" && props.accessibilityRole === "header")
        .map(({ text }) => text),
    ).toEqual(
      [t("mobileArrange.mine"), "Mine", t("mobileArrange.present"), "Theirs"].flatMap((text, i) =>
        i % 2 ? [text, "Bug", t("arrange.text"), t("arrange.backlinks"), t("arrange.activity"), t("arrange.more")] : [text],
      ),
    );
    await f.press(t("mobileArrange.useMine"));
    await f.until(() => expect(close).toHaveBeenCalled());
    expect(await f.sync.readNotSent()).toEqual([]);
    expect(await f.commands()).toMatchObject([{ payload: { document: mine }, base: { presentation: revision(2) }, dependsOn: [] }]);
  });

  it("keeps theirs, with all changes made here on top of each other, when that is chosen", async () => {
    const f = await mount(plan);
    await f.model.changePresentation(selection.databaseId, plan, mine);
    await f.model.changePresentation(selection.databaseId, mine, renameSection(mine, "Bug", "Mine too"));
    const id = await f.refused({ outcome: "conflicted", version: 2 });
    await f.theirs({ document: theirs, version: 2 });
    const close = await f.review(id);
    // The last one has both, and the reason is that of the first.
    expect([f.says("Mine"), f.says("Mine too"), f.says(t("mobileArrange.conflict"))]).toEqual([true, true, true]);
    await f.press(t("mobileArrange.keepTheirs"));
    await f.until(() => expect(close).toHaveBeenCalled());
    expect(await f.commands()).toEqual([]);
    expect(await f.model.readPresentation(selection)).toMatchObject({ document: theirs, pending: false });
  });

  it("can be changed and applied again after a column and an option it names were deleted", async () => {
    const own = limitProperty(limitSection(moveProperty(mine, "tags", "Plan"), "Bug", on("kind", "idea")), "budget", on("state", "closed"));
    const f = await mount(plan);
    await f.model.changePresentation(selection.databaseId, plan, own);
    const id = await f.refused({ outcome: "refused", reason: "validation", message: "It names something that is gone." });
    const left = columns
      .filter(({ id }) => id !== "tags" && id !== "state")
      .map((entry) => (entry.id === "kind" ? { ...entry, config: { options: [option("bug")] } } : entry));
    await f.theirs({ document: plan, version: 1, properties: left });
    await f.review(id);
    expect([f.says("It names something that is gone."), f.says(t("mobileArrange.repair"))]).toEqual([true, true]);
    expect(f.has("Pressable", t("mobileArrange.useMine"))).toBe(false);
    await f.press(t("mobileArrange.changeMine"));
    expect(f.bar().canSubmit).toBe(false);
    expect(f.has("Pressable", `Budget, ${t("arrange.whenGone")}`)).toBe(true);
    await f.openLine("budget");
    await f.press(t("arrange.condition"));
    await f.press(t("arrange.noCondition"));
    await f.back();
    await f.openLine("Bug");
    await f.press(t("arrange.isAnyOf"));
    await f.press(t("arrange.goneValue"));
    await f.press("BUG");
    await f.back();
    await f.back();
    await f.submit();
    await f.until(async () => expect(await f.sync.readNotSent()).toEqual([]));
    // The place of the deleted column goes too: the server would refuse the whole for it.
    expect(await f.sent()).toEqual(mine);
  });

  it("tells apart two that differ only in the header and the side column, and leaves out what was deleted under the title", async () => {
    const own = withColumns(mine);
    const f = await mount(withColumns(plan));
    await f.model.changePresentation(selection.databaseId, withColumns(plan), own);
    const id = await f.refused({ outcome: "conflicted", version: 2 });
    await f.theirs({ document: plan, version: 2, properties: columns.filter(({ id }) => id !== "budget") });
    await f.review(id);
    for (const line of ["Icon: Beside the title", "Show the cover: Never", "Under the title: Kind", t("arrange.sideColumn")])
      expect([line, f.says(line)]).toEqual([line, true]);
    // Of the standard header nothing is said.
    expect(f.inSheet().filter(({ kind, text }) => kind === "Text" && text === t("arrange.header"))).toHaveLength(1);
    await f.press(t("mobileArrange.useMine"));
    await f.until(async () => expect(await f.sync.readNotSent()).toEqual([]));
    const [layout] = (await f.sent())!.layouts;
    // A deleted column that the present arrangement names too is no reason to refuse it.
    expect(layout!.header).toEqual({ icon: "beside", cover: false, pinned: ["budget", "kind"] });
  });

  it("shows every layout with its rule, its tabs and what stands where, and takes out of each what was deleted since", async () => {
    const typed = (document: PresentationDocument) => {
      let next = limitLayout(addLayout(document, "l", on("kind", "bug"), "Bugs", ids("bugs")), "bugs-1", on("kind", "bug"));
      next = inLayout(next, "bugs-1", (alone) => {
        const tabbed = renameTab(addTab(alone, ids("tab")), "tab-1", "Talk");
        const text = listedAt(tabbed, { tab: arrangedTabs(tabbed)[0]!.id, column: "main" }).find(({ kind }) => kind === "text")!;
        return placeSection(tabbed, text.id, { tab: "tab-1", column: "main" });
      });
      return next;
    };
    const ids =
      (name: string, count = 0) =>
      () =>
        `${name}-${++count}`;
    const own = typed(plan);
    const f = await mount(plan);
    await f.model.changePresentation(selection.databaseId, plan, own);
    const id = await f.refused({ outcome: "conflicted", version: 2 });
    const other = doc([section("Plan", ["kind"])]);
    await f.theirs({ document: other, version: 2, properties: columns.filter(({ id }) => id !== "budget") });
    await f.review(id);
    for (const line of ["Bugs", t("arrange.when", { name: "Kind", values: "BUG" }), "Tab: Tab 1", "Tab: Talk", t("arrange.otherItems")])
      expect([line, f.says(line)]).toEqual([line, true]);
    await f.press(t("mobileArrange.useMine"));
    await f.until(async () => expect(await f.sync.readNotSent()).toEqual([]));
    const sent = await f.sent();
    expect(JSON.stringify(sent)).not.toContain("budget");
    const without = (alone: PresentationDocument) => withoutColumns(alone, (id) => id === "budget");
    expect(sent).toEqual(inLayout(without(own), "bugs-1", without));
  });

  it("names the layout whose rule has to be changed, when another one is open", async () => {
    const own = addLayout(plan, "l", on("state", "closed"), "Closed ones", () => "made-" + ++ui.ids);
    const f = await mount(plan);
    await f.model.changePresentation(selection.databaseId, plan, own);
    const id = await f.refused({ outcome: "refused", reason: "validation", message: "It names something that is gone." });
    await f.theirs({ properties: columns.filter(({ id }) => id !== "state") });
    await f.review(id);
    await f.press(t("mobileArrange.changeMine"));
    expect([f.bar().canSubmit, f.says(t("mobileArrange.repairIn", { name: "Closed ones" }))]).toEqual([false, true]);
    await f.press(`${t("arrange.layouts")}, ${t("arrange.otherItems")}`);
    await f.press(`Closed ones, ${t("arrange.ruleGone")}`);
    await f.press(t("arrange.deleteLayout"));
    await f.back();
    await f.submit();
    await f.until(async () => expect(await f.sync.readNotSent()).toEqual([]));
    // Without that layout it is what is there: nothing is left to send.
    expect(await f.commands()).toEqual([]);
    expect(await f.model.readPresentation(selection)).toMatchObject({ document: plan, pending: false });
  });

  it("lets a view be taken off that the present arrangement no longer has, which the server may refuse for good", async () => {
    const view = { id: "items", kind: "view", title: "Items", folded: false, databaseId: "elsewhere", viewId: "view" };
    const start = doc([section("Plan", ["kind"]), view]);
    const f = await mount(start);
    await f.model.changePresentation(selection.databaseId, start, renameSection(start, "Plan", "Mine"));
    const id = await f.refused({ outcome: "refused", reason: "validation", message: "It names something that is gone." });
    const told = doc([section("Plan", ["kind"])]);
    await f.theirs({ document: told });
    await f.review(id);
    await f.press(t("mobileArrange.changeMine"));
    await f.openLine("items");
    await f.press(t("arrange.removeSection", { name: "Items" }));
    await f.submit();
    await f.until(async () => expect(await f.sync.readNotSent()).toEqual([]));
    expect(await f.sent()).toEqual(renameSection(told, "Plan", "Mine"));
  });

  it("takes a column out from under the title that was deleted since and that the present arrangement doesn't name", async () => {
    const other = doc([section("Plan", ["kind"])]);
    const f = await mount(other);
    await f.model.changePresentation(selection.databaseId, other, withColumns(other));
    const id = await f.refused({ outcome: "conflicted", version: 2 });
    await f.theirs({ document: other, version: 2, properties: columns.filter(({ id }) => id !== "budget") });
    await f.review(id);
    await f.press(t("mobileArrange.useMine"));
    await f.until(async () => expect(await f.sync.readNotSent()).toEqual([]));
    expect(await f.sent()).toEqual(withColumns(other, ["kind"]));
  });

  it("stays to be looked at when the person may no longer change it", async () => {
    const f = await mount(plan);
    await f.model.changePresentation(selection.databaseId, plan, mine);
    const id = await f.refused({ outcome: "refused", reason: "access_changed" });
    await f.theirs({ role: "viewer" });
    await f.review(id);
    expect(f.says(t("mobileArrange.noAccess"))).toBe(true);
    expect([f.says("Mine"), f.says(t("mobileArrange.unavailable")), f.has("Pressable", t("mobileArrange.useMine"))]).toEqual([true, true, false]);
    await f.back();
    expect(await f.sync.readNotSent()).toHaveLength(1);
  });
});

it("says in how many views a column goes away, and without a connection that the tables follow", async () => {
  const asked = vi.fn<NonNullable<DatabaseTransport["presentationPreview"]>>(async () => ({ columns: [{ propertyId: "budget", hidden: 3, kept: 1 }] }));
  const limit = async (f: Awaited<ReturnType<typeof mount>>) => {
    await f.page();
    await f.open();
    await f.openLine("budget");
    await f.press(t("arrange.condition"));
    await f.press("Kind");
    await f.press("BUG");
    for (let i = 0; i < 3; i++) await f.back();
  };
  const f = await mount(plan, { online: true, server: { presentationPreview: asked } });
  await limit(f);
  const effect = [t("arrange.hiddenInViews", { count: 3 }), t("arrange.keptInViews", { count: 1, values: "BUG" })].join(" · ");
  await f.until(() => expect(f.says(t("arrange.inViews", { name: "Budget", effect }))).toBe(true));
  expect(asked.mock.calls.map(([, document]) => document)).toEqual([{ ...limitProperty(plan, "budget", on("kind", "bug")), layouts: [] }]);
  await f.tree.unmount();

  const later = await mount(plan);
  await limit(later);
  expect(later.says(t("mobileArrange.viewsFollow"))).toBe(true);
  await later.tree.unmount();
  const refused = await mount(plan, {
    online: true,
    server: {
      presentationPreview: async () => {
        throw new ConnectionError("offline");
      },
    },
  });
  await limit(refused);
  await refused.until(() => expect(refused.says(t("mobileArrange.viewsFollow"))).toBe(true));
});

describe("dragging", () => {
  const document = doc([section("A", ["kind", "gone", "state"]), section("B", []), section("C", ["budget"])]);
  const lines = editorLines(document, columns);
  const extents = (lines: readonly Line[]) => new Map(lines.map(({ key }, i) => [key, { y: 100 + i * 50, height: 50 }]));
  const places = extents(lines);
  const at = (line: Line, below: boolean) => places.get(line.key)!.y + (below ? 40 : 10);

  it("lands everywhere where the web's would", () => {
    const lists = editorLists(document, columns);
    for (const { ids } of lists)
      for (const id of ids)
        for (const line of lines)
          for (const after of [false, true]) {
            const spot = spotAt(lines, places, { kind: "property", id }, at(line, after))!;
            const moved = dropped(document, { kind: "property", id }, spot);
            const firstOf = (id: string) => lists.find(({ section }) => section?.id === id)!.ids[0] ?? null;
            let wanted: PresentationDocument;
            // The web's `drop` in ArrangePage.tsx: beside a property, or at the end of a section.
            if (line.kind === "property") {
              const list = lists.find(({ ids }) => ids.includes(line.id))!;
              wanted = moveProperty(document, id, list.section?.id ?? null, after ? (list.ids[list.ids.indexOf(line.id) + 1] ?? null) : line.id);
            } else if (line.kind === "empty") wanted = moveProperty(document, id, line.section?.id ?? null);
            // On a heading, which the web's page has as a gap: the first of the section.
            else if (line.kind === "section" && line.section.kind === "properties")
              wanted = moveProperty(document, id, line.section.id, firstOf(line.section.id));
            else if (line.kind === "more") wanted = moveProperty(document, id, null);
            // On anything else, in the section above it. Above the first one: at its start.
            else wanted = line === lines[0] ? moveProperty(document, id, "A", firstOf("A")) : moveProperty(document, id, "C");
            const ids = (document: PresentationDocument) => editorLists(document, columns).map(({ section, ids }) => [section?.id, ids]);
            // Let go where it was: before itself.
            if (spot.before === id) expect(moved).toBe(document);
            else expect(ids(moved), `${id} at ${line.key}, ${after}`).toEqual(ids(wanted));
          }
  });

  it("puts a section before the one whose upper half is under the finger", () => {
    const drop = (id: string, y: number) =>
      arrangedSections(dropped(document, { kind: "section", id }, spotAt(lines, places, { kind: "section", id }, y)!)).map(({ id }) => id);
    expect(drop("C", 0)).toEqual(["C", "A", "B"]);
    // Under the column's name, A stands from 150 to 300, B to 400, C to 500.
    expect(drop("C", 230)).toEqual(["A", "C", "B"]);
    expect(drop("A", 360)).toEqual(["B", "A", "C"]);
    expect(drop("A", 470)).toEqual(["B", "C", "A"]);
  });

  it("puts a section into the column and tab under the finger, the text into no side column, and a tab among the tabs", () => {
    const second: PagePlace = { tab: "two", column: "main" };
    const tabbed = placeSection(
      addTab(document, () => "two"),
      "C",
      second,
    );
    const lines = editorLines(tabbed, columns);
    const places = extents(lines);
    const over = (moved: Moved, key: string, below = false) => {
      const spot = spotAt(lines, places, moved, places.get(key)!.y + (below ? 40 : 10));
      return spot && dropped(tabbed, moved, spot);
    };
    const text: Moved = { kind: "section", id: "text" };
    expect(over({ kind: "section", id: "A" }, "column:side t")).toEqual(placeSection(tabbed, "A", { tab: "t", column: "side" }));
    expect(over({ kind: "section", id: "A" }, "column:main two")).toEqual(placeSection(tabbed, "A", second, "C"));
    expect(over({ kind: "section", id: "A" }, "add:main two")).toEqual(placeSection(tabbed, "A", second));
    expect(over(text, "add:main two")).toEqual(placeSection(tabbed, "text", second));
    expect(over(text, "column:side t")).toBeUndefined();
    expect(over({ kind: "tab", id: "two" }, "tab:t")).toEqual(stepTab(tabbed, "two", -1));
    expect(over({ kind: "tab", id: "t" }, "add:side two", true)).toEqual(stepTab(tabbed, "t", 1));
  });

  it("moves what is held to where it is let go", async () => {
    const f = await mount(document);
    await f.page();
    await f.open();
    const frames: ((time: number) => void)[] = [];
    vi.stubGlobal("requestAnimationFrame", (run: (time: number) => void) => frames.push(run));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const list = f.inSheet().find(({ props }) => props.onResponderMove)!;
    const rows = f.inSheet().filter(({ kind, props }) => kind === "View" && props.onLayout && !props.onResponderMove);
    await act(async () => {
      list.props.onLayout({ nativeEvent: { layout: { width: 600, height: 700 } } });
      rows.forEach(({ props }, i) => props.onLayout({ nativeEvent: { layout: { y: i * 50, height: 50 } } }));
    });
    const still = () => f.inSheet().find(({ kind }) => kind === "Sheet")!.props.holdsStill;
    expect(still()).toBe(false);
    const drag = async (id: string, to: number) => {
      await act(async () => f.line(id).handle.props.onLongPress({ nativeEvent: { pageX: 10, pageY: 60, locationX: 10, locationY: 10 }, target: null }));
      expect(f.inSheet().find(({ props }) => props.scrollEnabled === false)).toBeDefined();
      // The sheet would otherwise take the touch over to be pulled down.
      expect(still()).toBe(true);
      await act(async () => {
        list.props.onResponderGrant();
        list.props.onResponderMove({ nativeEvent: { pageX: 10, pageY: to } });
      });
      await act(async () => list.props.onResponderRelease());
      expect(still()).toBe(false);
    };
    // The column's name, A, kind, state, B, (empty), C, budget
    await drag("kind", 5 * 50 + 10);
    expect(f.outline().slice(0, 6)).toEqual(["# A", "state", "# B", "kind", "# C", "budget"]);
    const [said] = ui.said.mock.lastCall as [string];
    expect(said).toBe(t("arrange.moved", { name: "Kind", section: "B", position: 1, count: 1 }));
    await f.submit();
    await f.until(() => expect(f.inSheet()).toEqual([]));
    expect(await f.sent()).toEqual(moveProperty(document, "kind", "B"));
  });
});

it("chooses on a property's own screen when it is shown", async () => {
  const f = await mount(plan);
  await f.page();
  await f.open();
  await f.openLine("budget");
  const shown = await f.element("Segments", t("arrange.showProperty", { name: "Budget" }));
  expect([shown.props.value, shown.props.choices.map(({ value }: { value: string }) => value)]).toEqual(["always", ["always", "filled", "never"]]);
  await act(async () => shown.props.onChange("never"));
  await f.back();
  await f.submit();
  await f.until(() => expect(f.inSheet()).toEqual([]));
  expect(await f.sent()).toEqual(showProperty(plan, "budget", "never"));
});

it("moves what is open with the arrow keys", async () => {
  const f = await mount(plan);
  await f.page();
  await f.open();
  for (const [entry, wanted] of [
    [{ kind: "property", id: "kind" }, stepProperty(plan, columns, "kind", 1)],
    [{ kind: "section", id: "Bug" }, stepped(stepProperty(plan, columns, "kind", 1), columns, { kind: "section", id: "Bug" }, -1)],
  ] satisfies [Moved, PresentationDocument][]) {
    await f.openLine(entry.id);
    await act(async () =>
      f
        .inSheet()
        .find(({ kind }) => kind === "Keys")!
        .props.onTaskKey({ nativeEvent: { key: entry.kind === "property" ? "next" : "previous" } }),
    );
    await f.back();
    expect(f.outline()).toEqual(
      editorLines(wanted, columns).flatMap((line) =>
        line.kind === "section" && line.section.kind === "properties" ? ["# " + line.section.id] : line.kind === "property" ? [line.id] : [],
      ),
    );
  }
});

it("draws only what changes in a long arrangement", async () => {
  const many = Array.from({ length: 60 }, (_, i) => property("p" + i, "text", "Property " + i));
  const long = doc(
    Array.from({ length: 8 }, (_, s) =>
      section(
        "S" + s,
        many.slice(s * 7, s * 7 + 7).map(({ id }) => id),
      ),
    ),
  );
  const f = await mount(long, { properties: [columns[0]!, ...many] });
  await f.page();
  await f.open();
  expect(f.outline()).toHaveLength(68);
  const before = new Map(f.inSheet().map((element) => [element, element.props]));
  const start = performance.now();
  await f.act("p3", "down");
  const took = performance.now() - start;
  const drawn = f
    .inSheet()
    .filter(({ props }) => props.testID)
    .filter((element) => before.get(element) !== element.props).length;
  expect(drawn).toBeLessThanOrEqual(2);
  expect(took).toBeLessThan(500);
});
