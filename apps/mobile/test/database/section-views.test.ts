import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { rowDefaults } from "../../src/database/defaults";
import type { DatabaseTransport, ShownAt } from "../../src/database/model";
import { clearDatabaseProjections, clearSelection, purgeDatabasePage } from "../../src/database/model/purge";
import type { SectionShown } from "../../src/database/model/sectionViews";
import { selectionKey } from "../../src/database/model/selection";
import { mobileDatabaseFrameKey, mobileViewMembershipBasis, THIS_PAGE, type DatabaseViewInfo, type MobileDatabaseFrame, type ViewConfig } from "../../src/reuse/database";
import { purgeReplicaDerivedData } from "../../src/storage/base/purge";
import { page } from "../downloads/fixtures";
import { device, fakeProjection, follow, opened, property, row, selection, session } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => unknown)[] = [];
beforeEach(() => void vi.useRealTimers());
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** The items of projects: "source" is the database of the items, and the pages are rows of "projects". */
const project = property("project", "relation", "Project", { databaseId: "projects" });
const status = property("status", "select", "Status", { options: ["open", "done"].map((id) => ({ id, name: id, color: "gray" as const })) });
const schema = (properties = [property("name", "title"), project, status]): MobileDatabaseFrame => ({
  type: "schema",
  databaseId: selection.databaseId,
  database: opened,
  properties,
  role: "full",
});
const info = (id: string, type: DatabaseViewInfo["type"] = "table", config: ViewConfig = {}, position = 0): DatabaseViewInfo => ({ id, name: id, type, config, position });
const view = (...given: Parameters<typeof info>): MobileDatabaseFrame => ({ type: "view", view: info(...given) });
const namesThisPage = { filters: [{ propertyId: project.id, operator: "contains" as const, rowIds: [THIS_PAGE] }] };
const named = (id: string): MobileDatabaseFrame => ({
  type: "relatedRow",
  databaseId: "projects",
  raw: { id, title: id, values: {} },
  label: { title: id, databaseId: "projects", icon: null },
});
const frames = (): MobileDatabaseFrame[] => [
  schema(),
  view("all"),
  view("mine", "list", namesThisPage, 1),
  view("board", "board", { groupBy: status.id }, 2),
  { type: "relatedSchema", databaseId: "projects", properties: [property("title", "title")] },
  named("web"),
  named("shop"),
  row("menu", null, { project: ["web"], status: "open" }),
  row("stock", "menu", { project: ["shop"], status: "open" }),
  row("logo", "stock", { project: ["shop", "web"], status: "done" }),
  row("nobody", "logo", { status: "open" }),
];

type Section = NonNullable<DatabaseTransport["section"]>;
async function world(answer?: (ask: Parameters<Section>[0]) => DatabaseViewInfo | null, supported = true) {
  const projection = fakeProjection(frames());
  const asked: Parameters<Section>[0][] = [];
  const transport: DatabaseTransport = {
    ...projection.transport,
    pinnedSession: () => session,
    supportsSections: () => supported,
    async section(ask) {
      asked.push(ask);
      return { view: answer!(ask) };
    },
  };
  const d = await device(transport, undefined, {
    catalog: ["projects", selection.databaseId].map((id) => ({ ...page(id), kind: "database" as const, role: "full" as const })),
  });
  cleanup.push(d.close);
  const observe = (viewId: string, given: { page?: string; within?: string } = {}) => {
    const seen: (SectionShown | undefined)[] = [];
    cleanup.push(d.model.sectionViews.observe(selection.databaseId, viewId, { page: "web", ...given }, (shown) => void seen.push(shown)));
    return seen;
  };
  const rows = async (viewId: string, section: ShownAt, group?: string) => {
    const handle = d.model.openView(selection, { viewId, section });
    try {
      return (await handle.read(0, 100, group))?.rows.map(({ row }) => row.id);
    } finally {
      handle.close();
    }
  };
  return {
    ...d,
    projection,
    asked,
    observe,
    rows,
    ask: (viewId: string, page = "web") =>
      d.model.sectionViews.ask(selection.databaseId, viewId, { host: "projects", page, section: "s" }, new AbortController().signal),
    kept: async () => (await d.replica.read<{ view_id: string }>("SELECT view_id FROM database_section_views ORDER BY view_id")).map(({ view_id }) => view_id),
    until: (check: () => unknown) => vi.waitFor(check, { interval: 5, timeout: 5000 }),
  };
}

