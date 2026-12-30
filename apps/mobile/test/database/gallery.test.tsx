import { createRequire } from "node:module";
import { act, Fragment, useEffect, useImperativeHandle, type ReactNode, type Ref } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { accountKey, type AccountIdentity } from "../../src/connection/types";
import { DatabasePage } from "../../src/database/DatabasePage";
import { GalleryPreview } from "../../src/database/gallery/GalleryPreview";
import { coverFrame, galleryCover, galleryIcon } from "../../src/database/gallery/cover";
import { galleryGap, galleryGrid, galleryInset, galleryLines, galleryRange, type GalleryLine } from "../../src/database/gallery/layout";
import { DatabaseModel } from "../../src/database/model";
import { DatabaseReplica } from "../../src/database/model/replica";
import { readDatabasePage } from "../../src/database/model/selection";
import { useSavedViews } from "../../src/database/savedViews";
import { makeLayout } from "../../src/database/table/window";
import { type DatabaseViewInfo, type MobileDatabaseFrame } from "../../src/reuse/database";
import { catalog, fixture as downloadFixture, generation, hash, page, space } from "../downloads/fixtures";
import { documentBytes } from "../document/read/fixture";
import { testIdentity } from "../storage/storage.corpus";
import { amount, at, device, fakeProjection, follow, property, row, selection } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const ui = vi.hoisted(() => ({
  openModel: vi.fn<() => Promise<DatabaseModel>>(),
  readCredential: vi.fn(),
  writeCredential: vi.fn(),
  readAsset: vi.fn(),
  readDocument: vi.fn(),
  removed: vi.fn(),
  getSnapshot: () => ready,
  queue: vi.fn(),
  getSize: vi.fn(),
  images: vi.fn(),
  tab: vi.fn(),
  picker: vi.fn(),
  more: vi.fn(),
  newRow: vi.fn(),
  settings: vi.fn(),
  resizePicker: vi.fn(),
  press: vi.fn(),
  menu: vi.fn(),
  resize: vi.fn(),
  list: vi.fn(),
  scrollToOffset: vi.fn(),
  scrollToIndex: vi.fn(),
  table: vi.fn(() => null),
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("../../src/sync/native", () => ({ openAccountDatabaseModel: ui.openModel, nativePageId: () => "b3bc723b-247e-49ef-a37e-497cdf5efc94" }));
vi.mock("../../modules/connection-keychain", () => ({ connectionKeychain: ui }));
vi.mock("../../src/downloads/context", async (original) => ({
  ...(await original<typeof import("../../src/downloads/context")>()),
  useDownloadQueue: () => ui.queue() ?? ui,
}));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/database");
  return { useAccountPreferences: () => ({}), useAccountPresentation: () => ({ scheme: "light", locale: "en", dateOrder: "dmy", t: tIn.bind(null, "en") }) };
});
vi.mock("../../src/forms/admin/FormControls", () => ({ FormControls: () => null }));
vi.mock("../../src/database/schema/PropertySettings", () => ({ canEditProperties: () => false, PropertySettings: () => null }));
vi.mock("../../src/database/view-config/ViewControls", () => ({
  ViewControls: (props: object) => {
    ui.settings(props);
    return null;
  },
}));
vi.mock("../../src/database/table/TableView", () => ({ TableView: ui.table }));
vi.mock("../../src/database/list/ListView", () => ({ ListView: () => null }));
vi.mock("../../src/database/calendar/CalendarView", () => ({ CalendarView: () => null }));
vi.mock("../../src/database/timeline/TimelineView", () => ({ TimelineView: () => null }));
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: () => null }));
vi.mock("../../modules/popover", () => ({
  NativeMenuButton: (props: { symbol: string; label: string }) => {
    if (props.symbol === "chevron.down") ui.picker(props);
    if (props.label === "More") ui.more(props);
    if (props.label === "New row") ui.newRow(props);
    return null;
  },
  NativeSegmented: (props: object) => {
    ui.tab(props);
    return null;
  },
  NativePopoverAnchor: (props: { children: ReactNode }) => {
    ui.menu(props);
    return props.children;
  },
}));
vi.mock("react-native", () => ({
  StyleSheet: { create: (rules: object) => rules, hairlineWidth: 1 },
  useWindowDimensions: () => ({ fontScale: 1 }),
  View: ({ children, onLayout, style }: { children: ReactNode; onLayout?: () => void; style?: { flex?: number; flexWrap?: string } }) => {
    if (onLayout && style?.flex === 1) ui.resize(onLayout);
    if (onLayout && style?.flexWrap === "wrap") ui.resizePicker(onLayout);
    return children;
  },
  Text: () => null,
  Image: Object.assign(
    (props: object) => {
      useEffect(
        () => () => {
          ui.removed(props);
        },
        [],
      );
      ui.images(props);
      return null;
    },
    { getSize: ui.getSize },
  ),
  Pressable: (props: { children: ReactNode; accessibilityLabel?: string }) => {
    if (props.accessibilityLabel === "New row") ui.newRow(props);
    ui.press(props);
    return props.children;
  },
  FlatList: ({
    ref,
    data,
    renderItem,
    ...events
  }: {
    ref: Ref<{ scrollToIndex: typeof ui.scrollToIndex }>;
    data: GalleryLine[];
    renderItem: (args: { item: GalleryLine; index: number }) => ReactNode;
    [name: string]: unknown;
  }) => {
    useImperativeHandle(ref, () => ({ scrollToIndex: ui.scrollToIndex, scrollToOffset: ui.scrollToOffset }));
    ui.list({ data, ...events });
    ui.press.mockClear();
    ui.menu.mockClear();
    return data.map((item, index) => <Fragment key={index}>{renderItem({ item, index })}</Fragment>);
  },
}));

