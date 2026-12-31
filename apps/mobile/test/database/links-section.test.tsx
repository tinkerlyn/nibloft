// The section "Links" on an item's page and "Organise rows", as people use them, over a replica: what is shown and said, what
// each control queues, and what a refusal leaves. What the groups hold is in item-links.test.ts.
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseRowPage } from "../../src/database/DatabaseRowPage";
// Loaded before it is first opened, which is timed.
import "../../src/database/links/LinkItemSheet";
import { LinkKindsSheet } from "../../src/database/links/LinkKindsSheet";
import { stacksEntries } from "../../src/database/links/LinksSection";
import type { DatabaseTransport } from "../../src/database/model";
import { liveTiming } from "../../src/database/model/live";
import { typeScale } from "../../src/design/tokens";
import type { DatabaseProperty, DatabaseRow, MobileDatabaseFrame } from "../../src/reuse/database";
import { tIn } from "../../src/reuse/i18n";
import { LINK_ROLES, type LinkRole } from "../../src/reuse/links";
import { readOutbox } from "../../src/sync/outbox";
import { page } from "../downloads/fixtures";
import { device, fakeProjection, follow, opened, property, row, selection } from "./fixture";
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
    AppState: { addEventListener: () => ({ remove() {} }) },
    FlatList: ({ data, renderItem, keyExtractor, ListFooterComponent, ...props }: any) => (
      <List {...props}>
        {data.map((item: unknown) => createElement(Fragment, { key: keyExtractor(item) }, renderItem({ item })))}
        {ListFooterComponent}
      </List>
    ),
    Modal: native("Modal"),
    Platform: { select: () => "Menlo" },
    Pressable: native("Pressable"),
    ScrollView: native("ScrollView"),
    Keyboard: { addListener: () => ({ remove() {} }), dismiss() {} },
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
  return { NativeShellSymbol: native("Symbol"), NativeDiscussionViewport: () => null, NativeSheetContent: native("Sheet") };
});
vi.mock("../../modules/popover", async () => ({ NativeMenuButton: (await import("./native-tree")).native("Menu") }));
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
vi.mock("../../src/sync/native", () => ({
  openAccountDatabaseModel: ui.open,
  nativePageId: () => String(++ui.ids).padStart(8, "0") + "-0000-4000-8000-000000000000",
}));
vi.mock("../../src/connection/runtime", () => ({ connection: {} }));
vi.mock("../../src/downloads/ReaderActions", () => ({ usePageReader: () => undefined }));
vi.mock("../../src/document/read/DocumentReader", async () => ({
  DocumentReader: (await import("./native-tree")).native("Reader"),
  useDocumentEditable: () => false, rowFrame: () => undefined,
}));
vi.mock("../../src/plugins/fallback/PluginPage", () => ({}));
vi.mock("../../src/database/ProjectionAction", () => ({ ProjectionAction: () => null, ProjectionStatus: () => null, useProjection: () => ({ message: "common.loading" }) }));
vi.mock("../../src/database/cells", async () => {
  const { native } = await import("./native-tree");
  return { Cell: native("Cell"), CellEditor: native("Editor") };
});

