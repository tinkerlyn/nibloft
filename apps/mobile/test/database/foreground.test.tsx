import { createRequire } from "node:module";
import { act, useId, useLayoutEffect, type ReactNode } from "react";
import { expect, it, onTestFinished, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { DatabasePage } from "../../src/database/DatabasePage";
import { DatabaseRowPage } from "../../src/database/DatabaseRowPage";
import type { DatabaseTransport } from "../../src/database/model";
import { liveTiming } from "../../src/database/model/live";
import { DownloadQueue } from "../../src/downloads/queue";
import { HomeView, type HomeViewProps } from "../../src/home/HomeView";
import { DatabaseRowsWidget, UpcomingWidget } from "../../src/home/widgets";
import type { MobileDatabaseFrame } from "../../src/reuse/database";
import { emptyTree } from "../../src/sidebar/model";
import { markReset } from "../../src/sync/catalog";
import { page, space } from "../downloads/fixtures";
import { at, device, fakeProjection, follow, property, row, selection, session, target } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

type Node = {
  children?: ReactNode;
  accessibilityRole?: string;
  accessibilityLabel?: string;
  disabled?: boolean;
  onPress?: () => void;
  prop?: { id: string };
  value?: unknown;
  onEdit?: () => void;
  fill?: boolean;
  scroll?: unknown;
  /** Of the grid. */
  source?: { count: number };
  groupFold?: (key: string, folded: boolean) => void;
};
const ui = vi.hoisted(() => ({
  queue: undefined as DownloadQueue | undefined,
  open: vi.fn(),
  request: vi.fn(),
  nodes: new Map<string, Node>(),
  editable: vi.fn((_pageId: string, _pages: unknown) => false),
}));
function record(props: Node) {
  const id = useId();
  useLayoutEffect(() => {
    ui.nodes.set(id, props);
    return () => {
      ui.nodes.delete(id);
    };
  }, [id, props]);
  return null;
}
function container({ children }: Node) {
  return children;
}
function scroller({ children, style }: Node & { style?: unknown }) {
  record({ scroll: style });
  return children;
}

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Pressable: record,
  Text: record,
  View: container,
  ScrollView: scroller,
  Keyboard: { addListener: () => ({ remove() {} }), dismiss() {} },
  StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5, absoluteFill: {} },
  AppState: { addEventListener: () => ({ remove() {} }) },
  Platform: { select: () => "Menlo" },
  useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: () => null, NativeDiscussionViewport: () => null }));
vi.mock("../../modules/popover", () => ({ NativeMenuButton: () => null, NativeSegmented: () => null }));
vi.mock("../../src/discussion/DiscussionPanel", () => ({ DiscussionPanel: () => null }));
vi.mock("../../src/database/page/BacklinksSection", () => ({ BacklinksSection: () => null }));
vi.mock("../../src/database/page/FilesSection", () => ({ FilesSection: () => null }));
vi.mock("../../src/database/files/useFileCells", () => ({ usePageFilesSupported: () => false }));
vi.mock("../../src/database/page/ItemCover", () => ({ ItemCover: () => null }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPreferences: () => ({}),
  useAccountPresentation: () => ({
    // A message with a date shows it, to tell which day a notice names.
    t: (key: string, values?: { date?: string }) => (values?.date ? key + " " + values.date : key),
    locale: "en",
    scheme: "light",
    dateOrder: null,
  }),
}));
vi.mock("../../src/sync/native", () => ({ openAccountDatabaseModel: ui.open, nativePageId: vi.fn() }));
vi.mock("../../src/downloads/context", async (original) => ({
  ...(await original<typeof import("../../src/downloads/context")>()),
  useDownloadQueue: () => ui.queue,
}));
vi.mock("../../src/connection/runtime", () => ({
  connection: { forAccount: () => ({ request: ui.request }), pinAccount: async () => ({ request: ui.request }) },
}));
vi.mock("../../src/shell/context", () => ({ useShell: () => ({ open: vi.fn() }) }));
vi.mock("../../src/tasks/TasksView", () => ({}));
vi.mock("../../src/document/read/blocks", () => ({}));
vi.mock("../../src/document/read/usePageImages", () => ({ usePageImages: vi.fn(), useCardPreviews: vi.fn() }));
vi.mock("../../src/document/read/Prose", async () => ({ ReaderContext: (await import("react")).createContext(null) }));
vi.mock("../../src/document/read/DocumentReader", () => ({
  DocumentReader: ({ fill }: { fill?: boolean }) => record({ children: "reader", fill }),
  useDocumentEditable: ui.editable,
  rowFrame: () => undefined,
}));
vi.mock("../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => undefined }));
vi.mock("../../src/plugins/fallback/PluginPage", () => ({}));
vi.mock("../../src/database/cells", () => ({ Cell: record, CellEditor: record }));
vi.mock("../../src/database/schema/PropertySettings", () => ({ canEditProperties: () => false, PropertySettings: () => null }));
vi.mock("../../src/database/view-config/ViewControls", () => ({}));
vi.mock("../../src/forms/admin/FormControls", () => ({}));
vi.mock("../../src/database/table/TableView", () => ({ TableView: (props: Pick<Node, "source" | "groupFold">) => record({ children: "grid", ...props }) }));
vi.mock("../../src/database/list/ListView", () => ({}));
vi.mock("../../src/database/gallery/GalleryView", () => ({}));
vi.mock("../../src/database/calendar/CalendarView", () => ({ CalendarView: () => null }));
vi.mock("../../src/database/timeline/TimelineView", () => ({ TimelineView: () => null }));

const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as { createRoot(container: unknown): { render(node: ReactNode): void; unmount(): void } };
const identity = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "owner" };
const database = { ...page(selection.databaseId), kind: "database" as const };
const sharedRow = { ...page("one"), kind: "row" as const, parentId: database.id, pageType: "document" };
const single = { ...selection, rowId: "one" };
const nodes = () => [...ui.nodes.values()];
const button = (label: string) => nodes().find((node) => node.accessibilityLabel === label);
const has = (text: string) => nodes().some((node) => node.children === text);
const cell = (id: string) => nodes().find((node) => node.prop?.id === id);
const press = (label: string) => act(async () => button(label)!.onPress!());
const show = async (condition: () => unknown) => {
  await vi.waitFor(
    async () => {
      await act(async () => {
        await ui.queue?.settled();
      });
      expect(condition()).toBeTruthy();
    },
    { interval: 5, timeout: 3000 },
  );
};