const ready = {
  catalog: new Map(["Algebra", "Reading", "Writing"].map((id) => [id, page(id)])),
  pages: new Map(["Algebra", "Reading", "Writing"].map((id) => [id, { readiness: { status: "ready" } }])),
};
const list = () => ui.list.mock.lastCall![0];
const resizePicker = (width: number) => act(async () => ui.resizePicker.mock.lastCall![0]({ nativeEvent: { layout: { width } } }));
const resize = (width: number) => act(async () => ui.resize.mock.lastCall?.[0]({ nativeEvent: { layout: { width } } }));
const visible = (first: number, last: number) =>
  list().onViewableItemsChanged({ viewableItems: Array.from({ length: last - first + 1 }, (_, i) => ({ index: first + i, item: list().data[first + i] })) });
const identity: AccountIdentity = { issuer: testIdentity.canonicalOrigin, userId: testIdentity.accountId, instanceId: testIdentity.instanceId };
const attachment = "01234567-89ab-cdef-0123-456789abcdef";
const cover = "/api/attachments/" + attachment;
const gallery: DatabaseViewInfo = {
  id: "cards",
  name: "Courses",
  type: "gallery",
  position: 1,
  config: {
    cardSize: "large",
    showPreview: true,
    columns: [{ propertyId: "private", hidden: true }, { propertyId: "topic" }, { propertyId: "amount" }],
    filters: [{ propertyId: "amount", operator: "gte", value: 1 }],
    sorts: [{ propertyId: "amount", direction: "desc" }],
    groupBy: "topic",
    collapsedGroups: ["later"],
    groupOrder: ["now", "later"],
  },
};
const topic = property("topic", "select", "Topic", {
  options: [
    { id: "later", name: "Later", color: "gray" },
    { id: "now", name: "Now", color: "blue" },
  ],
});
const book = row("Algebra", "Reading", { topic: "now", amount: 3, private: "Secret" });
const frames: MobileDatabaseFrame[] = [
  {
    type: "schema",
    ...selection,
    role: "viewer",
    database: { title: "Learning hub", icon: null, locked: false },
    properties: [property("title", "title"), amount, topic, property("private", "text"), property("blank", "text")],
  },
  { type: "view", view: gallery },
  { type: "view", view: { type: "table", id: "index", name: "Index", position: 0, config: {} } },
  row("Reading", null, { topic: "now", amount: 1 }),
  { ...book, row: { ...book.row, cover, coverPosition: 75, icon: "📐" } },
  row("Writing", "Algebra", { topic: "later", amount: 4 }),
  row("Excluded", "Writing", { topic: "now", amount: 0 }),
];

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  ui.getSize.mockReset();
  ui.readDocument.mockReset();
  ui.readAsset.mockReset();
  ui.queue.mockReset();
  ui.scrollToIndex.mockReset();
  ui.scrollToOffset.mockReset();
});

