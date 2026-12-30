// "Customise page" as people use it, opened from the page of an item over a replica: what each control makes of the
// arrangement, against the steps that the web's editor takes (packages/shared), and what is queued.
import { createHash } from "node:crypto";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseRowPage } from "../../src/database/DatabaseRowPage";
import { ArrangeSheet } from "../../src/database/presentation/ArrangeSheet";
import { editorLines, editorLists, dropped, spotAt, type Line, type Moved } from "../../src/database/presentation/editor";
import type { DatabaseTransport } from "../../src/database/model";
import { liveTiming } from "../../src/database/model/live";
import type { DatabaseProperty, MobileDatabaseFrame } from "../../src/reuse/database";
import { tIn } from "../../src/reuse/i18n";
import {
  addSection,
  arrangedSections,
  deleteSection,
  foldSection,
  limitProperty,
  limitSection,
  moveProperty,
  moveSection,
  presentationDocumentSchema,
  renameSection,
  showProperty,
  startDocument,
  stepProperty,
  stepSection,
  withoutColumns,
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
const doc = (main: object[], properties: PresentationDocument["properties"] = {}) =>
  presentationDocumentSchema.parse({ format: 1, layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main, side: [] }] }], properties });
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
  heldId?: string;
};
async function mount(
  document: PresentationDocument | null,
  { properties = columns, role = "editor", locked = false, version = 1, online = false, server, frames = [] }: Options = {},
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
  const catalog = [frame, { ...page("item"), kind: "row" as const, parentId: selection.databaseId, pageType: "document", role }];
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
    /** What the list shows: "# Plan", "kind", … */
    outline: () =>
      inSheet().flatMap(({ kind, props, parentNode }) => {
        const id = (props.testID as string | undefined)?.replace("handle:", "");
        if (kind !== "Pressable" || !id) return [];
        const name = parentNode!.all().find(({ props }) => props.accessibilityActions)!.props.accessibilityLabel as string;
        return [name.startsWith(t("arrange.section") + ", ") ? "# " + id : id];
      }),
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

  await f.press(t("arrange.addSection"));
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
  wanted = stepSection(wanted, added, -1);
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

/** What the web alone can arrange: a header, a side column and the place of the links. */
const withColumns = (document: PresentationDocument, pinned = ["budget", "kind"]): PresentationDocument =>
  presentationDocumentSchema.parse({
    ...document,
    layouts: document.layouts.map((layout) => ({
      ...layout,
      header: { icon: "beside", cover: false, pinned },
      tabs: layout.tabs.map((tab) => ({ ...tab, side: [section("Beside", ["who", "tags"]), { id: "links", kind: "links", title: "", folded: false }] })),
    })),
  });

it("keeps the header and the side column of the web, whatever is changed here", async () => {
  const start = withColumns(plan);
  const f = await mount(start);
  await f.page();
  // Everything is on the page: what is pinned under the title and where it is listed, the main column, the side one, then the rest.
  expect(f.behind()).toEqual(["budget", "kind", "# Plan", "kind", "budget", "# Bug", "steps", "done", "# Beside", "who", "tags", "# More", "state", "project"]);
  await f.open();
  expect(f.outline()).toEqual(["# Plan", "kind", "budget", "# Bug", "steps", "done", "# Beside", "who", "tags", "state", "project"]);
  expect(f.has("Pressable", `Section, Beside, ${t("arrange.sideColumn")}`)).toBe(true);
  await f.act("budget", "down");
  await f.act("Bug", "up");
  await f.openLine("Beside");
  await f.type(t("arrange.sectionName"), "At the side");
  await f.back();
  await f.submit();
  await f.until(async () => expect(await f.commands()).toHaveLength(1));
  const sent = await f.sent();
  let wanted = stepProperty(start, columns, "budget", 1);
  wanted = renameSection(stepSection(wanted, "Bug", -1), "Beside", "At the side");
  expect(sent).toEqual(wanted);
  expect(sent!.layouts[0]!.header).toEqual(start.layouts[0]!.header);
  const [tab] = sent!.layouts[0]!.tabs;
  expect([tab!.main, tab!.side].map((sections) => sections.map(({ id }) => id))).toEqual([
    ["Bug", "Plan"],
    ["Beside", "links"],
  ]);
  // Put between those of the main column it stands in that one, and the list says so. Nothing else goes along.
  await f.open();
  await f.act("Beside", "up");
  expect(f.outline().filter((line) => line.startsWith("#"))).toEqual(["# Bug", "# Beside", "# Plan"]);
  expect(f.inSheet().some(({ props }) => String(props.accessibilityLabel).includes(t("arrange.sideColumn")))).toBe(false);
});

it("keeps the tabs of the web and what stands in them, and says on which one a section is", async () => {
  const plain = (kind: string) => ({ id: kind, kind, title: "", folded: false });
  const [main] = plan.layouts[0]!.tabs;
  const start = presentationDocumentSchema.parse({
    ...plan,
    layouts: [
      {
        ...plan.layouts[0]!,
        tabs: [
          { ...main, name: "Report", main: [...main!.main, plain("text")] },
          { id: "talk", name: "", main: [plain("comments"), plain("backlinks")], side: [] },
          { id: "work", name: "Work", main: [plain("links")], side: [section("Beside", ["who", "tags"])] },
        ],
      },
    ],
  });
  const f = await mount(start);
  await f.page();
  expect(f.behind()).toEqual(["# Plan", "kind", "budget", "# Bug", "steps", "done"]);
  const tabs = () => f.all().filter(({ props }) => props.accessibilityRole === "tab");
  // Nothing on the second one can be shown here.
  expect(tabs().map(({ text }) => text)).toEqual(["Report", "Work"]);
  await act(async () => tabs()[1]!.props.onPress());
  expect(f.behind()).toEqual(["# Beside", "who", "tags", "# More", "state", "project"]);
  await f.open();
  expect(f.has("Pressable", `Section, Beside, Work · ${t("arrange.sideColumn")}`)).toBe(true);
  await f.act("budget", "down");
  await f.openLine("Beside");
  await f.type(t("arrange.sectionName"), "At the side");
  await f.back();
  await f.submit();
  await f.until(async () => expect(await f.commands()).toHaveLength(1));
  expect(await f.sent()).toEqual(renameSection(stepProperty(start, columns, "budget", 1), "Beside", "At the side"));
});

it("keeps all layouts with their rules and sections, and changes the one for all other items", async () => {
  const later = [
    { id: "items", kind: "view", title: "Items", folded: false, databaseId: "elsewhere", viewId: "view", within: "relation" },
    { id: "calls", kind: "plugin", title: "", folded: false, pluginId: "calls", name: "calls", fallback: "Calls" },
    { id: "someday", kind: "of-a-later-version", title: "", folded: false, anything: 1 },
  ];
  const layout = (id: string, when: object | undefined, main: object[], name = id) => ({
    id,
    name,
    ...(when && { when }),
    tabs: [{ id: `${id}-tab`, name: "", main, side: later }],
  });
  const start = presentationDocumentSchema.parse({
    ...plan,
    layouts: [
      layout("ideas", { propertyId: "kind", isAnyOf: ["idea"] }, [section("Idea", ["budget"])]),
      { ...plan.layouts[0]!, tabs: [{ ...plan.layouts[0]!.tabs[0]!, side: later }] },
      layout("bugs", { propertyId: "kind", isAnyOf: ["bug"] }, [section("Report", ["steps", "kind"])]),
      layout("old", { propertyId: "deleted", isAnyOf: ["x"] }, [section("Former", ["done"])]),
    ],
  });
  const f = await mount(start);
  await f.page();
  // The item is a bug.
  expect(f.behind().slice(0, 3)).toEqual(["# Report", "steps", "kind"]);
  await f.open();
  expect(f.outline().filter((line) => line.startsWith("#"))).toEqual(["# Plan", "# Bug"]);
  await f.act("budget", "down");
  await f.openLine("Plan");
  await f.type(t("arrange.sectionName"), "Planning");
  await f.back();
  await f.submit();
  await f.until(async () => expect(await f.commands()).toHaveLength(1));
  const sent = await f.sent();
  expect(sent).toEqual(renameSection(stepProperty(start, columns, "budget", 1), "Plan", "Planning"));
  expect(sent!.layouts.map(({ id }) => id)).toEqual(start.layouts.map(({ id }) => id));
  for (const at of [0, 2, 3]) expect(sent!.layouts[at]).toEqual(start.layouts[at]);
  expect(sent!.layouts[1]!.tabs[0]!.side).toEqual(later);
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
    ).toEqual([t("mobileArrange.mine"), "Mine", "Bug", t("arrange.more"), t("mobileArrange.present"), "Theirs", "Bug", t("arrange.more")]);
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
    for (const line of ["Icon: Beside the title", "Show the cover: Never", "Under the title: Kind", "Links: Side column", t("arrange.sideColumn")])
      expect([line, f.says(line)]).toEqual([line, true]);
    // Of the standard header nothing is said.
    expect(f.inSheet().filter(({ kind, text }) => kind === "Text" && text === t("arrange.header"))).toHaveLength(1);
    await f.press(t("mobileArrange.useMine"));
    await f.until(async () => expect(await f.sync.readNotSent()).toEqual([]));
    const [layout] = (await f.sent())!.layouts;
    // A deleted column that the present arrangement names too is no reason to refuse it.
    expect(layout!.header).toEqual({ icon: "beside", cover: false, pinned: ["budget", "kind"] });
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
  const lines = editorLines(editorLists(document, columns));
  const places = new Map(lines.map(({ key }, i) => [key, { y: 100 + i * 50, height: 50 }]));
  const at = (line: Line, below: boolean) => places.get(line.key)!.y + (below ? 40 : 10);

  it("lands everywhere where the web's would", () => {
    const lists = editorLists(document, columns);
    for (const { ids } of lists)
      for (const id of ids)
        for (const line of lines)
          for (const after of [false, true]) {
            const spot = spotAt(lines, places, "property", at(line, after))!;
            const moved = dropped(document, { kind: "property", id }, spot);
            let wanted: PresentationDocument;
            // The web's `drop` in ArrangePage.tsx: beside a property, or at the end of a section.
            if (line.kind === "property") {
              const list = lists.find(({ ids }) => ids.includes(line.id))!;
              wanted = moveProperty(document, id, list.section?.id ?? null, after ? (list.ids[list.ids.indexOf(line.id) + 1] ?? null) : line.id);
            } else if (line.kind === "empty") wanted = moveProperty(document, id, line.section?.id ?? null);
            // On a heading, which the web's page has as a gap: the first of the section.
            else if (line.kind === "section")
              wanted = moveProperty(document, id, line.section.id, lists.find(({ section }) => section?.id === line.section.id)!.ids[0] ?? null);
            else wanted = moveProperty(document, id, line.kind === "add" ? "C" : null);
            const ids = (document: PresentationDocument) => editorLists(document, columns).map(({ section, ids }) => [section?.id, ids]);
            // Let go where it was: before itself.
            if (spot.before === id) expect(moved).toBe(document);
            else expect(ids(moved), `${id} at ${line.key}, ${after}`).toEqual(ids(wanted));
          }
  });

  it("puts a section before the one whose upper half is under the finger", () => {
    const drop = (id: string, y: number) =>
      arrangedSections(dropped(document, { kind: "section", id }, spotAt(lines, places, "section", y)!)).map(({ id }) => id);
    expect(drop("C", 0)).toEqual(["C", "A", "B"]);
    // A stands from 100 to 250, B to 350, C to 450.
    expect(drop("C", 180)).toEqual(["A", "C", "B"]);
    expect(drop("A", 310)).toEqual(["B", "A", "C"]);
    expect(drop("A", 420)).toEqual(["B", "C", "A"]);
    expect(arrangedSections(moveSection(document, "A", null)).map(({ id }) => id)).toEqual(["B", "C", "A"]);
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
    // A, kind, state, B, (empty), C, budget
    await drag("kind", 4 * 50 + 10);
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
    [{ kind: "section", id: "Bug" }, stepSection(stepProperty(plan, columns, "kind", 1), "Bug", -1)],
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
      editorLines(editorLists(wanted, columns)).flatMap((line) =>
        line.kind === "section" ? ["# " + line.section.id] : line.kind === "property" ? [line.id] : [],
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