async function mount(role: "viewer" | "editor" = "editor", shared = false) {
  ui.open.mockReset();
  ui.request.mockReset();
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
  const schema: MobileDatabaseFrame = {
    type: "schema",
    ...selection,
    role,
    properties: [property("title", "title"), property("done", "checkbox"), property("date", "date")],
  };
  const first = row("one", null, { done: false });
  const source = fakeProjection([schema, first, row("two", "one", {})]);
  const individual = fakeProjection([schema, first]);
  const pages = vi.fn<DatabaseTransport["page"]>((...args) => (args[0].rowId ? individual : source).transport.page(...args));
  const sessions = vi.fn(async () => session);
  const d = await device({ page: pages, session: sessions }, undefined, {
    catalog: shared ? [{ ...sharedRow, role }] : [space(), { ...database, role }, { ...database, id: target.databaseId, title: "other" }],
  });
  let network: "online" | "offline" = "online";
  const queue = new DownloadQueue(d.replica, {
    network: () => network,
    account: () => true,
    now: () => at,
    randomId: vi.fn(),
    freeBytes: async () => 10 * 1024 ** 3,
    digest: vi.fn(),
    wire: { bodies: new Map(), manifest: vi.fn(), chunk: vi.fn(), changes: vi.fn() },
  });
  ui.queue = queue;
  ui.open.mockResolvedValue(d.model);
  queue.wake();
  await queue.settled();
  onTestFinished(async () => {
    await act(async () => root.unmount());
    queue.stop();
    await queue.settled();
    ui.queue = undefined;
    vi.unstubAllGlobals();
    await d.close();
  });
  const send = vi.fn();
  const common = { identity, ...selection, online: true, weekStartsOn: 1, send } as const;
  const full = {
    ...common,
    ...single,
    held: [],
    canEdit: true,
    scoped: shared,
    offline: false,
    pages: new Map(shared ? [["one", sharedRow]] : []),
    renderSurface: vi.fn(),
  };
  const db = { ...common, title: "Test", openRow: vi.fn(), inspectRow: vi.fn(), selectView: vi.fn(), canEditRow: () => true };
  const render = (node: ReactNode) => act(async () => root.render(node));
  return {
    ...d,
    full,
    db,
    send,
    source,
    schema,
    individual,
    pages,
    sessions,
    render,
    queue,
    changeNetwork: (path: typeof network) =>
      act(async () => {
        network = path;
        queue.environmentChanged();
        await queue.settled();
      }),
  };
}

it("loads an open database on reconnect, reuses its cache and never pins it", async () => {
  const f = await mount();
  await f.changeNetwork("offline");
  await f.render(<DatabasePage {...f.db} />);
  await show(() => has("mobileDownloads.unavailableOffline"));
  expect(f.sessions).not.toHaveBeenCalled();
  await f.changeNetwork("online");
  await show(() => has("grid"));
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([selection]);
  await f.changeNetwork("offline");
  expect(has("grid")).toBe(true);
  await f.changeNetwork("online");
  await show(() => f.pages.mock.calls.length === 2);
  expect(f.queue.getSnapshot().pins).toEqual([]);
});