function mount(rowTypes: string[] = []) {
  const doc = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
  const { createRoot } = requireWeb("react-dom/client") as { createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void } };
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: doc,
    addEventListener() {},
  });
  cleanups.push(() => act(async () => root.unmount()));
  const openRow = vi.fn();
  const inspectRow = vi.fn();
  function Page() {
    const [saved, select] = useSavedViews(identity);
    return (
      <DatabasePage
        {...selection}
        title="Learning hub"
        online={false}
        viewCommands
        rowTypes={rowTypes}
        weekStartsOn={1}
        identity={identity}
        openRow={openRow}
        inspectRow={inspectRow}
        canEditRow={() => false}
        send={vi.fn()}
        viewId={saved[selection.databaseId]}
        selectView={(id) => select((prev) => ({ ...prev, [selection.databaseId]: id }))}
      />
    );
  }
  return { show: (node: ReactNode = <Page />) => act(async () => root.render(node)), openRow, inspectRow };
}

it("reopens the selected gallery from SQLite offline, respects folds, sorting, filters, visible properties and viewer permissions", async () => {
  const server = fakeProjection(frames);
  const d = await device({
    ...server.transport,
    async page(...args) {
      const result = await server.transport.page(...args);
      return readDatabasePage({ ...result, cursor: { ...result.cursor, position: "p." + "a".repeat(22) + ".1." + "b".repeat(43) } });
    },
  });
  cleanups.push(d.close);
  expect(await follow(d.model)).toBe("current");
  await d.replica.close();
  const replica = await d.manager.open(testIdentity);
  cleanups.push(() => replica.close());
  const page = vi.fn().mockRejectedValue(new Error("offline"));
  const model = new DatabaseModel(replica, {
    accountId: identity.userId,
    transport: { ...server.transport, page, supportsViews: () => true },
    sync: d.sync,
    now: () => at,
  });
  ui.openModel.mockResolvedValue(model);
  ui.readCredential.mockResolvedValue(JSON.stringify({ [selection.databaseId]: gallery.id }));
  ui.readAsset.mockResolvedValue("/verified/course");
  ui.getSize.mockResolvedValue({ width: 800, height: 800 });
  const app = mount();
  await app.show();
  await vi.waitFor(() => expect(ui.resize).toHaveBeenCalled());
  expect(ui.readCredential).toHaveBeenCalledWith("database-views:" + accountKey(identity));
  await resizePicker(140);
  expect(ui.picker.mock.lastCall![0].title).toBe("Courses");
  expect(JSON.parse(ui.picker.mock.lastCall![0].menu)).toMatchObject([{ id: "index" }, { id: "cards", symbol: "checkmark" }]);
  expect(ui.more).not.toHaveBeenCalled();
  expect(ui.settings).not.toHaveBeenCalled();
  expect(ui.newRow.mock.lastCall![0]).toMatchObject({ disabled: true, onPress: undefined });
  await resizePicker(440);
  expect(ui.tab.mock.lastCall?.[0].selected).toBe("cards");
  expect(JSON.parse(ui.tab.mock.lastCall?.[0].items)).toEqual([
    { id: "index", title: "Index" },
    { id: "cards", title: "Courses" },
  ]);
  await act(async () => ui.resize.mock.lastCall?.[0]({ nativeEvent: { layout: { width: 670 } } }));
  expect(ui.readDocument).not.toHaveBeenCalled();
  expect(ui.readAsset).not.toHaveBeenCalled();
  await act(async () => visible(0, 1));
  expect(ui.readDocument).toHaveBeenCalledExactlyOnceWith("Reading");
  const cards = ui.press.mock.calls.map(([props]) => props).filter(({ accessibilityLabel }) => accessibilityLabel?.startsWith("Open "));
  expect(cards.map((props) => props.accessibilityLabel)).toEqual(["Open Algebra, Topic, Now, Amount, 3", "Open Reading, Topic, Now, Amount, 1"]);
  expect(ui.readAsset).toHaveBeenCalledExactlyOnceWith("Algebra", attachment);
  expect(ui.images.mock.lastCall?.[0].source.uri).toBe("file:///verified/course");
  expect(ui.images.mock.lastCall?.[0].style[1].top).toBeLessThan(0);
  cards[0].onPress();
  expect(app.openRow).toHaveBeenCalledWith("Algebra");
  const menu = ui.menu.mock.calls[0]![0];
  expect(JSON.parse(menu.menu)).toContainEqual(expect.objectContaining({ id: "below", disabled: true }));
  menu.onMenuAction({ nativeEvent: { id: "inspect" } });
  expect(app.inspectRow).toHaveBeenCalledWith("Algebra");
  const folded = ui.press.mock.calls.find(([props]) => props.accessibilityState?.expanded === false)![0];
  await act(async () => folded.onPress());
  await vi.waitFor(() => expect(ui.press.mock.calls.some(([props]) => props.accessibilityLabel?.startsWith("Open Writing"))).toBe(true));
  await act(async () => ui.tab.mock.lastCall?.[0].onSelect({ nativeEvent: { id: "index" } }));
  await vi.waitFor(() => expect(ui.table).toHaveBeenCalled());
  expect(ui.writeCredential).toHaveBeenLastCalledWith("database-views:" + accountKey(identity), JSON.stringify({ [selection.databaseId]: "index" }));
  expect(page).not.toHaveBeenCalled();
});

