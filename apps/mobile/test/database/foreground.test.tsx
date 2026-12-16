import { createRequire } from "node:module";
import { act, useId, useLayoutEffect, type ReactNode } from "react";
import { expect, it, onTestFinished, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { DatabasePage } from "../../src/database/DatabasePage";
import { DatabaseRowPage } from "../../src/database/DatabaseRowPage";
import type { DatabaseTransport } from "../../src/database/model";
import { DownloadQueue } from "../../src/downloads/queue";
import { HomeView, type HomeViewProps } from "../../src/home/HomeView";
import { DatabaseRowsWidget, UpcomingWidget } from "../../src/home/widgets";
import type { MobileDatabaseFrame } from "../../src/reuse/database";
import { emptyTree } from "../../src/sidebar/model";
import { markReset } from "../../src/sync/catalog";
import { page, space } from "../downloads/fixtures";
import { at, device, fakeProjection, follow, property, row, selection, session, target } from "./fixture";

type Node = {
  children?: ReactNode;
  accessibilityRole?: string;
  accessibilityLabel?: string;
  disabled?: boolean;
  onPress?: () => void;
  prop?: { id: string };
  value?: unknown;
  onEdit?: () => void;
};
const ui = vi.hoisted(() => ({
  queue: undefined as DownloadQueue | undefined,
  open: vi.fn(),
  request: vi.fn(),
  nodes: new Map<string, Node>(),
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

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  Pressable: record,
  Text: record,
  View: container,
  ScrollView: container,
  StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
  AppState: { addEventListener: () => ({ remove() {} }) },
  Platform: { select: () => "Menlo" },
  useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: () => null }));
vi.mock("../../modules/popover", () => ({ NativeMenuButton: () => null, NativeSegmented: () => null }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ t: (key: string) => key, locale: "en", scheme: "light", dateOrder: null }),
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
vi.mock("../../src/document/read/DocumentReader", () => ({ DocumentReader: () => record({ children: "reader" }) }));
vi.mock("../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => undefined }));
vi.mock("../../src/plugins/fallback/PluginPage", () => ({}));
vi.mock("../../src/database/cells", () => ({ Cell: record, CellEditor: record }));
vi.mock("../../src/database/schema/PropertySettings", () => ({ canEditProperties: () => false, PropertySettings: () => null }));
vi.mock("../../src/database/view-config/ViewControls", () => ({}));
vi.mock("../../src/forms/admin/FormControls", () => ({}));
vi.mock("../../src/database/table/TableView", () => ({ TableView: () => record({ children: "grid" }) }));
vi.mock("../../src/database/list/ListView", () => ({}));
vi.mock("../../src/database/gallery/GalleryView", () => ({}));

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
  let network: "wifi" | "metered" = "wifi";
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

it("restores an empty database locally, fences metered requests and loads once without pinning or refreshing on reconnect", async () => {
  const f = await mount();
  await f.render(<DatabasePage {...f.db} online={false} />);
  await show(() => has("mobileSidebar.notDownloaded"));
  expect(button("mobileDatabase.loadDatabase")?.disabled).toBe(true);
  await f.changeNetwork("metered");
  await f.render(<DatabasePage {...f.db} />);
  expect(has("mobileDownloads.wifiPaused")).toBe(true);
  expect(button("mobileDatabase.loadDatabase")?.onPress).toBeUndefined();
  await f.changeNetwork("wifi");
  expect(f.sessions).not.toHaveBeenCalled();
  await press("mobileDatabase.loadDatabase");
  await show(() => has("grid"));
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([selection]);
  await f.render(<DatabasePage {...f.db} online={false} />);
  expect(has("grid")).toBe(true);
  await f.render(<DatabasePage {...f.db} />);
  expect(f.sessions).toHaveBeenCalledOnce();
  f.source.fault(() => {
    throw new ConnectionError("offline");
  });
  await press("mobileDatabase.refreshDatabase");
  await show(() => has("mobileDatabase.loadFailed"));
  expect(has("grid")).toBe(true);
  f.source.fault();
  await press("mobileDatabase.refreshDatabase");
  await show(() => !has("mobileDatabase.loadFailed") && !button("mobileDatabase.refreshDatabase")?.disabled);
  expect(f.pages).toHaveBeenCalledTimes(3);
  expect(await f.replica.read("SELECT * FROM download_pins")).toEqual([]);
});

it.each([true, false])("opens a cold row without its database, loads only the row, and keeps edits offline (inspector %s)", async (inspector) => {
  const f = await mount();
  const pane = (online: boolean) =>
    inspector ? <DatabaseRowPage {...f.full} online={online} openFull={vi.fn()} /> : <DatabaseRowPage {...f.full} online={online} offline={!online} />;
  await f.render(pane(true));
  await show(() => button("mobileDatabase.loadRow"));
  expect(has("reader")).toBe(false);
  expect(f.sessions).not.toHaveBeenCalled();
  expect(await f.replica.read("SELECT row_scope FROM database_selections")).toEqual([{ row_scope: "one" }]);
  await press("mobileDatabase.loadRow");
  await show(() => cell("done"));
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([single]);
  expect(cell("date")?.onEdit).toBeUndefined();
  expect(button("mobileDatabase.loadDatabase")).toBeDefined();
  await f.render(pane(false));
  await act(async () => cell("done")!.onEdit!());
  await show(() => cell("done")?.value === true);
  expect(f.send).toHaveBeenCalledOnce();
  await f.render(pane(true));
  expect(f.sessions).toHaveBeenCalledOnce();
  await press("mobileDatabase.loadDatabase");
  await show(() => cell("date")?.onEdit);
  expect(has("reader")).toBe(!inspector);
  expect(cell("done")?.value).toBe(true);
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([single, selection]);
  expect(await f.replica.read("SELECT * FROM download_pins")).toEqual([]);
});

it("uses the subscribed parent cache offline, keeps a row refresh narrow and clears both copies on denial", async () => {
  const f = await mount();
  await follow(f.model);
  f.pages.mockClear();
  await f.render(<DatabaseRowPage {...f.full} online={false} offline />);
  await show(() => cell("date")?.onEdit);
  expect(has("reader")).toBe(true);
  await f.render(<DatabaseRowPage {...f.full} />);
  expect(f.pages).not.toHaveBeenCalled();
  f.individual.fault(() => {
    throw new ConnectionError("forbidden", { status: 403 });
  });
  await press("mobileDatabase.refreshRow");
  await show(() => !cell("done") && button("mobileDatabase.loadRow"));
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([single]);
  expect(has("reader")).toBe(false);
});

it("keeps a shared viewer scoped, and refuses a changed session before projection traffic", async () => {
  const f = await mount("viewer", true);
  await f.render(<DatabaseRowPage {...f.full} />);
  await show(() => button("mobileDatabase.loadRow"));
  f.sessions.mockResolvedValueOnce("other");
  await press("mobileDatabase.loadRow");
  await show(() => has("mobileDatabase.loadFailed"));
  expect(f.pages).not.toHaveBeenCalled();
  await press("mobileDatabase.loadRow");
  await show(() => cell("done"));
  expect(has("reader")).toBe(true);
  expect(cell("done")?.onEdit).toBeUndefined();
  expect(button("mobileDatabase.loadDatabase")).toBeUndefined();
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

it("loads only the chosen Home source, shares updates with the rows widget and keeps its checkbox usable offline", async () => {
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
  await show(() => button("mobileDatabase.loadDatabase · source") && button("mobileDatabase.loadDatabase"));
  await f.render(widgets(false));
  await f.render(widgets(true));
  expect(f.sessions).not.toHaveBeenCalled();
  await press("mobileDatabase.loadDatabase · source");
  await show(() => button("done"));
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([selection]);
  expect(button("mobileDatabase.loadDatabase · other")).toBeDefined();
  await f.render(widgets(false));
  await press("done");
  await show(() => f.send.mock.calls.length);
  await f.render(widgets(true));
  await press("mobileDatabase.refreshDatabase");
  await show(() => f.pages.mock.calls.length === 2);
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([selection, selection]);
  expect(f.queue.getSnapshot().pins).toEqual([]);
});

it("does not offer edits for a viewing-only Home source and clears the previous window when switching accounts", async () => {
  const f = await mount("viewer");
  await follow(f.model);
  const props = { identity, ...selection, online: true, offline: false, viewId: null, limit: 5, send: f.send };
  await f.render(<DatabaseRowsWidget {...props} />);
  await show(() => button("done")?.disabled);
  const old = button("mobileDatabase.refreshDatabase")!.onPress!;
  ui.open.mockImplementation(() => new Promise(() => {}));
  await f.render(<DatabaseRowsWidget {...props} identity={{ ...identity, userId: "someone-else" }} />);
  expect(button("done")).toBeUndefined();
  await act(async () => old());
  expect(f.sessions).toHaveBeenCalledOnce();
});

it.each(["metered", "unmount", "reset"] as const)("cancels a pending user load on %s and never retries on its own", async (reason) => {
  const f = await mount();
  const pending = Promise.withResolvers<string>();
  f.sessions.mockReturnValueOnce(pending.promise);
  await f.render(<DatabasePage {...f.db} />);
  await show(() => button("mobileDatabase.loadDatabase"));
  const load = button("mobileDatabase.loadDatabase")!.onPress!;
  await act(async () => {
    load();
    load();
  });
  await show(() => f.sessions.mock.calls.length === 1);
  if (reason === "metered") await f.changeNetwork("metered");
  if (reason === "unmount") await f.render(null);
  if (reason === "reset")
    await act(async () => {
      await f.replica.write((tx) => markReset(tx, "access_changed"));
    });
  await act(async () => {
    pending.resolve(session);
    await f.queue.settled();
  });
  if (reason === "metered") await f.changeNetwork("wifi");
  await f.render(<DatabasePage {...f.db} />);
  await show(() => button("mobileDatabase.loadDatabase"));
  expect(f.sessions).toHaveBeenCalledOnce();
  expect(f.pages).not.toHaveBeenCalled();
});

it("refuses an unknown widget database before session lookup and respects a metered opt-in", async () => {
  const f = await mount();
  await f.render(<DatabaseRowsWidget identity={identity} databaseId="unknown" online offline={false} viewId={null} limit={5} send={f.send} />);
  await show(() => button("mobileDatabase.loadDatabase"));
  await press("mobileDatabase.loadDatabase");
  await show(() => has("mobileSidebar.notAvailable"));
  expect(f.sessions).not.toHaveBeenCalled();
  await f.changeNetwork("metered");
  await act(async () => {
    await f.queue.settings({ wifiOnly: false, budget: null });
    await f.queue.settled();
  });
  await f.render(<DatabasePage {...f.db} />);
  await show(() => button("mobileDatabase.loadDatabase")?.onPress);
  await press("mobileDatabase.loadDatabase");
  await show(() => has("grid"));
  expect(f.pages).toHaveBeenCalledOnce();
});

it("revokes an older standalone copy when the first database snapshot no longer contains that row", async () => {
  const f = await mount();
  await f.render(<DatabaseRowPage {...f.full} />);
  await show(() => button("mobileDatabase.loadRow"));
  await press("mobileDatabase.loadRow");
  await show(() => cell("done")?.onEdit);
  f.source.snapshot(selection.databaseId, [f.schema, row("two", null, {})]);
  f.source.nextFrames([], 2);
  await press("mobileDatabase.loadDatabase");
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
  await f.render(<DatabaseRowPage {...f.full} />);
  await show(() => has("mobileSidebar.accessLost") && button("mobileDatabase.loadRow"));
  await press("mobileDatabase.loadRow");
  await show(() => cell("done")?.onEdit);
  expect(cell("date")?.onEdit).toBeUndefined();
  expect(has("reader")).toBe(false);
  expect(button("mobileDatabase.refreshDatabase")).toBeDefined();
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
  await f.render(<DatabaseRowPage {...f.full} />);
  await show(() => cell("date")?.onEdit);
  await press("mobileDatabase.refreshRow");
  await show(() => f.pages.mock.calls.length === 2 && button("mobileDatabase.refreshRow")?.onPress);
  expect(cell("date")?.onEdit).toBeDefined();
  await press("mobileDatabase.refreshDatabase");
  await show(() => f.pages.mock.calls.length === 3 && button("mobileDatabase.refreshDatabase")?.onPress);
  expect(cell("date")?.onEdit).toBeDefined();
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([selection, single, selection]);
  await f.render(<DatabaseRowPage {...f.full} canEdit={false} />);
  expect(cell("date")?.onEdit).toBeUndefined();
  expect(cell("done")?.onEdit).toBeUndefined();
});

it("keeps a direct full grant scoped to the row when the database is read-only", async () => {
  const f = await mount("viewer");
  await follow(f.model);
  f.individual.snapshot(selection.databaseId, [{ ...f.schema, role: "full" }, row("one", null, { done: false })]);
  await f.render(<DatabaseRowPage {...f.full} />);
  await show(() => button("mobileDatabase.refreshRow"));
  expect(cell("done")?.onEdit).toBeUndefined();
  await press("mobileDatabase.refreshRow");
  await show(() => cell("done")?.onEdit);
  expect(cell("date")?.onEdit).toBeUndefined();
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([selection, single]);
});

it("reconciles a newer individual edit on the first parent delta even when it touches only a sibling", async () => {
  const f = await mount();
  await follow(f.model);
  f.individual.nextFrames([], 2);
  f.individual.snapshot(selection.databaseId, [f.schema, row("one", null, { done: true })]);
  await f.render(<DatabaseRowPage {...f.full} />);
  await show(() => cell("date")?.onEdit);
  await press("mobileDatabase.refreshRow");
  await show(() => cell("done")?.value === true);
  expect(cell("date")?.onEdit).toBeUndefined();
  // The first row reverted to the parent's original value before the sibling changed.
  f.source.nextFrames([row("two", "one", { done: true })], 4);
  await press("mobileDatabase.refreshDatabase");
  await show(() => cell("date")?.onEdit && cell("done")?.value === false);
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([selection, single, selection]);
});

it.each([1, 2])("does not promote a newly read viewer to the cached database editor (sequence %i)", async (sequence) => {
  const f = await mount();
  await follow(f.model);
  f.individual.nextFrames([], sequence);
  f.individual.snapshot(selection.databaseId, [{ ...f.schema, role: "viewer" }, row("one", null, { done: false })]);
  await f.render(<DatabaseRowPage {...f.full} />);
  await show(() => cell("date")?.onEdit);
  await press("mobileDatabase.refreshRow");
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
  await f.render(<DatabaseRowPage {...f.full} />);
  await show(() => cell("date")?.onEdit);
  await press("mobileDatabase.refreshRow");
  await show(() => cell("done")?.value === true);
  expect(cell("date")?.onEdit).toBeUndefined();
  expect(has("reader")).toBe(true);
  f.source.nextFrames([row("one", null, { done: true })], 2);
  await press("mobileDatabase.refreshDatabase");
  await show(() => cell("date")?.onEdit);
  expect(cell("done")?.value).toBe(true);
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([selection, single, selection]);
});

it("clears a mounted cache on server session change without issuing a projection for that session", async () => {
  const f = await mount();
  await follow(f.model);
  await f.render(<DatabasePage {...f.db} />);
  await show(() => has("grid"));
  f.sessions.mockResolvedValueOnce("replacement");
  await press("mobileDatabase.refreshDatabase");
  await show(() => !has("grid") && has("mobileDatabase.loadFailed"));
  expect(f.pages).toHaveBeenCalledOnce();
});

it("does not ask the server for a pending local creation and retains its inline editor", async () => {
  const f = await mount();
  await follow(f.model);
  const id = "32fbbdab-46d3-4fdb-b234-d077de446732";
  await f.model.createRow(selection, { id, title: "Pending" });
  await f.render(<DatabaseRowPage {...f.full} rowId={id} />);
  await show(() => cell("done")?.onEdit);
  await press("mobileDatabase.refreshRow");
  await show(() => has("mobileSidebar.notAvailable"));
  expect(f.sessions).toHaveBeenCalledOnce();
  expect(cell("done")?.onEdit).toBeDefined();
});

it("keeps a pinned database subscribed to the account loop without a second foreground request", async () => {
  const f = await mount();
  await f.queue.pin({ kind: "space", id: "w" }, true);
  await f.queue.settled();
  await f.render(<DatabasePage {...f.db} />);
  await show(() => button("mobileDatabase.loadDatabase"));
  expect(f.sessions).not.toHaveBeenCalled();
  await act(async () => {
    await f.model.refreshFollowed();
  });
  await show(() => has("grid"));
  expect(f.pages.mock.calls.map(([scope]) => scope)).toEqual([selection]);
  expect(f.queue.getSnapshot().pins).toMatchObject([{ kind: "space", id: "w" }]);
});