it.each(["automatic", "button"])("retries a failed database open by %s", async (retry) => {
  const f = await mount();
  f.pages.mockRejectedValueOnce(new Error("temporary fixture outage"));
  await f.render(<DatabasePage {...f.db} />);
  await show(() => has("mobileDatabase.loadFailed"));
  expect(button("surfaceSync.retry")).toBeTruthy();
  if (retry === "button") await press("surfaceSync.retry");
  await show(() => has("grid"));
  expect(f.pages).toHaveBeenCalledTimes(2);
});

it.each([true, false])("opens a cold row and keeps its edits offline (inspector %s)", async (inspector) => {
  const f = await mount();
  const pane = (online: boolean) =>
    inspector ? <DatabaseRowPage {...f.full} online={online} openFull={vi.fn()} /> : <DatabaseRowPage {...f.full} online={online} offline={!online} />;
  await f.render(pane(false));
  await show(() => has("mobileDownloads.unavailableOffline"));
  expect(f.sessions).not.toHaveBeenCalled();
  await f.render(pane(true));
  await show(() => cell("date")?.onEdit);
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([single, selection]);
  await f.render(pane(false));
  await act(async () => cell("done")!.onEdit!());
  await show(() => cell("done")?.value === true);
  expect(f.send).toHaveBeenCalledOnce();
  expect(f.queue.getSnapshot().pins).toEqual([]);
});

it("uses the subscribed parent cache offline, keeps a row refresh narrow and clears both copies on denial", async () => {
  const f = await mount();
  await follow(f.model);
  f.pages.mockClear();
  await f.render(<DatabaseRowPage {...f.full} online={false} offline />);
  await show(() => cell("date")?.onEdit);
  expect(has("reader")).toBe(true);
  f.individual.fault(() => {
    throw new ConnectionError("forbidden", { status: 403 });
  });
  await act(async () => f.model.loadForViewing(single, new AbortController(), f.queue.canReadProjection));
  await show(() => !cell("done"));
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([single]);
  expect(has("reader")).toBe(false);
});

it("keeps a shared viewer scoped, and refuses a changed session before projection traffic", async () => {
  const f = await mount("viewer", true);
  f.sessions.mockResolvedValueOnce("other");
  await f.render(<DatabaseRowPage {...f.full} />);
  await show(() => f.sessions.mock.calls.length === 1);
  expect(f.pages).not.toHaveBeenCalled();
  await f.render(<DatabaseRowPage {...f.full} online={false} />);
  await f.render(<DatabaseRowPage {...f.full} />);
  await show(() => cell("done"));
  expect(has("reader")).toBe(true);
  expect(cell("done")?.onEdit).toBeUndefined();
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([single]);
});