it.each(["document", "notebook"])("opens a new %s from the gallery toolbar offline", async (type) => {
  const projection = fakeProjection(frames.map((frame) => (frame.type === "schema" ? { ...frame, role: "editor" } : frame)));
  const d = await device(projection.transport);
  cleanups.push(d.close);
  await follow(d.model);
  ui.openModel.mockResolvedValue(d.model);
  ui.readCredential.mockResolvedValue(JSON.stringify({ [selection.databaseId]: gallery.id }));
  const app = mount(type === "document" ? [] : [type]);
  await app.show();
  await vi.waitFor(() => expect(ui.resize).toHaveBeenCalled());
  const create = ui.newRow.mock.lastCall![0];
  await act(async () => {
    if (type === "document") create.onPress();
    else create.onMenuAction({ nativeEvent: { id: type } });
  });
  await vi.waitFor(() => expect(app.openRow).toHaveBeenCalledOnce());
  expect(app.inspectRow).not.toHaveBeenCalled();
  const view = d.model.openView(selection, { viewId: gallery.id });
  try {
    expect((await view.readRow(app.openRow.mock.lastCall![0]))?.row.pageType).toBe(type);
  } finally {
    view.close();
  }
});

it("creates in the chosen group offline and never reads a cover when previews are off", async () => {
  const projection = fakeProjection(
    frames.map((frame) => {
      if (frame.type === "schema") return { ...frame, role: "editor" };
      if (frame.type === "view" && frame.view.id === gallery.id)
        return { type: "view", view: { ...gallery, config: { ...gallery.config, showPreview: false, filters: [] } } };
      return frame;
    }),
  );
  const d = await device({ ...projection.transport, supportsViews: () => true });
  cleanups.push(d.close);
  await follow(d.model);
  ui.openModel.mockResolvedValue(d.model);
  ui.readCredential.mockResolvedValue(JSON.stringify({ [selection.databaseId]: gallery.id }));
  const app = mount();
  await app.show();
  await vi.waitFor(() => expect(ui.resize).toHaveBeenCalled());
  await act(async () => ui.resize.mock.lastCall?.[0]({ nativeEvent: { layout: { width: 340 } } }));
  expect(JSON.parse(ui.picker.mock.lastCall![0].menu).at(-1)).toMatchObject({ id: "add-view", disabled: false });
  const more = ui.more.mock.lastCall![0];
  expect(JSON.parse(more.menu)).toContainEqual(expect.objectContaining({ id: "settings" }));
  await act(async () => more.onMenuAction({ nativeEvent: { id: "settings" } }));
  expect(ui.settings.mock.lastCall![0]).toMatchObject({ open: "menu", info: { view: { type: "gallery" } } });
  await act(async () => ui.settings.mock.lastCall![0].onClose());
  await act(async () => visible(0, 2));
  expect(ui.readDocument).not.toHaveBeenCalled();
  expect(ui.readAsset).not.toHaveBeenCalled();
  const add = ui.press.mock.calls.find(([props]) => props.accessibilityLabel === "New page")![0];
  await act(async () => add.onPress());
  await vi.waitFor(() => expect(app.openRow).toHaveBeenCalledOnce());
  const view = d.model.openView(selection, { viewId: gallery.id });
  try {
    expect((await view.readRow(app.openRow.mock.lastCall?.[0]))?.row.values.topic).toBe("now");
  } finally {
    view.close();
  }
});

