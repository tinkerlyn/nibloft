import { createRequire } from "node:module";
import { act, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import type { AccountIdentity } from "../../src/connection/types";
import { DatabaseModel } from "../../src/database/model";
import { mobileDatabaseFrameKey } from "../../src/reuse/database";
import { encodeScene, restoreScene } from "../../src/scenes/state";
import { historyEntries, useRowTitles } from "../../src/shell/useRowTitles";
import { RowTitles } from "../../src/document/pageTitles";
import type { Target } from "../../src/sidebar/model";
import { markReset } from "../../src/sync/catalog";
import type { PageFrame } from "../../src/sync/types";
import { TabBar } from "../../src/tabs/TabBar";
import { follow, makeWindow, openBeside, openTab, shownEntry, shownTab, stepHistory, updatePane, type WindowTabs } from "../../src/tabs/model";
import { testIdentity } from "../storage/storage.corpus";
import { page } from "../downloads/fixtures";
import { device, fakeProjection, follow as download, property, row, selection } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const { openModel } = vi.hoisted(() => ({ openModel: vi.fn<() => Promise<DatabaseModel>>() }));
vi.mock("../../src/sync/native", () => ({ openAccountDatabaseModel: openModel }));
vi.mock("../../modules/shell", () => ({ NativeTabStrip: "TabStrip" }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ t: (key: string) => key, scheme: "light" }),
  useAccountPreferences: () => ({}),
}));
vi.mock("react-native", () => ({
  ScrollView: "ScrollView",
  StyleSheet: { create: (rules: object) => rules, hairlineWidth: 1 },
  useWindowDimensions: () => ({ fontScale: 1 }),
  View: "View",
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});

const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createRoot } = requireWeb("react-dom/client") as {
  createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void };
};
const identity: AccountIdentity = { issuer: testIdentity.canonicalOrigin, userId: testIdentity.accountId, instanceId: testIdentity.instanceId };
const titleProperty = property("name", "title");
const namedRow = (id: string, title: string, after: string | null = null) => {
  const frame = row(id, after, {});
  return { ...frame, row: { ...frame.row, title } };
};
const invoice = namedRow("row-0", "October invoice");
const receipt = namedRow("row-1", "November receipt", invoice.row.id);
const target = (id: string): Target => ({ type: "page", id, databaseId: selection.databaseId });
const database = { id: selection.databaseId, title: "Accounts", kind: "database" } as PageFrame;
const pages = new Map([[database.id, database]]);
const t = (key: string) => key;
const opened = () => updatePane(makeWindow(), "main", (pane) => openTab(pane, target(invoice.row.id)));
const cleanups: (() => Promise<void>)[] = [];

beforeEach(() => {
  openModel.mockReset();
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function fixture() {
  const server = fakeProjection([{ type: "schema", ...selection, properties: [titleProperty], role: "full" }, invoice, receipt]);
  const deviceState = await device(server.transport);
  cleanups.push(deviceState.close);
  openModel.mockResolvedValue(deviceState.model);
  return { ...deviceState, server };
}

function titleUI(catalog = pages) {
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
    textContent: "",
  });
  let visible: { toolbar: string; tab: unknown; back: string[]; forward: string[] };
  function UI({ navigation }: { navigation: WindowTabs }) {
    const rowTitle = useRowTitles(identity, navigation, catalog, t);
    const title = (target: Target) => (target.type === "page" ? (rowTitle(target) ?? "common.untitled") : target.id);
    const pane = navigation[navigation.focused] ?? navigation.main;
    const bar = TabBar({ pane, title, change: vi.fn(), create: vi.fn() });
    const tabs = bar ? JSON.parse(bar.props.children.props.configuration) : [];
    visible = {
      toolbar: title(shownEntry(pane).target),
      tab: tabs.find(({ selected }: { selected: boolean }) => selected),
      back: historyEntries(shownTab(pane), "back").map(({ target }) => title(target)),
      forward: historyEntries(shownTab(pane), "forward").map(({ target }) => title(target)),
    };
    return null;
  }
  cleanups.push(() =>
    act(async () => {
      root.unmount();
    }),
  );
  return {
    show: (navigation: WindowTabs) =>
      act(async () => {
        root.render(<UI navigation={navigation} />);
      }),
    get titles() {
      return visible;
    },
  };
}