describe("the rows of a view on the page of a row", () => {
  it("are those that name the page, in each group and also for a view that asks for it itself", async () => {
    const w = await world();
    await follow(w.model);
    const within = project.id;
    expect(await w.rows("all", { page: "web", within })).toEqual(["menu", "logo"]);
    expect(await w.rows("all", { page: "shop", within })).toEqual(["stock", "logo"]);
    expect(await w.rows("all", { page: "new", within })).toEqual([]);
    expect(await w.rows("board", { page: "web", within }, "open")).toEqual(["menu"]);
    expect(await w.rows("board", { page: "web", within }, "done")).toEqual(["logo"]);
    // A section that says nothing of the page shows everything, unless its view does.
    expect(await w.rows("all", { page: "web" })).toHaveLength(4);
    expect(await w.rows("mine", { page: "web" })).toEqual(["menu", "logo"]);
  });

  it("follow a change made on this iPad: one that names another page leaves", async () => {
    const w = await world();
    await follow(w.model);
    const handle = w.model.openView(selection, { viewId: "all", section: { page: "web", within: project.id } });
    cleanup.push(() => handle.close());
    expect((await handle.read())?.info.shownAt).toEqual({ page: "web", within: project.id });
    w.projection.nextFrames([row("menu", null, { project: ["shop"], status: "open" }), row("nobody", "logo", { project: ["web"], status: "open" })]);
    expect(await w.model.refresh(selection)).toBe("current");
    await w.until(async () => expect((await handle.read())?.rows.map(({ row }) => row.id)).toEqual(["logo", "nobody"]));
  });

  it("name the page when they are made there", async () => {
    const w = await world();
    await follow(w.model);
    const defaults = async (viewId: string, section: ShownAt, group?: string) => {
      const handle = w.model.openView(selection, { viewId, section });
      try {
        return rowDefaults((await handle.read())!.info, "me", 1, group);
      } finally {
        handle.close();
      }
    };
    expect(await defaults("all", { page: "web", within: project.id })).toMatchObject({ links: { project: ["web"] } });
    expect(await defaults("mine", { page: "shop" })).toMatchObject({ links: { project: ["shop"] } });
    expect(await defaults("board", { page: "web", within: project.id }, "done")).toMatchObject({ values: { status: "done" }, links: { project: ["web"] } });
    expect((await defaults("all", { page: "web" })).links ?? {}).toEqual({});
  });

  it("are not those of another view while the one of the section isn't known", async () => {
    const w = await world();
    await follow(w.model);
    expect(await w.rows("made", { page: "web" })).toBeUndefined();
    expect(await w.rows("made", { page: "web", within: project.id, view: info("made") })).toEqual(["menu", "logo"]);
  });
});