// VirtualizedList without getItemLayout can only scroll to the measured tail.
// Width changes reuse the old metrics until the next native layout pass.
function constrainedList() {
  let heights: number[] = [];
  let offset = 0;
  const top = (index: number) => galleryGap + heights.slice(0, index).reduce((a, b) => a + b, 0);
  const height = () => top(heights.length) + galleryGap;
  const scroll = (y: number) => {
    offset = Math.max(0, Math.min(y, height() - 600));
  };
  ui.scrollToOffset.mockImplementation(({ offset }) => scroll(offset));
  ui.scrollToIndex.mockImplementation(({ index }) => {
    if (index >= heights.length) {
      list().onScrollToIndexFailed({
        index,
        averageItemLength: (height() - 2 * galleryGap) / heights.length,
        highestMeasuredFrameIndex: heights.length - 1,
      });
    } else scroll(top(index));
  });
  const first = () => heights.findIndex((_, i) => top(i + 1) > offset);
  const report = () => {
    const next = heights.findIndex((_, i) => top(i) >= offset + 600);
    visible(first(), (next < 0 ? heights.length : next) - 1);
  };
  return {
    first,
    top,
    scroll,
    report,
    offset: () => offset,
    canExtend: () => offset + 3 * 600 >= height(),
    measure(count: number, varied = false) {
      heights = (list().data as GalleryLine[]).slice(0, count).map((line, i) => (line.header ? 44 : varied ? 69 + (i % 5) * 11 : 69));
      scroll(offset);
      list().onContentSizeChange?.(320, height());
    },
  };
}

async function courses(grouped = false) {
  const view = { ...gallery, config: { showPreview: false, ...(grouped && { groupBy: "topic", groupOrder: ["now", "later"] }) } };
  const projection = fakeProjection([
    frames[0]!,
    { type: "view", view },
    { type: "view", view: { ...view, id: "another", name: "Another", position: 2 } },
    ...Array.from({ length: 90 }, (_, i) => row("Course " + i, i ? "Course " + (i - 1) : null, grouped ? { topic: i < 30 ? "now" : "later" } : {})),
  ]);
  const d = await device(projection.transport);
  cleanups.push(d.close);
  await follow(d.model);
  ui.openModel.mockResolvedValue(d.model);
  ui.readCredential.mockResolvedValue(null);
  const app = mount();
  await app.show();
  await vi.waitFor(() => expect(ui.resize).toHaveBeenCalled());
  await resize(670);
  const native = constrainedList();
  native.measure(32, grouped);
  native.scroll(native.top(grouped ? 22 : 20));
  await act(async () => native.report());
  await vi.waitFor(() => expect(shown()).toContain("Open Course 60"));
  expect(shown()).not.toContain("Open Course 0");
  return {
    ...native,
    async filterAll(empty: boolean) {
      projection.nextFrames([{ type: "view", view: { ...view, config: { ...view.config, filters: empty ? gallery.config.filters : [] } } }]);
      await act(async () => {
        await d.model.refresh(selection);
      });
      await vi.waitFor(() => expect(list().data).toHaveLength(empty ? 0 : 90));
    },
  };
}

const shown = () => ui.press.mock.calls.map(([props]) => props.accessibilityLabel?.split(",")[0]);
it.each([false, true])("restores Course 60 as measured lines arrive and on reverse resize (grouped and varied heights: %s)", async (grouped) => {
  const native = await courses(grouped);
  await resize(320);
  if (!grouped) {
    expect(ui.scrollToOffset).toHaveBeenCalledWith({ offset: 4140, animated: false });
    expect(native.offset()).toBe(1494);
    expect(native.first()).toBe(21);
  }
  await act(async () => native.report());
  for (const count of [40, 50, 60, 70, 80]) {
    // With windowSize=5 the next batch must be reachable within two
    // screens of overscan. A stalled offset must not unlock the whole tail.
    if (!native.canExtend()) break;
    await act(async () => {
      native.measure(count, grouped);
      native.report();
    });
  }
  expect(native.first()).toBe(grouped ? 62 : 60);
  await vi.waitFor(() => expect(shown()).toContain("Open Course 60"));
  expect(shown()).not.toContain("Open Course 21");
  await resize(670);
  await act(async () => {
    native.measure(32, grouped);
    native.report();
  });
  expect(native.first()).toBe(grouped ? 22 : 20);
  expect(shown()).toContain("Open Course 60");
  const calls = ui.scrollToIndex.mock.calls.length;
  await act(async () => {
    native.report();
    native.measure(32, true);
  });
  expect(ui.scrollToIndex).toHaveBeenCalledTimes(calls);
});