it("labels a full-page row tab, VoiceOver and the toolbar, including a row opened beside", async () => {
  const { model } = await fixture();
  await download(model);
  const ui = titleUI();
  await ui.show(opened());
  await vi.waitFor(() => {
    expect(ui.titles.toolbar).toBe(invoice.row.title);
    expect(ui.titles.tab).toMatchObject({ title: invoice.row.title, label: invoice.row.title });
  });
  await ui.show(openBeside(opened(), target(receipt.row.id)));
  await vi.waitFor(() => expect(ui.titles.toolbar).toBe(receipt.row.title));
});

it("names the rows that links in a text point to, in one read, and again after a rename or a loss of access", async () => {
  const { model, server, replica } = await fixture();
  await download(model);
  await replica.write((tx) => tx.run({ table: "sync_frames" }, "INSERT INTO sync_frames VALUES (?, ?)", ["page:" + database.id, JSON.stringify(database)]));
  const read = vi.spyOn(model, "readRowTitles");
  const titles = new RowTitles(identity);
  cleanups.push(async () => stop());
  const stop = titles.follow();
  const asked = () => [invoice.row.id, receipt.row.id, "elsewhere"].map((id) => titles.title(id));
  expect(asked()).toEqual([undefined, undefined, undefined]);
  await vi.waitFor(() => expect(asked()).toEqual([invoice.row.title, receipt.row.title, null]));
  expect(read).toHaveBeenCalledTimes(1);
  server.nextFrames([namedRow(invoice.row.id, "Edited in browser")]);
  await model.refresh(selection);
  await vi.waitFor(() => expect(asked()).toEqual(["Edited in browser", receipt.row.title, null]));
  await replica.write((tx) => markReset(tx, "grants_changed"));
  await vi.waitFor(() => expect(asked()).toEqual([null, null, null]));
});

it("updates the title after a local rename without reopening the tab", async () => {
  const { model } = await fixture();
  await download(model);
  const ui = titleUI();
  await ui.show(opened());
  await vi.waitFor(() => expect(ui.titles.toolbar).toBe(invoice.row.title));
  await act(async () => {
    await model.setCells(selection, invoice.row.id, { [titleProperty.id]: "Edited on iPad" });
  });
  await vi.waitFor(() => expect(ui.titles.tab).toMatchObject({ title: "Edited on iPad", label: "Edited on iPad" }));
});

it("updates the toolbar and tab after a synced rename", async () => {
  const { model, server } = await fixture();
  await download(model);
  const ui = titleUI();
  await ui.show(opened());
  await vi.waitFor(() => expect(ui.titles.toolbar).toBe(invoice.row.title));
  server.nextFrames([namedRow(invoice.row.id, "Edited in browser")]);
  await act(async () => {
    await model.refresh(selection);
  });
  await vi.waitFor(() => {
    expect(ui.titles.toolbar).toBe("Edited in browser");
    expect(ui.titles.tab).toMatchObject({ title: "Edited in browser", label: "Edited in browser" });
  });
});

it("resolves an ID-only saved window after the replica reopens", async () => {
  const { model, manager, replica, sync, server } = await fixture();
  await download(model);
  const rowWithTitle = { ...target(invoice.row.id), title: invoice.row.title };
  const scene = encodeScene("account", {
    navigation: updatePane(makeWindow(), "main", (pane) => openTab(pane, rowWithTitle)),
    docked: true,
    inspector: false,
    inspectorTabs: {},
    expanded: [],
    collapsed: [],
    compactPage: false,
    focus: false,
  });
  expect(scene).toContain(invoice.row.id);
  expect(scene).toContain(database.id);
  expect(scene).not.toContain(invoice.row.title);
  expect(scene).not.toContain(database.title);
  await replica.close();
  const navigation = restoreScene(scene, "account", (id) => pages.has(id))!.state.navigation;
  const reopened = await manager.open(testIdentity);
  cleanups.push(() => reopened.close());
  let finishOpening!: (model: DatabaseModel) => void;
  openModel.mockReturnValue(
    new Promise((resolve) => {
      finishOpening = resolve;
    }),
  );
  const ui = titleUI();
  await ui.show(navigation);
  expect(ui.titles.toolbar).toBe("common.loading");
  await act(async () => {
    finishOpening(new DatabaseModel(reopened, { accountId: testIdentity.accountId, sync, transport: server.transport }));
  });
  await vi.waitFor(() => expect(ui.titles.toolbar).toBe(invoice.row.title));
});