describe("a view that only the server can put in order", () => {
  /** Its list comes from the server, for all pages: this iPad can't work out the column it is sorted by. */
  async function ordered(config: ViewConfig = {}) {
    const w = await world();
    const byServer = property("plugin", "formula", "Tripled", { expression: 'serverOnly(prop("Name"))' });
    const sorted: ViewConfig = { ...config, sorts: [{ propertyId: byServer.id, direction: "asc" }] };
    const cells: Parameters<typeof row>[3] = { [byServer.id]: { value: { kind: "number", value: 1 }, partial: "plugin-function" } };
    w.projection.snapshot(selection.databaseId, [
      schema([property("name", "title"), project, status, byServer]),
      ...frames().filter(({ type }) => type !== "row" && type !== "schema"),
      view("sorted", "table", sorted, 3),
      row("menu", null, { project: ["web"] }, cells),
      row("stock", "menu", { project: ["shop"] }, cells),
      row("logo", "stock", { project: ["web"] }, cells),
    ]);
    const { transport } = w.model.sectionViews as unknown as { transport: DatabaseTransport };
    transport.supportsMembership = () => true;
    transport.membership = async (_selection, views) => ({
      evaluatedAt: 1,
      views: views.map((id) => ({ id, revision: "r".repeat(22), state: "listed", basis: mobileViewMembershipBasis(sorted), rows: ["stock", "logo", "menu"] })),
    });
    await follow(w.model);
    return async (section?: ShownAt) => {
      const handle = w.model.openView(selection, { viewId: "sorted", section });
      try {
        const { info, rows } = (await handle.read(0, 100))!;
        return { ordering: info.ordering, rows: rows.map(({ row }) => row.id), links: rowDefaults(info, "me", 1).links };
      } finally {
        handle.close();
      }
    };
  }

  it("has the rows of the page alone, in the server's order, and a row made there names the page", async () => {
    const read = await ordered();
    expect(await read()).toMatchObject({ ordering: "server", rows: ["stock", "logo", "menu"] });
    expect(await read({ page: "web", within: project.id })).toEqual({ ordering: "server", rows: ["logo", "menu"], links: { project: ["web"] } });
  });

  it("isn't in the order the server gave for no page, when it asks for this page itself", async () => {
    const read = await ordered(namesThisPage);
    expect(await read({ page: "web" })).toMatchObject({ ordering: "disabled" });
  });
});

describe("the view of a section", () => {
  it("is the one of the copy, which nobody is asked for", async () => {
    const w = await world();
    const seen = w.observe("board", { within: project.id });
    await w.until(() => expect(seen).toEqual([undefined]));
    await follow(w.model);
    await w.until(() => expect(seen.at(-1)).toMatchObject({ title: opened.title, view: { id: "board" }, made: false, columnGone: false, unsent: false }));
    expect(w.asked).toEqual([]);
  });

  it("says when its column is gone, or no relation any more", async () => {
    const w = await world();
    const seen = w.observe("all", { within: project.id });
    await follow(w.model);
    await w.until(() => expect(seen.at(-1)).toMatchObject({ columnGone: false }));
    w.projection.nextFrames([schema([property("name", "title"), property(project.id, "text"), status])]);
    await w.model.refresh(selection);
    await w.until(() => expect(seen.at(-1)).toMatchObject({ columnGone: true, view: { id: "all" } }));
  });

  it("is asked for when it was made for the section, and there again without a connection", async () => {
    const w = await world(() => info("made", "board", { groupBy: status.id }));
    await follow(w.model);
    const seen = w.observe("made");
    await w.until(() => expect(seen.at(-1)).toMatchObject({ made: true, view: undefined }));
    expect(await w.ask("made")).toBe(true);
    expect(w.asked).toEqual([{ databaseId: selection.databaseId, page: "web", section: "s" }]);
    await w.until(() => expect(seen.at(-1)).toMatchObject({ made: true, view: { id: "made", type: "board" } }));
    // On another page of the same database it is the same view.
    const other = w.observe("made", { page: "shop" });
    await w.until(() => expect(other).toMatchObject([{ view: { id: "made" } }]));
    // The same answer once more is no news.
    const before = seen.length;
    await w.ask("made");
    await new Promise((done) => setTimeout(done, 30));
    expect(seen).toHaveLength(before);
  });

  it("is null once it was deleted", async () => {
    const w = await world(() => null);
    await follow(w.model);
    const seen = w.observe("made");
    expect(await w.ask("made")).toBe(true);
    await w.until(() => expect(seen.at(-1)).toMatchObject({ view: null }));
  });

  it("is not kept when the section shows another one by now", async () => {
    const w = await world(() => info("next"));
    await follow(w.model);
    expect(await w.ask("made")).toBe(true);
    expect(await w.kept()).toEqual([]);
  });

  it.each([403, 404])("is forgotten when the server answers %i, and stays for any other failure", async (status) => {
    let failure: ConnectionError | undefined;
    const w = await world(() => {
      if (failure) throw failure;
      return info("made");
    });
    await follow(w.model);
    await w.ask("made");
    failure = new ConnectionError("api_error", { status: 500 });
    await expect(w.ask("made")).rejects.toBe(failure);
    expect(await w.kept()).toEqual(["made"]);
    failure = new ConnectionError("api_error", { status });
    expect(await w.ask("made")).toBe(false);
    expect(await w.kept()).toEqual([]);
  });

  it("is not asked for on a server that can't say, nor without a copy", async () => {
    const w = await world(() => info("made"), false);
    await follow(w.model);
    await expect(w.ask("made")).rejects.toMatchObject({ code: "update_server" });
    const none = await world(() => info("made"));
    await expect(none.ask("made")).rejects.toMatchObject({ code: "cancelled" });
    expect([...w.asked, ...none.asked]).toEqual([]);
  });

  it("isn't written into a copy that went while the server answered", async () => {
    let purge = async () => {};
    const w = await world(() => info("made"));
    await follow(w.model);
    purge = () => w.replica.write((tx) => purgeDatabasePage(tx, selection.databaseId));
    const section = w.model.sectionViews as unknown as { transport: DatabaseTransport };
    const ask = section.transport.section!;
    vi.spyOn(section.transport, "section").mockImplementation(async (...given) => {
      await purge();
      return ask(...given);
    });
    expect(await w.ask("made")).toBe(true);
    expect(await w.kept()).toEqual([]);
  });
});