it("yields to a drag during restoration and uses the user's new slot for the next resize", async () => {
  const native = await courses();
  await resize(320);
  await act(async () => native.report());
  const calls = ui.scrollToIndex.mock.calls.length;
  await act(async () => {
    native.report();
    list().onScrollBeginDrag();
    native.scroll(native.top(6));
    native.report();
    native.measure(55);
  });
  expect(ui.scrollToIndex).toHaveBeenCalledTimes(calls);
  await vi.waitFor(() => expect(shown()).toContain("Open Course 6"));
  await resize(670);
  expect(native.first()).toBe(2);
});

it("drops a pending restore when the gallery empties or a different gallery opens", async () => {
  const native = await courses();
  await resize(320);
  await act(async () => native.report());
  const calls = ui.scrollToIndex.mock.calls.length;
  await native.filterAll(true);
  await native.filterAll(false);
  await act(async () => native.measure(90));
  expect(ui.scrollToIndex).toHaveBeenCalledTimes(calls);
  native.scroll(native.top(60));
  await act(async () => native.report());
  await vi.waitFor(() => expect(shown()).toContain("Open Course 60"));
  await resize(670);
  expect(ui.scrollToIndex).toHaveBeenLastCalledWith({ index: 20, animated: false });
  await resizePicker(440);
  await act(async () => ui.tab.mock.lastCall?.[0].onSelect({ nativeEvent: { id: "another" } }));
  await vi.waitFor(() => expect(ui.tab.mock.lastCall?.[0].selected).toBe("another"));
  await act(async () => native.measure(30));
  await vi.waitFor(() => expect(shown()).toContain("Open Course 0"));
  expect(ui.scrollToIndex).toHaveBeenCalledTimes(calls + 1);
});

it("uses the first local image in a downloaded row document, without looking through an explicit cover", async () => {
  const app = mount();
  const body = documentBytes({
    type: "doc",
    content: [
      { type: "paragraph" },
      { type: "blockquote", content: [{ type: "image", attrs: { src: "/api/attachments/png-1" } }] },
      { type: "image", attrs: { src: cover } },
    ],
  });
  ui.readDocument.mockResolvedValue({ version: "7", body });
  ui.readAsset.mockResolvedValue("/verified/first.png");
  ui.getSize.mockResolvedValue({ width: 800, height: 600 });
  await app.show(<GalleryPreview row={book.row} width={160} />);
  expect(ui.readDocument).toHaveBeenCalledExactlyOnceWith("Algebra");
  expect(ui.readAsset).toHaveBeenCalledExactlyOnceWith("Algebra", "png-1");
  expect(ui.images.mock.lastCall?.[0].source.uri).toBe("file:///verified/first.png");
  ui.readAsset.mockResolvedValue(null);
  for (const value of [cover, "gradient:ocean", "https://external.test/cover"]) {
    await app.show(<GalleryPreview row={{ ...book.row, cover: value }} width={160} />);
  }
  expect(ui.readDocument).toHaveBeenCalledTimes(1);
  expect(ui.readAsset).toHaveBeenLastCalledWith("Algebra", attachment);
});