it("uses the database name until a projection is downloaded, without fetching a projection for its title", async () => {
  const { model, server } = await fixture();
  const fetch = vi.spyOn(server.transport, "page");
  const ui = titleUI();
  await ui.show(opened());
  await vi.waitFor(() => expect(ui.titles.tab).toMatchObject({ title: database.title, label: database.title }));
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => {
    await download(model);
  });
  await vi.waitFor(() => expect(ui.titles.toolbar).toBe(invoice.row.title));
});

it("updates a restored tab from an explicit row-only load and hides it on denial without expanding the parent", async () => {
  const single = { ...selection, rowId: invoice.row.id };
  const server = fakeProjection([{ type: "schema", ...selection, properties: [titleProperty], role: "full" }, invoice]);
  const fetch = vi.spyOn(server.transport, "page");
  const { model, replica, close } = await device(server.transport, undefined, { catalog: [{ ...page(database.id), kind: "database" }] });
  cleanups.push(close);
  openModel.mockResolvedValue(model);
  const scene = encodeScene("account", {
    navigation: opened(),
    docked: true,
    inspector: false,
    inspectorTabs: {},
    expanded: [],
    collapsed: [],
    compactPage: false,
    focus: false,
  });
  const ui = titleUI();
  await ui.show(restoreScene(scene, "account", (id) => pages.has(id))!.state.navigation);
  await vi.waitFor(() => expect(ui.titles.toolbar).toBe(database.title));
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => {
    expect(await model.loadForViewing(single, new AbortController(), () => true)).toBe("current");
  });
  await vi.waitFor(() => expect(ui.titles.tab).toMatchObject({ title: invoice.row.title, label: invoice.row.title }));
  await act(async () => {
    await model.setCells(single, invoice.row.id, { [titleProperty.id]: "Edited offline" });
  });
  await vi.waitFor(() => expect(ui.titles.toolbar).toBe("Edited offline"));
  expect(await replica.read("SELECT row_scope FROM database_selections")).toEqual([{ row_scope: invoice.row.id }]);
  server.fault(() => {
    throw new ConnectionError("forbidden", { status: 403 });
  });
  await act(async () => {
    expect(await model.refresh(single)).toBe("unavailable");
  });
  await vi.waitFor(() => expect(ui.titles.toolbar).toBe("mobileSidebar.accessLost"));
  expect(fetch.mock.calls.map(([scope]) => scope)).toEqual([single, single]);
});

it("keeps the tab on the newest row while respecting a row-only catalog", async () => {
  const { model, server } = await fixture();
  await download(model);
  const single = { ...selection, rowId: invoice.row.id };
  const fetch = vi.spyOn(server.transport, "page");
  const shared = titleUI(new Map([[invoice.row.id, { ...page(invoice.row.id), kind: "row", parentId: database.id }]]));
  const full = titleUI();
  await shared.show(opened());
  await full.show(opened());
  await vi.waitFor(() => {
    expect(full.titles.toolbar).toBe(invoice.row.title);
    expect(shared.titles.toolbar).toBe("mobileSidebar.accessLost");
  });
  expect(fetch).not.toHaveBeenCalled();
  server.snapshot(database.id, [{ type: "schema", ...selection, properties: [titleProperty], role: "viewer" }, namedRow(invoice.row.id, "New name")]);
  server.nextFrames([], 2);
  await act(async () => {
    await download(model, single);
  });
  await vi.waitFor(() => {
    expect(full.titles.toolbar).toBe("New name");
    expect(shared.titles.toolbar).toBe("New name");
  });
  expect(fetch.mock.calls.map(([scope]) => scope)).toEqual([single]);
});