describe("what is kept goes", () => {
  it.each([
    ["the shown database", selection.databaseId],
    ["the database of the page", "projects"],
    ["the page it was asked for", "web"],
  ])("with %s", async (_what, id) => {
    const w = await world(() => info("made"));
    await follow(w.model);
    await w.ask("made");
    await w.replica.write((tx) => purgeDatabasePage(tx, "elsewhere"));
    expect(await w.kept()).toEqual(["made"]);
    await w.replica.write((tx) => purgeDatabasePage(tx, id));
    expect(await w.kept()).toEqual([]);
  });

  it.each(["projects", "web"])("with %s, also when no item of the copy names it", async (id) => {
    const w = await world(() => info("made"));
    w.projection.snapshot(selection.databaseId, [schema(), view("all"), row("nobody", null, { status: "open" })]);
    await follow(w.model);
    await w.ask("made");
    expect(await w.kept()).toEqual(["made"]);
    await w.replica.write((tx) => purgeDatabasePage(tx, id));
    expect(await w.kept()).toEqual([]);
  });

  it("when the copy of the shown database is cleared, or all copies are", async () => {
    for (const all of [false, true]) {
      const w = await world(() => info("made"));
      await follow(w.model);
      await w.ask("made");
      expect(await w.kept()).toEqual(["made"]);
      await w.replica.write((tx) => (all ? clearDatabaseProjections(tx) : clearSelection(tx, selectionKey(selection))));
      expect(await w.kept()).toEqual([]);
    }
  });

  it("with everything else", async () => {
    const w = await world(() => info("made"));
    await follow(w.model);
    await w.ask("made");
    await w.replica.write((tx) => purgeReplicaDerivedData(tx));
    expect(await w.kept()).toEqual([]);
  });
});

it("a view deleted elsewhere is one to ask for, as the copy no longer has it", async () => {
  const w = await world();
  await follow(w.model);
  const seen = w.observe("all");
  await w.until(() => expect(seen.at(-1)).toMatchObject({ view: { id: "all" } }));
  w.projection.next([{ op: "remove", key: mobileDatabaseFrameKey(view("all")) }]);
  await w.model.refresh(selection);
  // The copy no longer knows it: the server is asked, and says that it is gone.
  await w.until(() => expect(seen.at(-1)).toMatchObject({ view: undefined, made: true }));
});