it("uses the queue's verified offline file, never records a visit and drops it on revocation", async () => {
  const root = makeTestTempDir("nibloft-gallery-");
  cleanups.push(() => removeTestTempDir(root));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const f = await downloadFixture(root);
  cleanups.push(f.close);
  const bytes = documentBytes({ type: "doc", content: [{ type: "image", attrs: { src: cover } }] });
  f.wire.bodies.get("document")!.fetch = vi.fn(async () => ({ version: "1", bytes, dependencies: [], requiredAssets: [attachment] }));
  f.wire.manifest = vi.fn(async () => [{ id: attachment, hash: hash(png), size: png.length, reason: null }]);
  f.wire.chunk = vi.fn(async () => ({ bytes: png, restart: false }));
  // As in the app, the child page is authorized solely by its database projection.
  await catalog(f.replica, [space(), { ...page(selection.databaseId), kind: "database" }]);
  const projection = fakeProjection([frames[0]!, row("Algebra", null, {})]);
  projection.generation(generation);
  const database = new DatabaseReplica(f.replica, { ...projection.transport, session: async () => "session" });
  await database.follow(selection);
  expect(await database.refresh(selection)).toBe("current");
  await f.queue.pin({ kind: "page", id: "Algebra" }, true);
  await f.queue.settled();
  f.network("offline");
  await f.queue.settled();
  const path = await f.queue.readAsset("Algebra", attachment);
  expect(path).toBeTruthy();
  const visit = vi.spyOn(f.queue, "recordOpen");
  vi.clearAllMocks();
  ui.queue.mockReturnValue(f.queue);
  ui.getSize.mockResolvedValue({ width: 1, height: 1 });
  const app = mount();
  await app.show(<GalleryPreview row={book.row} width={160} />);
  await vi.waitFor(() => expect(ui.images.mock.lastCall?.[0].source.uri).toBe("file://" + path));
  await act(async () => {
    await database.unfollow(selection);
    await f.queue.settled();
  });
  expect(ui.removed).toHaveBeenCalledOnce();
  expect(await f.queue.readDocument("Algebra")).toBeNull();
  expect(await f.queue.readAsset("Algebra", attachment)).toBeNull();
  expect(visit).not.toHaveBeenCalled();
  expect(f.wire.bodies.get("document")!.fetch).not.toHaveBeenCalled();
  expect(f.wire.manifest).not.toHaveBeenCalled();
  expect(f.wire.chunk).not.toHaveBeenCalled();
});

it("keeps unavailable, ungranted, external and malformed content out of native images", async () => {
  const app = mount();
  const preview = (key: string) => <GalleryPreview key={key} row={book.row} width={160} />;
  await app.show(<GalleryPreview row={{ ...book.row, pageType: "notebook" }} width={160} />);
  await app.show(<GalleryPreview row={book.row} width={160} visible={false} />);
  expect(ui.readDocument).not.toHaveBeenCalled();
  ui.readDocument.mockResolvedValueOnce(null).mockResolvedValueOnce({ version: "1", body: Uint8Array.of(255) });
  await app.show(preview("missing"));
  await app.show(preview("corrupt"));
  for (const src of ["https://example.test" + cover, "file:///private", "//host" + cover, "data:image/png;base64,abc", cover]) {
    const body = documentBytes({ type: "doc", content: [{ type: "image", attrs: { src } }] });
    ui.readDocument.mockResolvedValueOnce({ version: "1", body });
    ui.readAsset.mockResolvedValue(null);
    await app.show(preview(src));
  }
  expect(ui.readAsset).toHaveBeenCalledExactlyOnceWith("Algebra", attachment);
  expect(ui.getSize).not.toHaveBeenCalled();
  expect(ui.images).not.toHaveBeenCalled();
});

it("discards a late image size when the row loses its grant, even if its status was ready", async () => {
  const app = mount();
  const preview = () => <GalleryPreview row={book.row} width={160} />;
  let finish!: () => void;
  ui.readDocument.mockResolvedValue({ version: "1", body: documentBytes() });
  ui.readAsset.mockResolvedValueOnce("/verified/old").mockResolvedValue(null);
  ui.getSize.mockReturnValue(
    new Promise((resolve) => {
      finish = () => resolve({ width: 2, height: 2 });
    }),
  );
  await app.show(preview());
  expect(ui.getSize).toHaveBeenCalledOnce();
  ready.catalog.set("Algebra", page("Algebra"));
  await app.show(preview());
  await act(async () => finish());
  expect(ui.readAsset).toHaveBeenCalledTimes(2);
  expect(ui.images).not.toHaveBeenCalled();
});