it("conceals the row and database titles when sync removes the row from a still readable database", async () => {
  const { model, server } = await fixture();
  await download(model);
  const ui = titleUI();
  await ui.show(opened());
  await vi.waitFor(() => expect(ui.titles.toolbar).toBe(invoice.row.title));
  server.next([
    { op: "remove", key: mobileDatabaseFrameKey(invoice) },
    { op: "upsert", key: mobileDatabaseFrameKey(receipt), frame: { ...receipt, after: null } },
  ]);
  await act(async () => {
    expect(await model.refresh(selection)).toBe("current");
  });
  await vi.waitFor(() => expect(ui.titles.tab).toMatchObject({ title: "mobileSidebar.accessLost", label: "mobileSidebar.accessLost" }));
});

it.each(["denied projection", "grant reset"] as const)("conceals both titles after a %s", async (loss) => {
  const { model, server, replica } = await fixture();
  await download(model);
  const ui = titleUI();
  await ui.show(opened());
  await vi.waitFor(() => expect(ui.titles.toolbar).toBe(invoice.row.title));
  await act(async () => {
    if (loss === "grant reset") await replica.write((tx) => markReset(tx, "grants_changed"));
    else {
      server.fault(() => {
        throw new ConnectionError("api_error", { status: 403 });
      });
      expect(await model.refresh(selection)).toBe("unavailable");
    }
  });
  await vi.waitFor(() => expect(ui.titles.toolbar).toBe("mobileSidebar.accessLost"));
});

it("keeps the active tab's back and forward history titles current without duplicate reads on rerender", async () => {
  const { model, server } = await fixture();
  await download(model);
  const observe = model.observeRowTitle.bind(model);
  const stops: ReturnType<typeof vi.fn<() => void>>[] = [];
  const observed = vi.spyOn(model, "observeRowTitle").mockImplementation((...args) => {
    const stop = vi.fn(observe(...args));
    stops.push(stop);
    return stop;
  });
  const navigation = updatePane(makeWindow(), "main", (pane) => {
    const behind = follow(pane, target(invoice.row.id));
    const current = follow(behind, { type: "page", id: database.id });
    return stepHistory(follow(current, target(receipt.row.id)), -1);
  });
  const ui = titleUI();
  await ui.show(navigation);
  await vi.waitFor(() => expect(ui.titles.back[0]).toBe(invoice.row.title));
  await vi.waitFor(() => expect(ui.titles.forward[0]).toBe(receipt.row.title));
  expect(observed.mock.calls.map(([, id]) => id)).toEqual([invoice.row.id, receipt.row.id]);
  await ui.show({ ...navigation });
  expect(observed).toHaveBeenCalledTimes(2);
  server.nextFrames([namedRow(invoice.row.id, "Updated invoice")]);
  await act(async () => {
    await model.refresh(selection);
  });
  await vi.waitFor(() => expect(ui.titles.back[0]).toBe("Updated invoice"));
  await ui.show(updatePane(navigation, "main", (pane) => openTab(pane)));
  expect(ui.titles.back).toEqual([]);
  expect(ui.titles.forward).toEqual([]);
  expect(stops.map((stop) => stop.mock.calls.length)).toEqual([1, 1]);
});

it("observes only the nearest 20 history entries in either direction and keeps their original indices", async () => {
  const { model } = await fixture();
  const observed = vi.spyOn(model, "observeRowTitle");
  const navigation = updatePane(makeWindow(), "main", (pane) => {
    for (let index = 1; index < 49; index++) pane = follow(pane, target("history-row-" + index));
    return stepHistory(pane, -24);
  });
  const ui = titleUI();
  await ui.show(navigation);
  const tab = shownTab(navigation.main);
  const backIndices = Array.from({ length: 20 }, (_, index) => 23 - index);
  const forwardIndices = Array.from({ length: 20 }, (_, index) => 25 + index);
  expect(historyEntries(tab, "back").map(({ id }) => id)).toEqual(backIndices.map((index) => "history:" + index));
  expect(historyEntries(tab, "forward").map(({ id }) => id)).toEqual(forwardIndices.map((index) => "history:" + index));
  expect(observed.mock.calls.map(([, id]) => id)).toEqual([24, ...backIndices, ...forwardIndices].map((index) => "history-row-" + index));
});