const cleanup: (() => Promise<unknown>)[] = [];
const { interval } = liveTiming;
afterEach(async () => {
  liveTiming.interval = interval;
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const t = (key: Parameters<typeof tIn>[1], vars?: Parameters<typeof tIn>[2]) => tIn("en", key, vars);
const identity = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "owner" };
const link = (role: LinkRole) => property(role, "relation", role, { databaseId: selection.databaseId, role, twinPropertyId: LINK_ROLES[role].twin });
const status = property("status", "status", "Status", {
  options: [
    { id: "open", name: "Open", color: "gray", group: "todo" },
    { id: "done", name: "Done", color: "green", group: "done" },
  ],
});
const plain = [property("title", "title", "Name"), property("key", "unique_id", "ID", { prefix: "WEB" }), status, property("text", "text", "Text")];
const roles: LinkRole[] = ["blockedBy", "blocks", "duplicates", "duplicatedBy", "related", "parent", "children"];
const all = [...plain, ...roles.map(link)];
type Rows = Record<string, Record<string, unknown>>;

async function mount(
  rows: Rows,
  { properties = all, transport = {}, role = "full" as "full" | "viewer" }: { properties?: DatabaseProperty[]; transport?: Partial<DatabaseTransport>; role?: "full" | "viewer" } = {},
) {
  const list = Object.entries(rows).map(([id, values], i, all) => {
    const frame = row(id, all[i - 1]?.[0] ?? null, values as DatabaseRow["values"]);
    return { ...frame, row: { ...frame.row, title: `Title ${id}` } };
  });
  const schema = (properties: DatabaseProperty[]): MobileDatabaseFrame => ({ type: "schema", ...selection, role, database: opened, properties } as never);
  const projection = fakeProjection([schema(properties), ...list]);
  const catalog = [
    { ...page(selection.databaseId), kind: "database" as const, role },
    ...Object.keys(rows).map((id) => ({ ...page(id), kind: "row" as const, parentId: selection.databaseId, pageType: "document" })),
  ];
  const d = await device({ ...projection.transport, supportsLinkChanges: () => true, ...transport } as DatabaseTransport, undefined, { catalog, propertyCommands: true });
  cleanup.push(d.close);
  expect(await follow(d.model)).toBe("current");
  ui.open.mockResolvedValue(d.model);
  const tree = nativeRoot();
  cleanup.push(tree.unmount);
  const [send, openRow, close] = [vi.fn(), vi.fn(), vi.fn()];
  const elements = () => tree.container.all();
  const until = (check: () => void) => vi.waitFor(async () => act(async () => check()), { interval: 5, timeout: 5000 });
  const label = ({ props, text }: Element): string => props.accessibilityLabel ?? text;
  const find = (wanted: string, kind = "Pressable") => elements().find((element) => element.kind === kind && label(element) === wanted);
  const press = async (wanted: string) => {
    await until(() => expect(find(wanted), wanted).toBeDefined());
    expect(find(wanted)!.props.disabled, wanted).toBeFalsy();
    await act(async () => find(wanted)!.props.onPress());
  };
  const search = () => find(t("links.search"), "Input")!;
  return {
    ...d,
    projection,
    schema,
    list,
    /** Asks for changes as the page on screen does, only faster. The function waits until it has asked twice more. */
    followed: () => {
      liveTiming.interval = 20;
      const lost = vi.fn();
      const refresh = vi.spyOn(d.model as never as { foregroundRead: () => Promise<string> }, "foregroundRead");
      cleanup.push(async () => expect(lost).not.toHaveBeenCalled());
      cleanup.push(async () => stop());
      const stop = d.model.followLive(selection, { allowed: () => true, lost });
      return async () => {
        const before = refresh.mock.settledResults.length;
        await until(() => expect(refresh.mock.settledResults.length).toBeGreaterThan(before + 1));
      };
    },
    send,
    openRow,
    close,
    until,
    find,
    press,
    labels: (kind = "Pressable") => elements().flatMap((element) => (element.kind === kind ? [label(element)] : [])),
    says: (text: string) => elements().some((element) => element.kind === "Text" && element.text === text),
    headings: () => elements().flatMap(({ props }) => (props.accessibilityRole === "header" ? [String(props.accessibilityLabel ?? props.children)] : [])),
    sheet: () => elements().some(({ kind }) => kind === "Modal"),
    cells: () => elements().flatMap(({ kind, props }) => (kind === "Cell" ? [props.prop.id as string] : [])),
    type: async (text: string) => {
      await until(() => expect(search()).toBeDefined());
      await act(async () => search().props.onChangeText(text));
    },
    enter: () => act(async () => search().props.onSubmitEditing()),
    choices: () => elements().find(({ kind }) => kind === "FlatList")!.all().flatMap((element) => (element.kind === "Pressable" ? [label(element)] : [])),
    queue: async () => (await d.replica.readSnapshot((tx) => readOutbox(tx))).map(({ command }) => ({ ...(command.payload as Record<string, unknown>), type: command.type as string })),
    async page(rowId: string, { online = false, canEdit = true } = {}) {
      await tree.render(
        <DatabaseRowPage
          key={rowId}
          {...{ identity, ...selection, rowId, held: [], online, weekStartsOn: 1, canEdit, send, openRow, offline: !online, pages: new Map(), renderSurface: () => null }}
        />,
      );
      await until(() => expect(elements().some(({ kind }) => kind === "Cell")).toBe(true));
    },
    kinds: (online = true) => tree.render(<LinkKindsSheet model={d.model} {...{ selection, online, send, openRow, close }} />),
  };
}

const linked: Rows = {
  me: { key: 1, status: "open", blockedBy: ["a", "b"], children: ["c", "d"] },
  a: { key: 2, status: "open", blocks: ["me"] },
  b: { key: 3, status: "done", blocks: ["me"] },
  c: { key: 4, status: "done", parent: ["me"] },
  d: { key: 5, status: "open", parent: ["me"] },
  e: { key: 6, status: "open" },
};

describe("the section on an item's page", () => {
  it("gives a title a line of its own where the column is narrow or the text large", () => {
    // Before anything is measured it is one line.
    expect(stacksEntries(0, 1)).toBe(false);
    // Beside the text, in the inspector and in a narrow window; then in the page's own column.
    expect([272, 312, 335].map((width) => stacksEntries(width, 1))).toEqual([true, true, true]);
    expect([500, 700].map((width) => stacksEntries(width, 1))).toEqual([false, false]);
    // As the text grows, so does what a line needs.
    expect(stacksEntries(500, 1.35)).toBe(true);
    expect(stacksEntries(1000, typeScale.accessibility)).toBe(true);
  });

  it("shows the kinds that have links, each with its count, and takes their columns out of the properties", async () => {
    const f = await mount(linked);
    await f.page("me");
    await f.until(() => expect(f.headings()).toEqual(expect.arrayContaining(["Links", "Blocked by, 2", "Sub-items, 1 of 2 done"])));
    expect(f.headings().filter((title) => /Blocks|Duplicat|Related|Parent/.test(title))).toEqual([]);
    expect(f.cells()).toEqual(["key", "status", "text"]);
    expect(f.labels()).toEqual(
      expect.arrayContaining([
        "Blocked by, WEB 2, Title a, Open, Not done",
        "Blocked by, WEB 3, Title b, Done",
        "Sub-items, WEB 4, Title c, Done",
        "Remove link: WEB 2, Title a (Blocked by)",
        "Link item",
        "Add a sub-item",
      ]),
    );
    // What it waits for is said above, without the one that is done.
    expect(f.says(t("dependencies.waiting", { count: 1 }))).toBe(true);
    expect(f.find("WEB 2, Title a")!.props.accessibilityRole).toBe("link");
    await f.press("Sub-items, WEB 4, Title c, Done");
    expect(f.openRow).toHaveBeenCalledExactlyOnceWith("c");
  });

  it("leaves cancelled sub-items out of how far they are, and says that they are cancelled", async () => {
    const cancelled = property("status", "status", "Status", {
      options: [...status.config.options!, { id: "dropped", name: "Won't do", color: "brown", group: "cancelled" }],
    });
    const f = await mount(
      {
        me: { key: 1, status: "open", children: ["a", "b", "c", "d"] },
        a: { key: 2, status: "done", parent: ["me"] },
        b: { key: 3, status: "done", parent: ["me"] },
        c: { key: 4, status: "dropped", parent: ["me"] },
        d: { key: 5, status: "open", parent: ["me"] },
      },
      { properties: all.map((one) => (one.id === "status" ? cancelled : one)) },
    );
    await f.page("me");
    await f.until(() => expect(f.headings()).toContain("Sub-items, 2 of 3 done"));
    expect(f.labels()).toContain("Sub-items, WEB 4, Title c, Won't do, Cancelled");
  });

  it("names the first five it waits for, and counts the rest, which stand in the group below", async () => {
    const ids = [..."abcdefg"];
    const f = await mount({ me: { key: 1, blockedBy: ids }, ...Object.fromEntries(ids.map((id, at) => [id, { key: at + 2, status: "open", blocks: ["me"] }])) });
    await f.page("me");
    await f.until(() => expect(f.headings()).toContain("Blocked by, 7"));
    expect(f.says(t("dependencies.waiting", { count: 7 }))).toBe(true);
    expect(f.labels().filter((label) => /^WEB \d, Title/.test(label))).toEqual(ids.slice(0, 5).map((id, at) => `WEB ${at + 2}, Title ${id}`));
    expect(f.says(t("property.oneEntryMore", { count: 2 }))).toBe(true);
    expect(f.labels()).toContain("Blocked by, WEB 8, Title g, Open, Not done");
  });

  it("removes a link by its button or by VoiceOver's action, and the banner goes with it", async () => {
    const f = await mount(linked);
    await f.page("me");
    await f.press("Remove link: WEB 2, Title a (Blocked by)");
    await f.until(() => expect(f.headings()).toContain("Blocked by, 1"));
    expect(f.says(t("dependencies.waiting", { count: 1 }))).toBe(false);
    expect(ui.said).toHaveBeenCalledWith("Link removed: WEB 2, Title a (Blocked by)");
    const entry = f.find("Sub-items, WEB 4, Title c, Done")!;
    expect(entry.props.accessibilityActions).toEqual([
      { name: "open", label: "Open" },
      { name: "remove", label: "Remove link" },
    ]);
    await act(async () => entry.props.onAccessibilityAction({ nativeEvent: { actionName: "remove" } }));
    await f.until(() => expect(f.headings()).toContain("Sub-items, 0 of 1 done"));
    expect(await f.queue()).toMatchObject([{ values: { blockedBy: ["b"] } }, { values: { children: ["d"] } }]);
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it("isn't there in a database without a kind of link, nor empty for somebody who can't add to it", async () => {
    const none = await mount({ me: { text: "x" } }, { properties: plain });
    await none.page("me");
    expect([none.headings().includes("Links"), none.find("Link item"), none.cells()]).toEqual([false, undefined, ["key", "status", "text"]]);
    const f = await mount(linked);
    await f.page("e", { canEdit: false });
    await f.until(() => expect(f.cells()).toHaveLength(3));
    expect([f.headings().includes("Links"), f.find("Link item")]).toEqual([false, undefined]);
    await f.page("me", { canEdit: false });
    await f.until(() => expect(f.headings()).toContain("Blocked by, 2"));
    expect(f.labels().filter((label) => /^(Remove|Link item|Add a sub)/.test(label))).toEqual([]);
    const entry = f.find("Blocked by, WEB 2, Title a, Open, Not done")!;
    expect(entry.props.accessibilityActions).toEqual([{ name: "open", label: "Open" }]);
  });
});

describe("“Link item”", () => {
  it("asks for the kind, finds an item by its key, and links it on Return without a connection", async () => {
    const f = await mount(linked);
    await f.page("e");
    await f.press("Link item");
    await f.until(() => expect(f.find("Blocked by")).toBeDefined());
    expect(f.labels().filter((label) => roles.some((role) => t(`links.${role}`) === label))).toEqual(roles.map((role) => t(`links.${role}`)));
    await f.press("Related");
    await f.type("web-3");
    await f.until(() => expect(f.choices()).toEqual(["WEB 3, Title b, Done"]));
    // Everything is on this iPad, so nothing is said about a connection.
    expect(f.says(t("mobileView.rowsOffline"))).toBe(false);
    await f.enter();
    await f.until(() => expect(f.sheet()).toBe(false));
    expect(await f.queue()).toMatchObject([{ type: "row.setCells", id: "e", values: { related: ["b"] } }]);
    expect(ui.said).toHaveBeenCalledWith("Linked: WEB 3, Title b (Related)");
    await f.until(() => expect(f.headings()).toContain("Related, 1"));
  });

  it("offers neither the item itself nor what is linked, and goes back to the kinds", async () => {
    const f = await mount(linked);
    await f.page("me");
    await f.press("Link item");
    await f.press("Blocked by");
    await f.until(() => expect(f.choices()).toEqual(["WEB 4, Title c, Done", "WEB 5, Title d, Open", "WEB 6, Title e, Open"]));
    await f.press("Back");
    await f.press("Related");
    await f.until(() => expect(f.choices()).toHaveLength(5));
  });

  it("makes a new item of a typed title, and never moves another item's sub-item on Return", async () => {
    const f = await mount(linked);
    await f.page("e");
    await f.press("Link item");
    await f.press("Sub-item");
    expect(f.says(t("links.movesSubItem"))).toBe(true);
    // Fits a row, which has a parent: Return still makes a new one.
    await f.type("Title c");
    await f.until(() => expect(f.choices()).toEqual(["WEB 4, Title c, Done"]));
    await f.enter();
    await f.until(() => expect(f.sheet()).toBe(false));
    expect(await f.queue()).toMatchObject([{ type: "row.create", title: "Title c", values: { parent: ["e"] } }]);
    await f.until(() => expect(f.headings()).toContain("Sub-items, 0 of 1 done"));
    // By a key it would move: that takes a tap, and the sheet says so.
    const hint = t("links.chooseFromList");
    await f.press("Add a sub-item");
    expect(f.says(hint)).toBe(false);
    await f.type("WEB-4");
    await f.until(() => expect(f.choices()).toEqual(["WEB 4, Title c, Done"]));
    await f.until(() => expect(f.says(hint)).toBe(true));
    await f.enter();
    expect(f.sheet()).toBe(true);
    expect(ui.said).toHaveBeenLastCalledWith(hint);
    await f.press("WEB 4, Title c, Done");
    await f.until(() => expect(f.sheet()).toBe(false));
    expect((await f.queue()).at(-1)).toMatchObject({ type: "row.setCells", id: "e" });
  });

  it("says to choose from the list where a key would make another item a duplicate, and nowhere else", async () => {
    const f = await mount(linked);
    const hint = t("links.chooseFromList");
    await f.page("e");
    await f.press("Link item");
    await f.press("Duplicated by");
    await f.type("web-3");
    await f.until(() => expect(f.says(hint)).toBe(true));
    await f.enter();
    expect([f.sheet(), await f.queue()]).toEqual([true, []]);
    await f.type("Title b");
    await f.until(() => expect(f.says(hint)).toBe(false));
    await f.press("Back");
    await f.press("Duplicates");
    await f.type("web-3");
    await f.until(() => expect(f.choices()).toEqual(["WEB 3, Title b, Done"]));
    expect(f.says(hint)).toBe(false);
  });

  it("says why a link is refused, keeps what was typed and leaves nothing behind", async () => {
    const f = await mount(linked);
    await f.page("me");
    await f.press("Link item");
    await f.press("Blocks");
    await f.type("web-2");
    await f.until(() => expect(f.choices()).toEqual(["WEB 2, Title a, Open"]));
    await f.enter();
    await f.until(() => expect(f.says(t("error.dependencyLoop"))).toBe(true));
    expect([f.sheet(), f.find(t("links.search"), "Input")!.props.value, await f.queue()]).toEqual([true, "web-2", []]);
  });

  it("offers a status with a duplicate, and changes none unless one is chosen", async () => {
    const f = await mount(linked);
    await f.page("e");
    await f.press("Link item");
    await f.press("Duplicates");
    await f.press(t("links.alsoSet"));
    await f.until(() => expect(f.labels().filter((label) => [t("links.keepStatus"), "Open", "Done"].includes(label))).toEqual([t("links.keepStatus"), "Done"]));
    await f.press("Done");
    await f.press("WEB 2, Title a, Open");
    await f.until(() => expect(f.sheet()).toBe(false));
    expect(await f.queue()).toMatchObject([{ id: "e", values: { duplicates: ["a"], status: "done" } }]);
    // One that is done already isn't asked about.
    await f.page("b");
    await f.press("Link item");
    await f.press("Duplicates");
    await f.until(() => expect(f.choices().length).toBeGreaterThan(0));
    expect(f.find(t("links.alsoSet"))).toBeUndefined();
    await f.press("WEB 2, Title a, Open");
    await f.until(() => expect(f.sheet()).toBe(false));
    expect((await f.queue()).at(-1)).toMatchObject({ id: "b", values: { duplicates: ["a"] } });
  });

  it("keeps what was typed and chosen, and an open picker, when changes from elsewhere arrive", async () => {
    const f = await mount(linked);
    const asked = f.followed();
    const arrives = async (id: string, title: string, values: Record<string, unknown>) => {
      const at = f.list.findIndex(({ row }) => row.id === id);
      f.list[at] = { ...f.list[at]!, row: { ...f.list[at]!.row, title, values: values as DatabaseRow["values"] } };
      // Whether it asks for the changes or for all of it.
      f.projection.snapshot(selection.databaseId, [f.schema(all), ...f.list]);
      f.projection.nextFrames([f.list[at]!]);
      await asked();
    };
    await f.page("e");
    await f.press("Link item");
    await f.press("Duplicates");
    await f.type("title");
    await f.press(t("links.alsoSet"));
    await arrives("a", "Title of a, new", { key: 2, status: "open", blocks: ["me"] });
    await f.press("Done");
    await arrives("e", "Title e, new", { key: 6, status: "open", related: ["b"] });
    // The page and the choices follow, and nothing of the sheet is lost.
    await f.until(() => expect(f.headings()).toContain("Related, 1"));
    await f.until(() => expect(f.choices()).toContain("WEB 2, Title of a, new, Open"));
    expect([f.sheet(), f.find(t("links.search"), "Input")!.props.value]).toEqual([true, "title"]);
    expect(f.find(t("links.alsoSet"))!.props.accessibilityValue).toEqual({ text: "Done" });
    // Nor when the server fails for a while.
    f.projection.fault(() => {
      throw new ConnectionError("server_error", { status: 503 });
    });
    await asked();
    f.projection.fault();
    expect([f.sheet(), f.find(t("links.search"), "Input")!.props.value]).toEqual([true, "title"]);
    // Done elsewhere: the status isn't asked for any more, and so not set either.
    await arrives("e", "Title e, new", { key: 6, status: "done", related: ["b"] });
    await f.until(() => expect(f.find(t("links.alsoSet"))).toBeUndefined());
    await f.press("WEB 2, Title of a, new, Open");
    await f.until(() => expect(f.sheet()).toBe(false));
    const [command, ...others] = await f.queue();
    expect(others).toEqual([]);
    expect(command).toHaveProperty("values", { duplicates: ["a"] });
  });

  it("offers with a duplicate only a status that is offered for the item", async () => {
    const text = property("text", "text", "Text");
    const stage = property("stage", "select", "Stage", { options: [{ id: "app", name: "App", color: "gray" }] });
    const when = (id: string) => ({ propertyId: "stage", isAnyOf: [id] });
    const closing = property("status", "status", "Status", {
      options: [
        { id: "open", name: "Open", color: "gray", group: "todo" },
        { id: "shipped", name: "Shipped", color: "green", group: "done", when: when("app") },
        { id: "published", name: "Published", color: "green", group: "done", when: when("web") },
      ],
    });
    const f = await mount({ me: { status: "open", stage: "app" }, a: {} }, { properties: [plain[0]!, stage, closing, text, link("duplicates"), link("duplicatedBy")] });
    await f.page("me");
    await f.press("Link item");
    await f.press("Duplicates");
    await f.press(t("links.alsoSet"));
    await f.until(() => expect(f.labels().filter((label) => ["Open", "Shipped", "Published"].includes(label))).toEqual(["Shipped"]));
  });
});

describe("“Organise rows”", () => {
  const own = (id: string, name: string, config: DatabaseProperty["config"] = {}) => property(id, "relation", name, { databaseId: selection.databaseId, ...config });
  const answers = (setStructure: DatabaseTransport["setStructure"]) => ({ supportsStructure: () => true, setStructure });
  const toggle = (f: Awaited<ReturnType<typeof mount>>, name: string) => f.find(name, "Switch")!;

  it("switches a kind on, and shows its columns once the server made them", async () => {
    const set = vi.fn(async () => {});
    const f = await mount({ me: {} }, { properties: plain, transport: answers(set) });
    await f.kinds();
    await f.until(() => expect(f.labels("Switch")).toEqual(["Sub-items", "Dependencies", "Duplicates", "Related rows"]));
    f.projection.nextFrames([f.schema([...plain, link("related")])]);
    await act(async () => toggle(f, "Related rows").props.onValueChange(true));
    await f.until(() => expect(toggle(f, "Related rows").props).toMatchObject({ value: true, disabled: false }));
    expect(set).toHaveBeenCalledExactlyOnceWith(selection.databaseId, { related: true }, expect.anything(), expect.anything());
    expect(toggle(f, "Duplicates").props.value).toBe(false);
  });

  it("asks before it switches one off, with the columns and how many rows lose links", async () => {
    const set = vi.fn(async () => {});
    const f = await mount(linked, { transport: answers(set) });
    await f.kinds();
    await f.until(() => expect(toggle(f, "Dependencies").props.value).toBe(true));
    await act(async () => toggle(f, "Dependencies").props.onValueChange(false));
    await f.until(() => expect(ui.alert).toHaveBeenCalled());
    const [, question, buttons] = ui.alert.mock.calls[0]!;
    expect(question).toBe(t("linkKinds.confirmOff", { kind: "Dependencies", names: "“blockedBy”, “blocks”", count: 3 }));
    expect(set).not.toHaveBeenCalled();
    await act(async () => buttons[1].onPress());
    await f.until(() => expect(set).toHaveBeenCalledWith(selection.databaseId, { dependencies: false }, expect.anything(), expect.anything()));
  });

  it("changes “move the rows it blocks too” like any setting of a column, without a connection", async () => {
    const f = await mount(linked, { transport: answers(vi.fn()) });
    await f.kinds(false);
    await f.until(() => expect(toggle(f, t("dependencies.shift"))).toBeDefined());
    await act(async () => toggle(f, t("dependencies.shift")).props.onValueChange(true));
    await f.until(() => expect(toggle(f, t("dependencies.shift")).props.value).toBe(true));
    expect(await f.queue()).toMatchObject([{ type: "property.update", id: "blocks", config: { role: "blocks", shiftDependents: true } }]);
  });

  it("only shows the kinds without a connection, and says why", async () => {
    const f = await mount(linked, { transport: answers(vi.fn()) });
    await f.kinds(false);
    await f.until(() => expect(f.labels("Switch")).toHaveLength(5));
    expect(["Sub-items", "Dependencies", "Duplicates", "Related rows"].map((name) => toggle(f, name).props.disabled)).toEqual([true, true, true, true]);
    expect(f.says(t("mobileLinkKinds.offline"))).toBe(true);
  });

  it("makes an existing column a kind, and names the rows whose links don't fit", async () => {
    const conflicts = {
      total: 3,
      rows: [
        { id: "a", title: "Title a", problem: "several" as const },
        { id: "gone", title: "Old", problem: "loop" as const, trashed: true as const },
      ],
    };
    const set = vi.fn<NonNullable<DatabaseTransport["setStructure"]>>().mockRejectedValueOnce(
      new ConnectionError("api_error", { status: 409, refusal: "No", linkConflicts: conflicts, delivery: "unsent" }),
    );
    const columns = [...plain, own("up", "Belongs to", { twinPropertyId: "down" }), own("down", "Holds", { twinPropertyId: "up", single: true }), property("other", "relation", "Elsewhere", { databaseId: "target" })];
    const f = await mount({ a: {} }, { properties: columns, transport: answers(set) });
    await f.kinds();
    await f.until(() => expect(f.labels().filter((label) => label === t("linkKinds.adopt"))).toHaveLength(4));
    await f.press(t("linkKinds.adopt"));
    expect(f.headings()).toContain("Sub-items");
    // The other side takes several from now on.
    expect(f.says(t("linkKinds.adoptFrees", { name: "Holds" }))).toBe(true);
    await f.press(t("linkKinds.adoptColumn"));
    await f.until(() => expect(f.find("Holds")).toBeDefined());
    expect(f.find("Elsewhere")).toBeUndefined();
    await f.press("Belongs to");
    await f.press(t("linkKinds.adoptUse"));
    await f.until(() => expect(f.says(t("error.linksConflict", { name: "Belongs to" }))).toBe(true));
    expect(set).toHaveBeenCalledWith(selection.databaseId, { adopt: { propertyId: "up", role: "parent" } }, expect.anything(), expect.anything());
    expect(f.labels("Text")).toEqual(
      expect.arrayContaining([`Title a: ${t("linkKinds.problem.several")}`, `Old (Trash): ${t("linkKinds.problem.loop")}`, t("property.oneEntryMore", { count: 1 })]),
    );
    await act(async () => f.find(`Title a: ${t("linkKinds.problem.several")}`, "Text")!.props.onPress());
    expect([f.close.mock.calls.length, f.openRow.mock.calls]).toEqual([1, [["a"]]]);
  });

  it("keeps the kind, the open list of columns and the chosen one when changes from elsewhere arrive", async () => {
    const set = vi.fn(async () => {});
    const columns = [...plain, own("up", "Belongs to", { twinPropertyId: "down" }), own("down", "Holds", { twinPropertyId: "up" })];
    const f = await mount({ a: {} }, { properties: columns, transport: answers(set) });
    await f.kinds();
    const asked = f.followed();
    const renamed = async (name: string) => {
      columns[columns.length - 1] = own("down", name, { twinPropertyId: "up" });
      f.projection.snapshot(selection.databaseId, [f.schema(columns), ...f.list]);
      f.projection.nextFrames([f.schema(columns)]);
      await asked();
    };
    await f.press(t("linkKinds.adopt"));
    await f.press(t("linkKinds.adoptColumn"));
    await renamed("Contains");
    await f.press("Belongs to");
    await renamed("Has");
    expect(f.headings()).toContain("Sub-items");
    expect(f.find(t("linkKinds.adoptColumn"))!.props.accessibilityValue).toEqual({ text: "Belongs to" });
    await f.press(t("linkKinds.adoptUse"));
    await f.until(() => expect(set).toHaveBeenCalledWith(selection.databaseId, { adopt: { propertyId: "up", role: "parent" } }, expect.anything(), expect.anything()));
  });

  it("says when it isn't certain that the server did it, and asks again under the same name", async () => {
    const set = vi.fn<NonNullable<DatabaseTransport["setStructure"]>>().mockRejectedValueOnce(new ConnectionError("timeout", { delivery: "unknown" })).mockResolvedValue(undefined as never);
    const f = await mount({ me: {} }, { properties: plain, transport: answers(set) });
    await f.kinds();
    await f.until(() => expect(f.labels("Switch")).toHaveLength(4));
    await act(async () => toggle(f, "Duplicates").props.onValueChange(true));
    await f.until(() => expect(f.says(t("mobileLinkKinds.unsure"))).toBe(true));
    await act(async () => toggle(f, "Duplicates").props.onValueChange(true));
    await f.until(() => expect(set).toHaveBeenCalledTimes(2));
    expect(set.mock.calls[1]![2]).toEqual(set.mock.calls[0]![2]);
    await f.until(() => expect(f.says(t("mobileLinkKinds.unsure"))).toBe(false));
  });
});