it("never resolves an old account's late embedded image against the replacement queue", async () => {
  const app = mount();
  const preview = () => <GalleryPreview row={book.row} width={160} />;
  let finish!: () => void;
  ui.readDocument.mockReturnValue(
    new Promise((resolve) => {
      finish = () => resolve({ version: "1", body: documentBytes() });
    }),
  );
  await app.show(preview());
  const other = { getSnapshot: ui.getSnapshot, readDocument: vi.fn().mockResolvedValue(null), readAsset: vi.fn() };
  ui.queue.mockReturnValue(other);
  await app.show(preview());
  await act(async () => finish());
  expect(other.readDocument).toHaveBeenCalledWith("Algebra");
  expect(other.readAsset).not.toHaveBeenCalled();
  expect(ui.readAsset).not.toHaveBeenCalled();
  expect(ui.images).not.toHaveBeenCalled();
});

it("ignores a late cover after the download queue switches accounts with the same row and attachment IDs", async () => {
  const app = mount();
  const preview = () => <GalleryPreview row={{ ...book.row, cover }} width={160} />;
  let finish!: (path: string) => void;
  ui.readAsset.mockReturnValueOnce(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  await app.show(preview());
  const other = { getSnapshot: ui.getSnapshot, readAsset: vi.fn().mockResolvedValue(null) };
  ui.queue.mockReturnValueOnce(other);
  await app.show(preview());
  await act(async () => finish("/private/old-account"));
  expect(other.readAsset).toHaveBeenCalledWith("Algebra", attachment);
  expect(ui.getSize).not.toHaveBeenCalled();
  expect(ui.images).not.toHaveBeenCalled();
});

it("limits previews to local gradients or attachment IDs and centers the requested crop, falling back to row symbols", () => {
  expect(galleryCover("gradient:ocean").gradient).toMatch(/^linear-gradient/);
  expect(galleryCover(cover)).toEqual({ attachment });
  for (const value of ["https://example.test/cover", "file:///private", cover + "?url=https://example.test", "gradient:constructor", null])
    expect(galleryCover(value)).toEqual({});
  expect(galleryIcon({ icon: "📗", pageType: "document" })).toEqual({ emoji: "📗" });
  expect(galleryIcon({ icon: "📗", pageType: "notebook" })).toEqual({ symbol: "book.closed" });
  expect(galleryIcon({ icon: "custom:unavailable", pageType: "document" })).toEqual({ symbol: "doc.text" });
  expect(coverFrame(160, { width: 400, height: 400 }, 75)).toEqual({ width: 160, height: 160, left: 0, top: -52.5 });
  expect(coverFrame(160, { width: 400, height: 100 }, 100)).toEqual({ width: 360, height: 90, left: -100, top: 0 });
});

it("fits the measured split pane, optional preview and Dynamic Type, with bounded reads even for a large group", () => {
  for (const [cardSize, count] of [
    ["small", 6],
    ["medium", 5],
    ["large", 3],
  ] as const) {
    const { cardWidth, columns, previewHeight } = galleryGrid(1024, 1, { cardSize });
    expect(columns).toBe(count);
    expect(columns * cardWidth + galleryGap * (columns - 1) + 2 * galleryInset).toBeCloseTo(1024);
    expect(previewHeight / cardWidth).toBeCloseTo(9 / 16);
  }
  expect(galleryGrid(270, 1, { cardSize: "large", showPreview: false })).toEqual({ columns: 1, cardWidth: 270 - 2 * galleryInset, previewHeight: 0 });
  expect(galleryGrid(670, 2, {}).columns).toBe(1);
  const groups = [
    { key: "now", label: "Now", count: 10000 },
    { key: "later", label: "Later", count: 20 },
  ];
  const layout = makeLayout({ count: 10020, view: gallery, groups, summaries: {} }, new Map());
  const lines = galleryLines(layout, 4, true, true);
  expect(lines.at(-2)).toMatchObject({ start: 10001, end: 10001, add: true, group: "now" });
  expect(lines.at(-1)?.header).toMatchObject({ kind: "group", folded: true });
  const range = galleryRange(lines, 2100, 2103);
  expect(layout.reads(range)).toEqual([{ index: 8381, offset: 8380, limit: 48, group: "now" }]);
  expect(galleryLines(layout, 3, false, true).some((line) => line.add)).toBe(false);
  const empty = makeLayout({ count: 0, view: gallery, groups: [], summaries: {} }, new Map());
  expect(galleryLines(empty, 1, true, false)).toEqual([{ start: 0, end: 0, add: true }]);
  expect(galleryLines(empty, 1, false, false)).toEqual([]);
});