it("keeps local Home defaults for members and guest sharing without trying the browser creation route", async () => {
  const f = await mount();
  const home: HomeViewProps = {
    identity,
    guest: false,
    name: "Reader",
    catalogReady: true,
    loadFailed: false,
    offline: true,
    online: false,
    send: f.send,
    tasks: { available: false, supported: false },
    tree: { ...emptyTree, sidebar: { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null } },
  };
  await f.render(<HomeView {...home} />);
  expect(has("widget.recentEmpty")).toBe(true);
  await f.render(<HomeView {...home} online offline={false} />);
  expect(has("widget.recentEmpty")).toBe(true);
  await f.render(<HomeView {...home} online offline={false} guest />);
  expect(has("guest.homeIntro")).toBe(true);
  await f.render(<HomeView {...home} online offline={false} />);
  expect(ui.request).not.toHaveBeenCalled();
  expect(f.sessions).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

it("loads the Home sources and keeps a widget checkbox usable offline", async () => {
  const f = await mount();
  const sources = [
    { ...selection, propertyId: null, color: "blue" as const },
    { ...target, propertyId: null, color: "green" as const },
  ];
  const widgets = (online: boolean) => (
    <>
      <UpcomingWidget identity={identity} online={online} offline={!online} days={7} sources={sources} />
      <DatabaseRowsWidget identity={identity} {...selection} online={online} offline={!online} viewId={null} limit={5} send={f.send} />
    </>
  );
  await f.render(widgets(true));
  await show(() => button("done"));
  expect(f.pages.mock.calls.some(([scope]) => scope.databaseId === selection.databaseId)).toBe(true);
  await f.render(widgets(false));
  await press("done");
  await show(() => f.send.mock.calls.length);
  expect(f.queue.getSnapshot().pins).toEqual([]);
});

it("does not offer edits for a viewing-only Home source and clears the previous window when switching accounts", async () => {
  const f = await mount("viewer");
  await follow(f.model);
  const props = { identity, ...selection, online: false, offline: true, viewId: null, limit: 5, send: f.send };
  await f.render(<DatabaseRowsWidget {...props} />);
  await show(() => button("done")?.disabled);
  ui.open.mockImplementation(() => new Promise(() => {}));
  await f.render(<DatabaseRowsWidget {...props} identity={{ ...identity, userId: "someone-else" }} />);
  expect(button("done")).toBeUndefined();
  expect(f.sessions).toHaveBeenCalledOnce();
});

it.each(["offline", "unmount", "reset"] as const)("fences an automatic load on %s", async (reason) => {
  const f = await mount();
  const pending = Promise.withResolvers<string>();
  f.sessions.mockReturnValueOnce(pending.promise);
  await f.render(<DatabasePage {...f.db} />);
  await show(() => f.sessions.mock.calls.length === 1);
  if (reason === "offline") await f.changeNetwork("offline");
  if (reason === "unmount") await f.render(null);
  if (reason === "reset") await act(async () => f.replica.write((tx) => markReset(tx, "access_changed")));
  await act(async () => { pending.resolve(session); });
  expect(f.pages).not.toHaveBeenCalled();
  if (reason === "offline") {
    await f.changeNetwork("online");
    await show(() => has("grid"));
  }
});

it("refuses an unknown widget database before session lookup", async () => {
  const f = await mount();
  await f.render(<DatabaseRowsWidget identity={identity} databaseId="unknown" online offline={false} viewId={null} limit={5} send={f.send} />);
  await show(() => has("mobileSidebar.notAvailable"));
  expect(f.sessions).not.toHaveBeenCalled();
});

it("revokes an older standalone copy when the first database snapshot no longer contains that row", async () => {
  const f = await mount();
  await f.render(<DatabaseRowPage {...f.full} online={false} />);
  await act(async () => f.model.loadForViewing(single, new AbortController(), f.queue.canReadProjection));
  await show(() => cell("done")?.onEdit);
  f.source.snapshot(selection.databaseId, [f.schema, row("two", null, {})]);
  f.source.nextFrames([], 2);
  await act(async () => f.model.loadForViewing(selection, new AbortController(), f.queue.canReadProjection));
  await show(() => has("mobileSidebar.accessLost"));
  expect(cell("done")).toBeUndefined();
  expect(has("reader")).toBe(false);
  await expect(f.model.setCells(single, "one", { done: true })).rejects.toThrow();
  await f.render(null);
  await f.render(<DatabaseRowPage {...f.full} online={false} offline />);
  await show(() => has("mobileSidebar.accessLost"));
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([single, selection]);
});

it("rejects a late stale row response after a newer database snapshot omitted it", async () => {
  const f = await mount();
  const requested = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  f.individual.fault(async () => {
    requested.resolve();
    await finish.promise;
  });
  const pending = follow(f.model, single);
  await requested.promise;
  try {
    f.source.snapshot(selection.databaseId, [f.schema]);
    f.source.nextFrames([], 2);
    expect(await follow(f.model)).toBe("current");
  } finally {
    finish.resolve();
  }
  expect(await pending).toBe("superseded");
  await f.model.unfollow(selection);
  await expect(f.model.setCells(single, "one", { done: true })).rejects.toThrow();
});

it.each([1, 2])("allows an explicit row outside the cached database without granting its body or advanced editor (sequence %i)", async (sequence) => {
  const f = await mount();
  f.source.snapshot(selection.databaseId, [f.schema, row("two", null, {})]);
  await follow(f.model);
  f.individual.nextFrames([], sequence);
  await f.render(<DatabaseRowPage {...f.full} online={false} />);
  await show(() => has("mobileSidebar.accessLost"));
  await act(async () => f.model.loadForViewing(single, new AbortController(), f.queue.canReadProjection));
  await show(() => cell("done")?.onEdit);
  expect(cell("date")?.onEdit).toBeUndefined();
  expect(has("reader")).toBe(false);
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([selection, single]);
});

it.each([
  [7, 7, "full"],
  [12, 13, "full"],
  [12, 13, "editor"],
] as const)("keeps the database editor for unchanged data at sequences %i/%i with a direct %s grant", async (parentSeq, rowSeq, role) => {
  const f = await mount();
  f.source.nextFrames([], parentSeq);
  await follow(f.model);
  f.individual.nextFrames([], rowSeq);
  f.individual.snapshot(selection.databaseId, [{ ...f.schema, role }, row("one", null, { done: false })]);
  await f.render(<DatabaseRowPage {...f.full} online={false} />);
  await show(() => cell("date")?.onEdit);
  await act(async () => f.model.loadForViewing(single, new AbortController(), f.queue.canReadProjection));
  await show(() => f.pages.mock.calls.length === 2);
  expect(cell("date")?.onEdit).toBeDefined();
  await act(async () => f.model.loadForViewing(selection, new AbortController(), f.queue.canReadProjection).catch(() => undefined));
  await show(() => f.pages.mock.calls.length === 3);
  expect(cell("date")?.onEdit).toBeDefined();
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([selection, single, selection]);
  await f.render(<DatabaseRowPage {...f.full} online={false} canEdit={false} />);
  expect(cell("date")?.onEdit).toBeUndefined();
  expect(cell("done")?.onEdit).toBeUndefined();
});

it("keeps a direct full grant scoped to the row when the database is read-only", async () => {
  const f = await mount("viewer");
  await follow(f.model);
  f.individual.snapshot(selection.databaseId, [{ ...f.schema, role: "full" }, row("one", null, { done: false })]);
  await f.render(<DatabaseRowPage {...f.full} online={false} />);
  expect(cell("done")?.onEdit).toBeUndefined();
  await act(async () => f.model.loadForViewing(single, new AbortController(), f.queue.canReadProjection));
  await show(() => cell("done")?.onEdit);
  expect(cell("date")?.onEdit).toBeUndefined();
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([selection, single]);
});

it("reconciles a newer individual edit on the first parent delta even when it touches only a sibling", async () => {
  const f = await mount();
  await follow(f.model);
  f.individual.nextFrames([], 2);
  f.individual.snapshot(selection.databaseId, [f.schema, row("one", null, { done: true })]);
  await f.render(<DatabaseRowPage {...f.full} online={false} />);
  await show(() => cell("date")?.onEdit);
  await act(async () => f.model.loadForViewing(single, new AbortController(), f.queue.canReadProjection));
  await show(() => cell("done")?.value === true);
  expect(cell("date")?.onEdit).toBeUndefined();
  // The first row reverted to the parent's original value before the sibling changed.
  f.source.nextFrames([row("two", "one", { done: true })], 4);
  await act(async () => f.model.loadForViewing(selection, new AbortController(), f.queue.canReadProjection).catch(() => undefined));
  await show(() => cell("date")?.onEdit && cell("done")?.value === false);
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([selection, single, selection]);
});

it.each([1, 2])("does not promote a newly read viewer to the cached database editor (sequence %i)", async (sequence) => {
  const f = await mount();
  await follow(f.model);
  f.individual.nextFrames([], sequence);
  f.individual.snapshot(selection.databaseId, [{ ...f.schema, role: "viewer" }, row("one", null, { done: false })]);
  await f.render(<DatabaseRowPage {...f.full} online={false} />);
  await show(() => cell("date")?.onEdit);
  await act(async () => f.model.loadForViewing(single, new AbortController(), f.queue.canReadProjection));
  await show(() => cell("done") && !cell("done")?.onEdit);
  expect(cell("date")?.onEdit).toBeUndefined();
});

it("prefers the latest authorized row, then restores full editing as the source catches up", async () => {
  const f = await mount();
  await follow(f.model);
  f.individual.nextFrames([], 2);
  f.individual.snapshot(selection.databaseId, [
    { type: "schema", ...selection, role: "editor", properties: [property("done", "checkbox"), property("date", "date")] },
    row("one", null, { done: true }),
  ]);
  await f.render(<DatabaseRowPage {...f.full} online={false} />);
  await show(() => cell("date")?.onEdit);
  await act(async () => f.model.loadForViewing(single, new AbortController(), f.queue.canReadProjection));
  await show(() => cell("done")?.value === true);
  expect(cell("date")?.onEdit).toBeUndefined();
  expect(has("reader")).toBe(true);
  f.source.nextFrames([row("one", null, { done: true })], 2);
  await act(async () => f.model.loadForViewing(selection, new AbortController(), f.queue.canReadProjection).catch(() => undefined));
  await show(() => cell("date")?.onEdit);
  expect(cell("done")?.value).toBe(true);
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([selection, single, selection]);
});

it("clears a mounted cache on server session change without issuing a projection for that session", async () => {
  const f = await mount();
  await follow(f.model);
  await f.render(<DatabasePage {...f.db} online={false} />);
  await show(() => has("grid"));
  f.sessions.mockResolvedValueOnce("replacement");
  await act(async () => f.model.loadForViewing(selection, new AbortController(), f.queue.canReadProjection).catch(() => undefined));
  await show(() => !has("grid"));
  expect(f.pages).toHaveBeenCalledOnce();
});

it("does not ask the server for a pending local creation and retains its inline editor", async () => {
  const f = await mount();
  await follow(f.model);
  const id = "32fbbdab-46d3-4fdb-b234-d077de446732";
  await f.model.createRow(selection, { id, title: "Pending" });
  await f.render(<DatabaseRowPage {...f.full} online={false} rowId={id} />);
  await show(() => cell("done")?.onEdit);
  await act(async () => f.model.loadForViewing({ ...selection, rowId: id }, new AbortController(), f.queue.canReadProjection));
  expect(f.sessions).toHaveBeenCalledOnce();
  expect(cell("done")?.onEdit).toBeDefined();
});

it("keeps a pinned database subscribed to the account loop without a second foreground request", async () => {
  const f = await mount();
  await f.queue.pin({ kind: "space", id: "w" }, true);
  await f.queue.settled();
  await f.render(<DatabasePage {...f.db} online={false} />);
  await show(() => has("mobileDownloads.unavailableOffline"));
  expect(f.sessions).not.toHaveBeenCalled();
  await act(async () => {
    await f.model.refreshFollowed();
  });
  await show(() => has("grid"));
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([selection]);
  expect(f.queue.getSnapshot().pins).toMatchObject([{ kind: "space", id: "w" }]);
});

it("opens a full row's body in the editor below its properties, and never in the inspector's preview", async () => {
  const f = await mount();
  // The gate, as for a row the catalog lists: editable wherever the screen hands it the catalog's pages.
  ui.editable.mockImplementation((_pageId, pages) => pages !== undefined);
  onTestFinished(() => void ui.editable.mockImplementation(() => false));
  await f.render(<DatabaseRowPage {...f.full} online offline={false} />);
  await show(() => cell("date")?.onEdit);
  expect(ui.editable).toHaveBeenLastCalledWith("one", f.full.pages, undefined);
  // The editor fills what the page leaves, and the properties don't scroll in a box of their own above it.
  expect(nodes().filter((node) => node.children === "reader")).toEqual([expect.objectContaining({ fill: true })]);
  expect(nodes().some((node) => (node.scroll as { maxHeight?: string } | undefined)?.maxHeight)).toBe(false);
  // The inspector's preview reads the body as before: the gate is never asked with the catalog there.
  await f.render(<DatabaseRowPage {...f.full} online openFull={vi.fn()} />);
  await show(() => cell("date")?.onEdit);
  expect(ui.editable).toHaveBeenLastCalledWith("one", undefined, undefined);
  expect(has("reader")).toBe(false);
});

// The day of `at`, the clock of these replicas, in the device's time zone.
const day = new Intl.DateTimeFormat("en", { day: "numeric", month: "long", ...(new Date().getFullYear() !== new Date(at).getFullYear() && { year: "numeric" }) }).format(at);
const notices = () =>
  nodes().flatMap(({ children }) => (typeof children === "string" && children.startsWith("mobileDatabase.stopped") ? [children] : []));
const notice = (reason: string) => `mobileDatabase.stopped${reason} ${day}`;
const tooLarge = () => new ConnectionError("api_error", { status: 413, serverCode: "database_projection_too_large" });
const stored = (f: Awaited<ReturnType<typeof mount>>) => f.replica.read("SELECT stopped FROM database_copy_state WHERE stopped IS NOT NULL");

function refuse(f: Awaited<ReturnType<typeof mount>>, error?: () => Error) {
  f.source.fault(
    error &&
      (() => {
        throw error();
      }),
  );
}
const ask = (f: Awaited<ReturnType<typeof mount>>) =>
  act(async () => {
    await f.model.loadForViewing(selection, new AbortController(), f.queue.canReadProjection).catch(() => undefined);
  });

it("says that a copy stands still, on the database and on a row, until Try again can update it", async () => {
  const f = await mount();
  await f.render(<DatabasePage {...f.db} />);
  await show(() => has("grid"));
  expect(notices()).toEqual([]);
  refuse(f, tooLarge);
  await f.changeNetwork("offline");
  await f.changeNetwork("online");
  await show(() => notices().length);
  expect(notices()).toEqual([notice("TooLarge")]);
  expect(has("grid")).toBe(true);
  // Still too large: the server is asked, and the line stays.
  const asked = f.pages.mock.calls.length;
  await press("common.tryAgain");
  await show(() => f.pages.mock.calls.length > asked && button("common.tryAgain")?.disabled === false);
  expect(notices()).toEqual([notice("TooLarge")]);
  // Offline it is still said, and there is no server to ask.
  await f.changeNetwork("offline");
  await f.render(<DatabasePage {...f.db} online={false} />);
  expect(notices()).toEqual([notice("TooLarge")]);
  expect(button("common.tryAgain")?.disabled).toBe(true);

  await f.render(<DatabaseRowPage {...f.full} online={false} offline />);
  await show(() => cell("date") && notices().length);
  expect(notices()).toEqual([notice("TooLarge")]);
  await f.changeNetwork("online");
  await f.render(<DatabaseRowPage {...f.full} />);
  await show(() => cell("date")?.onEdit && button("common.tryAgain")?.disabled === false);
  expect(notices()).toEqual([notice("TooLarge")]);
  // The database shrank: asking again brings it up to date.
  refuse(f);
  await press("common.tryAgain");
  await show(() => !notices().length);
  await f.render(<DatabasePage {...f.db} />);
  await show(() => has("grid"));
  expect(notices()).toEqual([]);
  expect(await stored(f)).toEqual([]);
});

it("keeps saying it on a row that is shown from its own, newer copy", async () => {
  const f = await mount();
  await follow(f.model);
  refuse(f, tooLarge);
  await ask(f);
  // The row was changed on the server after the database's copy: its own copy is loaded and shown.
  f.individual.snapshot(selection.databaseId, [f.schema, row("one", null, { done: true })]);
  f.individual.next([], 2);
  await f.render(<DatabaseRowPage {...f.full} />);
  await show(() => cell("done")?.value === true && notices().length);
  expect(notices()).toEqual([notice("TooLarge")]);
});

it.each([
  ["the download limit", tooLarge, "TooLarge"],
  ["no room on the iPad", () => new RangeError("Database storage limit exceeded."), "NoRoom"],
  ["an older server", () => new ConnectionError("update_server"), "ServerOutdated"],
  ["an answer the app can't read", () => new ConnectionError("malformed"), "Unreadable"],
] as const)("gives %s its own line, gone after the next successful request", async (_reason, error, key) => {
  const f = await mount();
  await follow(f.model);
  await f.render(<DatabasePage {...f.db} online={false} />);
  await show(() => has("grid"));
  refuse(f, error);
  await ask(f);
  await show(() => notices().length);
  expect(notices()).toEqual([notice(key)]);
  refuse(f);
  await ask(f);
  await show(() => !notices().length);
});

it.each([
  ["an unreachable server", () => new ConnectionError("offline")],
  ["a slow server", () => new ConnectionError("timeout")],
  ["a server error", () => new ConnectionError("server_error", { status: 503 })],
  ["a busy server", () => new ConnectionError("throttled", { status: 429, serverCode: "too_many_requests" })],
  ["an unexpected failure", () => new Error("interrupted")],
] as const)("says nothing about %s, which passes", async (_reason, error) => {
  const f = await mount();
  await follow(f.model);
  await f.render(<DatabasePage {...f.db} online={false} />);
  await show(() => has("grid"));
  refuse(f, error);
  const asked = f.pages.mock.calls.length;
  await ask(f);
  expect(f.pages.mock.calls.length).toBeGreaterThan(asked);
  await show(() => has("grid"));
  expect(notices()).toEqual([]);
  expect(await stored(f)).toEqual([]);
});

it("says that the app is too old for its copy, on the database and on a row, and asks the server again on request", async () => {
  const f = await mount();
  const outdated = vi.fn().mockRejectedValue(new ConnectionError("upgrade_required"));
  await f.render(<DatabasePage {...f.db} online={false} outdated={outdated} />);
  await show(() => ui.open.mock.calls.length);
  // Without a copy there is nothing to date.
  expect(notices()).toEqual([]);
  await act(async () => void (await follow(f.model)));
  await show(() => notices().length);
  expect(notices()).toEqual([notice("AppOutdated")]);
  await press("common.tryAgain");
  await show(() => button("common.tryAgain")?.disabled === false);
  expect(outdated).toHaveBeenCalledOnce();
  expect(notices()).toEqual([notice("AppOutdated")]);
  await f.render(<DatabaseRowPage {...f.full} online={false} offline outdated={outdated} />);
  await show(() => cell("date") && notices().length);
  expect(notices()).toEqual([notice("AppOutdated")]);
});

it("keeps today's message, and no date, for a database that never fitted", async () => {
  const f = await mount();
  refuse(f, tooLarge);
  await f.render(<DatabasePage {...f.db} />);
  await show(() => has("error.databaseProjectionTooLarge"));
  expect(notices()).toEqual([]);
  expect(await stored(f)).toEqual([]);
});

it.each([403, 404, 410])("drops the line with the copy when the server takes it away (%i)", async (status) => {
  const f = await mount();
  await follow(f.model);
  await f.render(<DatabasePage {...f.db} online={false} />);
  await show(() => has("grid"));
  refuse(f, tooLarge);
  await ask(f);
  await show(() => notices().length);
  refuse(f, () => new ConnectionError("api_error", { status }));
  await ask(f);
  await show(() => !has("grid"));
  expect(notices()).toEqual([]);
  expect(await f.replica.read("SELECT * FROM database_copy_state")).toEqual([]);
});

/** Asks again right away, instead of every four seconds. */
function quickly() {
  const { interval, spacing } = liveTiming;
  Object.assign(liveTiming, { interval: 20, spacing: 5 });
  onTestFinished(() => void Object.assign(liveTiming, { interval, spacing }));
}
const pause = (ms: number) => act(async () => new Promise((done) => setTimeout(done, ms)));

it("follows the copy a row's page shows, and leaves an editor that is open alone", async () => {
  quickly();
  const f = await mount();
  await f.render(<DatabaseRowPage {...f.full} />);
  await show(() => cell("date")?.onEdit);
  await show(() => f.pages.mock.calls.some(([scope]) => !scope.rowId));
  await act(async () => cell("date")!.onEdit!());
  const editing = () => [...ui.nodes].find(([, node]) => node.prop?.id === "date" && !node.onEdit);
  await show(editing);
  const [editor] = editing()!;
  await pause(100);
  f.pages.mockClear();
  f.source.nextFrames([row("one", null, { done: true, date: "2026-04-01" })]);
  await show(() => cell("done")?.value === true);
  expect(editing()?.[0]).toBe(editor);
  // The row's own copy was read before the database's was here. Only the one that shows is asked about.
  expect(f.pages.mock.calls.every(([scope]) => !scope.rowId)).toBe(true);
  await f.render(null);
  await pause(50);
  f.pages.mockClear();
  await pause(100);
  expect(f.pages).not.toHaveBeenCalled();
});

it("follows a row that was shared by itself, and stops while there is no connection", async () => {
  quickly();
  const f = await mount("editor", true);
  await f.render(<DatabaseRowPage {...f.full} />);
  await show(() => cell("done")?.onEdit);
  f.individual.nextFrames([row("one", null, { done: true })]);
  await show(() => cell("done")?.value === true);
  await f.changeNetwork("offline");
  await pause(50);
  f.pages.mockClear();
  f.individual.nextFrames([row("one", null, { done: false })]);
  await pause(100);
  expect(f.pages).not.toHaveBeenCalled();
  await f.changeNetwork("online");
  await show(() => cell("done")?.value === false);
});

it("opens the editor again after what somebody may read has changed", async () => {
  quickly();
  const f = await mount();
  await f.render(<DatabaseRowPage {...f.full} />);
  await show(() => cell("date")?.onEdit);
  await show(() => f.pages.mock.calls.some(([scope]) => !scope.rowId));
  await act(async () => cell("date")!.onEdit!());
  const editing = () => nodes().some((node) => node.prop?.id === "date" && !node.onEdit);
  await show(editing);
  let resets = 0;
  f.source.fault((mode) => {
    if (mode !== "changes" || resets) return;
    resets++;
    throw new ConnectionError("api_error", { status: 409, serverCode: "database_projection_reset", reason: "grants_changed" });
  });
  await show(() => resets);
  f.source.nextFrames([row("one", null, { done: true })]);
  await show(() => cell("done")?.value === true);
  expect(editing()).toBe(true);
});

it("keeps groups folded after what somebody may read has changed", async () => {
  quickly();
  const f = await mount();
  const grouped = { type: "view", view: { id: "view", type: "table", name: "View", position: 0, config: { groupBy: "done" } } } as const;
  f.source.snapshot(selection.databaseId, [f.schema, grouped, row("one", null, { done: false }), row("two", "one", {})]);
  await f.render(<DatabasePage {...f.db} />);
  const grid = () => nodes().find((node) => node.children === "grid");
  await show(() => grid()?.source);
  const open = grid()!.source!.count;
  await act(async () => grid()!.groupFold!("false", true));
  await show(() => grid()?.source?.count === open - 2);
  let away = false;
  let resets = 0;
  f.source.fault(async (mode) => {
    if (mode === "projection") away ||= !grid();
    if (mode !== "changes" || resets) return;
    resets++;
    throw new ConnectionError("api_error", { status: 409, serverCode: "database_projection_reset", reason: "grants_changed" });
  });
  await show(() => resets && grid());
  await show(() => away && grid());
  expect(grid()!.source!.count).toBe(open - 2);
});

it("doesn't go on asking for a database it is no longer given", async () => {
  quickly();
  const f = await mount();
  await f.render(<DatabasePage {...f.db} />);
  await show(() => has("grid"));
  await show(() => f.pages.mock.calls.length > 1);
  f.pages.mockRejectedValue(new ConnectionError("api_error", { status: 404, serverCode: "page_not_found" }));
  await show(() => has("mobileSidebar.notAvailable"));
  f.pages.mockClear();
  await pause(300);
  expect(f.pages).not.toHaveBeenCalled();
});
