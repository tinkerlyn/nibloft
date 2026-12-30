import { randomUUID } from "node:crypto";
import { orderedColumns, THIS_PAGE, type DatabaseData, type DatabaseProperty, type ViewColumn, type ViewConfig, type ViewFilter } from "@nibloft/shared";
import type { ArrangedSection } from "@nibloft/shared/page-arrangement";
import type { PresentationDocument, PresentationSection, PropertyShow, ShowWhen } from "@nibloft/shared/presentation";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { columnsByHand, settledColumns, shownFor } from "../src/conditional-columns.js";
import { databaseViews, pages, surfaceItems, surfaceScopes } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let space: string;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password", locale: "en" });
  space = (await boris.post("/api/workspaces", { name: "Team" })).json().workspace.id;
});
afterEach(() => app.close());

const ok = (res: LightMyRequestResponse) => {
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const createDb = async (title: string, parentId: string | null = null): Promise<DatabaseData> =>
  ok(await boris.post("/api/databases", { workspaceId: space, parentId, title })).database;
const addProp = async (db: string, name: string, type: string, config = {}): Promise<DatabaseProperty> =>
  ok(await boris.post(`/api/databases/${db}/properties`, { name, type, config })).property;
const addRow = async (db: DatabaseData, title: string, values: Record<string, unknown> = {}): Promise<string> =>
  ok(await boris.post(`/api/databases/${db.id}/rows`, { values: { [db.properties[0]!.id]: title, ...values } })).row.id;
const share = async (page: string, who: Client, role = "viewer") => ok(await boris.put(`/api/pages/${page}/shares`, { userId: await who.id(), role }));

const on = (property: { id: string }, ...isAnyOf: string[]): ShowWhen => ({ propertyId: property.id, isAnyOf });
const section = (id: string, items: [DatabaseProperty, PropertyShow?][], when?: ShowWhen): PresentationSection => ({
  id,
  kind: "properties",
  title: id,
  folded: false,
  ...(when && { when }),
  items: items.map(([{ id }, show = "always"]) => ({ propertyId: id, show })),
});
const doc = (properties: PresentationDocument["properties"], ...main: PresentationSection[]): PresentationDocument => ({
  format: 1,
  layouts: main.length ? [{ id: "l", name: "Internal layout", tabs: [{ id: "t", name: "Internal tab", main, side: [] }] }] : [],
  properties,
});
const save = async (db: string, document: PresentationDocument | null, who = boris) => {
  const url = `/api/databases/${db}/presentation`;
  return ok(await who.put(url, { baseVersion: ok(await who.get(url)).version, document }));
};

/** Items of two projects, WEB and APP, with a kind. */
async function tracker(parentId: string | null = null) {
  const projects = await createDb("Projects", parentId);
  const [web, other] = [await addRow(projects, "Web"), await addRow(projects, "App")];
  const db = await createDb("Items", parentId);
  const project = await addProp(db.id, "Project", "relation", { databaseId: projects.id });
  const kind = await addProp(db.id, "Kind", "select", {
    options: ["bug", "idea"].map((id) => ({ id, name: `${id} kind`, color: "red" })),
  });
  const browser = await addProp(db.id, "Browser", "text");
  const notes = await addProp(db.id, "Notes", "text");
  return { projects, web, other, db, project, kind, browser, notes };
}
type Tracker = Awaited<ReturnType<typeof tracker>>;

const addView = async ({ db }: Tracker, name: string, config: ViewConfig = {}) => {
  const { view } = ok(await boris.post(`/api/databases/${db.id}/views`, { name, type: "table" }));
  ok(await boris.patch(`/api/databases/${db.id}/views/${view.id}`, { config }));
  return view.id as string;
};
const columnsOf = (view: string) => (app.db.select().from(databaseViews).where(eq(databaseViews.id, view)).get()!.config as ViewConfig).columns ?? [];
const trash = (id: string) => void app.db.update(pages).set({ deletedAt: new Date() }).where(eq(pages.id, id)).run();
const auto = (property: { id: string }) => ({ propertyId: property.id, hidden: true, auto: true });

describe("a column with a condition, in the views", () => {
  const contains = ({ project }: Tracker, rowIds: string[]) => ({ simpleFilters: [{ propertyId: project.id, operator: "contains" as const, rowIds }] });
  const patchView = async ({ db }: Tracker, view: string, columns: ViewColumn[], config: ViewConfig = {}) =>
    ok(await boris.patch(`/api/databases/${db.id}/views/${view}`, { config: { ...config, columns } }));
  /** What the web and the iPad send when somebody switches a column on or off: the whole list, in the order they show. */
  const press = async (it: Tracker, view: string, { id }: DatabaseProperty, config: ViewConfig = {}) => {
    const { database } = ok(await boris.get(`/api/databases/${it.db.id}`));
    const columns = orderedColumns(database.properties, columnsOf(view)).map(({ col }) => (col.propertyId === id ? { ...col, hidden: !col.hidden } : col));
    await patchView(it, view, columns, config);
  };
  const hides = (view: string, { id }: { id: string }) => columnsOf(view).some((column) => column.propertyId === id && column.hidden);

  it("is hidden in every view that isn't filtered to its rows, listed there or not, and comes back with its place and width", async () => {
    const it = await tracker();
    const own = it.db.views[0]!.id;
    const [web, app, both] = [
      await addView(it, "WEB", contains(it, [it.web])),
      await addView(it, "APP", contains(it, [it.other])),
      await addView(it, "Both", contains(it, [it.web, it.other])),
    ];
    const list = [{ propertyId: it.notes.id }, { propertyId: it.browser.id, width: 200 }, { propertyId: it.kind.id }];
    const listed = await addView(it, "Listed", { columns: list });
    const listedWeb = await addView(it, "Listed, WEB", { ...contains(it, [it.web]), columns: list });
    const put = await addView(it, "Hidden by hand", { columns: [{ propertyId: it.browser.id, hidden: true }] });
    const all = [own, web, app, both, listed, listedWeb, put];

    await save(it.db.id, doc({ [it.browser.id]: on(it.project, it.web) }));
    expect(all.map((view) => hides(view, it.browser))).toEqual([true, false, true, true, true, false, true]);
    expect([own, web].map(columnsOf)).toEqual([[auto(it.browser)], []]);
    expect(columnsOf(listed)).toEqual([list[0], { ...auto(it.browser), width: 200, placed: true }, list[2]]);
    // Also made afterwards, and saved again: nothing is added twice.
    const later = ok(await boris.post(`/api/databases/${it.db.id}/views`, { name: "Later", type: "board" })).view;
    expect(later.config.columns).toEqual([auto(it.browser)]);
    const copy = ok(await boris.post(`/api/databases/${it.db.id}/views`, { name: "Copy", type: "table", duplicateOf: web })).view;
    expect(copy.config.columns).toBeUndefined();
    // For the other project now, and for both.
    await save(it.db.id, doc({ [it.browser.id]: on(it.project, it.other) }));
    expect(all.map((view) => hides(view, it.browser))).toEqual([true, true, false, true, true, true, true]);
    await save(it.db.id, doc({ [it.browser.id]: on(it.project, it.web, it.other) }));
    expect(all.map((view) => hides(view, it.browser))).toEqual([true, false, false, false, true, false, true]);
    await save(it.db.id, null);
    expect([own, web, app, both, later.id].map(columnsOf)).toEqual([[], [], [], [], []]);
    expect([listed, listedWeb].map(columnsOf)).toEqual([list, list]);
    expect(columnsOf(put)).toEqual([{ propertyId: it.browser.id, hidden: true }]);
  });

  it("is a person's from the moment they show, hide or resize it, whatever is saved later", async () => {
    const it = await tracker();
    const filter = contains(it, [it.web]);
    const own = it.db.views[0]!.id;
    const web = await addView(it, "WEB", filter);
    const other = await addView(it, "Other");
    const limited = (...projects: string[]) => save(it.db.id, doc({ [it.browser.id]: on(it.project, ...projects) }));
    await limited(it.web);
    // Shown, then hidden again by hand: exactly what the server had written, and yet somebody's choice.
    await press(it, own, it.browser);
    expect(hides(own, it.browser)).toBe(false);
    await limited(it.web, it.other);
    expect(hides(own, it.browser)).toBe(false);
    await press(it, own, it.browser);
    // Hidden by hand where the filter shows it, and shown where it is hidden.
    await press(it, web, it.browser, filter);
    await press(it, other, it.browser);
    // Something else changed in the view: the choices stay.
    for (const view of [own, other]) await press(it, view, it.notes);
    for (const next of [() => limited(it.other), () => limited(it.web), () => save(it.db.id, null)]) {
      await next();
      expect([own, web, other].map((view) => hides(view, it.browser))).toEqual([true, true, false]);
    }
    expect([own, web, other].flatMap(columnsOf).filter((column) => column.auto || column.placed)).toEqual([]);
    // Listed only because another column was changed: nobody said anything of this one.
    await patchView(it, web, [], filter);
    await limited(it.web);
    await press(it, web, it.notes, filter);
    await limited(it.other);
    expect(hides(web, it.browser)).toBe(true);
    // Resized where it shows: it stays there when the condition is for others.
    await patchView(it, web, [], filter);
    await limited(it.web);
    await patchView(it, web, [{ propertyId: it.browser.id, width: 300 }], filter);
    await limited(it.other);
    expect(hides(web, it.browser)).toBe(false);
    // Without its condition for a while: with the next one it is hidden like any other column.
    await save(it.db.id, null);
    await limited(it.other);
    expect(hides(web, it.browser)).toBe(true);
  });

  it("isn't marked by a client", async () => {
    const it = await tracker();
    const view = it.db.views[0]!.id;
    const mine = { propertyId: it.notes.id, hidden: true };
    await patchView(it, view, [mine]);
    await patchView(it, view, [{ ...mine, auto: true, placed: true }, auto(it.kind), { propertyId: it.browser.id, placed: true }]);
    expect(columnsOf(view)).toEqual([mine, { propertyId: it.browser.id }]);
    // Taken from another view of a database whose column has a condition: the server's there too.
    await save(it.db.id, doc({ [it.browser.id]: on(it.kind, "bug") }));
    const next = await addView(it, "Next");
    await patchView(it, next, []);
    await patchView(it, next, [auto(it.browser)]);
    await save(it.db.id, null);
    expect(columnsOf(next)).toEqual([]);
  });

  it("shows again when the column its condition asks about is deleted or gets another type", async () => {
    const it = await tracker();
    const view = await addView(it, "Listed", { columns: [{ propertyId: it.browser.id, width: 150 }, { propertyId: it.kind.id }] });
    const conditions = { [it.browser.id]: on(it.kind, "bug"), [it.notes.id]: on(it.project, it.web) };
    await save(it.db.id, doc(conditions));
    const both = () => [it.db.views[0]!.id, view].map((id) => [hides(id, it.browser), hides(id, it.notes)]);
    expect(both()).toEqual([
      [true, true],
      [true, true],
    ]);
    const kind = `/api/databases/${it.db.id}/properties/${it.kind.id}`;
    ok(await boris.patch(kind, { type: "text" }));
    expect(both()).toEqual([
      [false, true],
      [false, true],
    ]);
    ok(await boris.delete(kind));
    ok(await boris.delete(`/api/databases/${it.db.id}/properties/${it.project.id}`));
    const shown = [
      [false, false],
      [false, false],
    ];
    expect(both()).toEqual(shown);
    // Saved again as it is, and with a condition that works.
    await save(it.db.id, doc(conditions));
    expect(both()).toEqual(shown);
    const seen = await addProp(it.db.id, "Seen", "checkbox");
    await save(it.db.id, doc({ ...conditions, [it.browser.id]: on(seen, "true") }));
    expect(both()).toEqual([
      [true, false],
      [true, false],
    ]);
    // A kind of links takes its columns along.
    const [parent] = ok(await boris.put(`/api/databases/${it.db.id}/structure`, { subItems: true })).properties.filter(
      (property: DatabaseProperty) => property.config.role === "parent",
    );
    const task = await addRow(it.db, "Task");
    await save(it.db.id, doc({ [it.notes.id]: on(parent, task) }));
    expect(both().map(([, notes]) => notes)).toEqual([true, true]);
    ok(await boris.put(`/api/databases/${it.db.id}/structure`, { subItems: false }));
    expect(both().map(([, notes]) => notes)).toEqual([false, false]);
  });

  it("tells before saving in how many views it is hidden and in how many it stays", async () => {
    const it = await tracker();
    const preview = async (document: PresentationDocument, who = boris) =>
      ok(await who.post(`/api/databases/${it.db.id}/presentation/preview`, { document })).columns;
    await addView(it, "WEB", { ...contains(it, [it.web]), columns: [{ propertyId: it.browser.id }] });
    await addView(it, "APP", contains(it, [it.other]));
    const put = await addView(it, "Hidden by hand", { columns: [{ propertyId: it.browser.id, hidden: true }] });
    // On a page that Alice can't read.
    const host = await boris.createPage(space, "Host");
    ok(await boris.post(`/api/databases/${it.db.id}/views`, { name: "Placed", type: "table", owner: { pageId: host, blockId: "block" } }));
    await share(it.db.id, alice, "editor");
    await share(it.projects.id, alice);
    const web = doc({ [it.browser.id]: on(it.project, it.web) });
    const before = app.db.select().from(databaseViews).all();
    expect(await preview(web)).toEqual([{ propertyId: it.browser.id, hidden: 3, kept: 1 }]);
    expect(await preview(web, alice)).toEqual([{ propertyId: it.browser.id, hidden: 2, kept: 1 }]);
    expect(app.db.select().from(databaseViews).all()).toEqual(before);
    await save(it.db.id, web);
    expect(
      app.db
        .select()
        .from(databaseViews)
        .all()
        .filter(({ id }) => hides(id, it.browser)).length,
    ).toBe(3 + 1);
    // Nothing of a condition that stays as it is.
    expect(await preview(web)).toEqual([]);
    expect(await preview(doc({ [it.browser.id]: on(it.project, it.other), [it.notes.id]: on(it.kind, "bug") }))).toEqual([
      { propertyId: it.browser.id, hidden: 1, kept: 1 },
      { propertyId: it.notes.id, hidden: 5, kept: 0 },
    ]);
    expect(hides(put, it.notes)).toBe(false);
    // Asked and refused like saving.
    const url = `/api/databases/${it.db.id}/presentation/preview`;
    expect((await boris.post(url, { document: doc({ [it.browser.id]: on({ id: "gone" }, "x") }) })).statusCode).toBe(400);
    ok(await boris.patch(`/api/pages/${it.db.id}`, { locked: true }));
    const refused = await boris.post(url, { document: web });
    expect(refused.statusCode).toBe((await boris.put(`/api/databases/${it.db.id}/presentation`, { baseVersion: 1, document: web })).statusCode);
    expect(refused.statusCode).not.toBe(200);
  });

  /** Two clients and saves in any order, on the rule alone. The web keeps what it sent until something is saved. */
  it("keeps every choice made by hand in random sequences of edits and saves", () => {
    let seed = 278;
    const pick = (count: number) => (seed = (seed * 48271) % 2147483647) % count;
    const ids = ["a", "b", "c", "d", "e"];
    const properties = ids.map((id, position) => ({ id, name: id, type: "text", config: {}, position })) as DatabaseProperty[];
    for (let round = 0; round < 1500; round++) {
      let stored: ViewColumn[] = [];
      let tab: ViewColumn[] = [];
      let document = null as PresentationDocument | null;
      let order = ids;
      // Of each column: hidden or shown by hand since it has its condition; hidden by hand without one.
      const choice = new Map<string, boolean>();
      const shown = new Map<string, boolean>();
      const settle = (next: PresentationDocument | null) => {
        for (const id of ids) {
          const [had, has] = [document?.properties[id], next?.properties[id]];
          if (has && !had && !choice.get(id)) choice.delete(id);
          if (has) shown.set(id, pick(2) === 0);
        }
        const limited = Object.keys(next?.properties ?? {}).map((id) => ({ id, fresh: !document?.properties[id], shown: shown.get(id)! }));
        [stored, document] = [settledColumns(stored, limited), next];
        tab = stored;
      };
      for (let step = 0; step < 14; step++) {
        const id = ids[pick(ids.length)]!;
        const action = pick(6);
        if (action < 2) {
          const properties = { ...document?.properties };
          if (action === 0 || !properties[id]) properties[id] = { propertyId: "by", isAnyOf: [String(step)] };
          else delete properties[id];
          settle(pick(8) ? { format: 1, layouts: [], properties } : null);
        } else {
          let columns = orderedColumns(properties, pick(2) ? tab : stored).map(({ col }) => col);
          if (action < 4) {
            columns = columns.map((column) => (column.propertyId === id ? { ...column, hidden: !column.hidden } : column));
            choice.set(id, !!columns.find((column) => column.propertyId === id)!.hidden);
          } else if (action === 4) columns.push(...columns.splice(pick(columns.length), 1));
          // Another client leaves out what it doesn't know.
          if (pick(4) === 0) columns = columns.map(({ auto: _auto, placed: _placed, ...column }) => column);
          tab = columns;
          order = columns.map(({ propertyId }) => propertyId);
          stored = columnsByHand(stored, columns, document);
        }
        for (const id of ids) {
          const expected = choice.get(id) ?? (document?.properties[id] ? !shown.get(id) : false);
          expect(!!stored.find((column) => column.propertyId === id)?.hidden, `round ${round}, step ${step}, ${id}`).toBe(expected);
        }
      }
      settle(null);
      expect(orderedColumns(properties, stored).map(({ prop }) => prop.id)).toEqual(order);
      expect(stored.some((column) => column.auto || column.placed)).toBe(false);
    }
  });

  it("knows the project of a view on its page, and of a filter by its title", async () => {
    const it = await tracker();
    const block = { pageId: it.web, blockId: "block" };
    const linked = ok(await boris.post(`/api/databases/${it.db.id}/views`, { name: "Here", type: "table", owner: block })).view.id as string;
    ok(
      await boris.patch(`/api/databases/${it.db.id}/views/${linked}`, {
        config: { filters: [{ propertyId: it.project.id, operator: "contains", rowIds: [THIS_PAGE] }] },
      }),
    );
    const titled = (value: string) => ({ filters: [{ propertyId: it.project.id, operator: "contains" as const, value }] });
    const [web, app, none] = [await addView(it, "Web", titled(" wéb ")), await addView(it, "App", titled("app")), await addView(it, "None", titled("nothing"))];
    const document = doc({ [it.browser.id]: on(it.project, it.web) });
    await save(it.db.id, document);
    expect([linked, web, app, none].map(columnsOf)).toEqual([[], [], [auto(it.browser)], [auto(it.browser)]]);
    // Another project whose title contains the text: the view shows its items too.
    const second = await addRow(it.projects, "Web shop");
    await save(it.db.id, document);
    expect(columnsOf(web)).toEqual([auto(it.browser)]);
    // One in the trash shows nothing any more.
    trash(second);
    await save(it.db.id, document);
    expect(columnsOf(web)).toEqual([]);
  });

  it("says nothing to the person saving of projects they can't read", async () => {
    const it = await tracker();
    const secret = await addRow(it.projects, "Web, secret");
    await share(it.db.id, alice, "full");
    await share(it.web, alice);
    const view = await addView(it, "Web", { filters: [{ propertyId: it.project.id, operator: "contains", value: "web" }] });
    await save(it.db.id, doc({ [it.browser.id]: on(it.project, it.web) }), alice);
    expect(columnsOf(view)).toEqual([]);
    await share(secret, alice);
    await save(it.db.id, doc({ [it.browser.id]: on(it.project, it.web) }), alice);
    expect(columnsOf(view)).toEqual([auto(it.browser)]);
  });
});

describe("whether a view shows only rows that meet a condition", () => {
  const when: ShowWhen = { propertyId: "by", isAnyOf: ["a", "b"] };
  const shows = (type: string, config: Partial<ViewConfig>, condition = when, page: string | null = null) =>
    shownFor(config, condition, { id: "by", type: type as "select" }, page, (text) => (text === "both" ? ["a", "b"] : text === "more" ? ["a", "c"] : []));
  const filter = (operator: ViewFilter["operator"], value?: string, propertyId = "by"): ViewFilter => ({ propertyId, operator, value });

  it("holds for a filter on one of its values, by type", () => {
    for (const [type, operator] of [
      ["select", "is"],
      ["status", "is"],
      ["multi_select", "contains"],
      ["person", "contains"],
    ] as const) {
      expect(shows(type, { filters: [filter(operator, "a")] }), type).toBe(true);
      expect(shows(type, { filters: [filter(operator, "c")] }), type).toBe(false);
      expect(shows(type, { filters: [filter(operator)] }), type).toBe(false);
      expect(shows(type, { filters: [filter(operator === "is" ? "is_not" : "not_contains", "c")] }), type).toBe(false);
    }
    // A filter on categories of a status allows the options in them, which have to be among the values.
    const options = (["a", "b", "c"] as const).map((id) => ({ id, name: id, color: "gray" as const, group: id === "c" ? ("cancelled" as const) : ("done" as const) }));
    const inCategory = (operator: "is" | "is_not", ...categories: NonNullable<ViewFilter["categories"]>) =>
      shownFor({ filters: [{ propertyId: "by", operator, categories }] }, when, { id: "by", type: "status", config: { options } }, null, () => []);
    expect(inCategory("is", "done")).toBe(true);
    expect(inCategory("is", "cancelled")).toBe(false);
    expect(inCategory("is", "done", "cancelled")).toBe(false);
    expect(inCategory("is", "backlog")).toBe(false);
    expect(inCategory("is_not", "cancelled")).toBe(false);
    // "Me" is somebody else for each reader.
    expect(shows("person", { filters: [filter("contains", "me")] })).toBe(false);
    const ticked = { propertyId: "by", isAnyOf: ["true"] };
    expect(shows("checkbox", { filters: [filter("checked")] }, ticked)).toBe(true);
    expect(shows("checkbox", { filters: [filter("unchecked")] }, ticked)).toBe(false);
    expect(shows("checkbox", { filters: [filter("unchecked")] }, { ...ticked, isAnyOf: ["false"] })).toBe(true);
  });

  it("holds for a relation by its rows, this page, or every title that fits", () => {
    const rows = (...rowIds: string[]) => ({ filters: [{ propertyId: "by", operator: "contains" as const, rowIds }] });
    expect(shows("relation", rows("a"))).toBe(true);
    expect(shows("relation", rows("a", "b"))).toBe(true);
    expect(shows("relation", rows("a", "c"))).toBe(false);
    expect(shows("relation", rows(THIS_PAGE))).toBe(false);
    expect(shows("relation", rows(THIS_PAGE), when, "b")).toBe(true);
    expect(shows("relation", rows(THIS_PAGE), when, "c")).toBe(false);
    expect(shows("relation", { filters: [filter("contains", "both")] })).toBe(true);
    expect(shows("relation", { filters: [filter("contains", "more")] })).toBe(false);
    expect(shows("relation", { filters: [filter("contains", "none")] })).toBe(false);
  });

  it("needs a filter that all rows pass", () => {
    const [mine, other] = [filter("is", "a"), filter("is", "x", "other")];
    expect(shows("select", {})).toBe(false);
    expect(shows("select", { filters: [other] })).toBe(false);
    expect(shows("select", { filters: [mine, other] })).toBe(true);
    expect(shows("select", { filters: [mine, other], filterMode: "or" })).toBe(false);
    expect(shows("select", { filters: [mine, filter("is", "b")], filterMode: "or" })).toBe(true);
    expect(shows("select", { filters: [other], filterMode: "or", simpleFilters: [mine] })).toBe(true);
    // Its column is gone, or can't control any more: the page shows the property on every row, and so does a table.
    expect(shows("text", {})).toBe(true);
    expect(shownFor({}, when, undefined, null, () => [])).toBe(true);
  });
});

describe("what the page of a row is told", () => {
  it("lets only people arrange the pages who may change the columns, whatever they may do with a row", async () => {
    const { db } = await tracker();
    const row = await addRow(db, "Crash");
    const url = `/api/databases/${db.id}/presentation`;
    const may = async (who: Client) => (await who.put(url, { baseVersion: ok(await boris.get(url)).version, document: doc({}) })).statusCode === 200;
    expect(await may(boris)).toBe(true);
    await share(row, alice, "full");
    expect(await may(alice)).toBe(false);
    await share(db.id, alice, "viewer");
    expect(await may(alice)).toBe(false);
    await share(db.id, alice, "editor");
    expect(await may(alice)).toBe(true);
    ok(await boris.patch(`/api/pages/${db.id}`, { locked: true }));
    for (const who of [boris, alice]) expect(await may(who)).toBe(false);
  });

  it("names the rows of conditions to those who can read them", async () => {
    const it = await tracker();
    const hidden = await addRow(it.projects, "Hidden project");
    await save(it.db.id, doc({ [it.browser.id]: on(it.project, it.web, hidden) }));
    await share(it.db.id, alice, "editor");
    const related = async (who: Client) => ok(await who.get(`/api/databases/${it.db.id}`)).database.related;
    expect(Object.keys(await related(boris)).sort()).toEqual([it.web, hidden].sort());
    expect(await related(alice)).toEqual({});
    await share(it.projects.id, alice);
    expect(await related(alice)).toEqual(await related(boris));
  });
});

describe("a public page", () => {
  const visitor = () => new Client(app);
  const publish = async (page: string, body = {}) => ok(await boris.put(`/api/pages/${page}/public-link`, body)).link.token as string;

  it("sends nothing of what a condition, a section or 'never' hides, and shows the rest in its sections", async () => {
    const it = await tracker();
    const [steps, internal, empty] = [
      await addProp(it.db.id, "Steps", "text"),
      await addProp(it.db.id, "Internal", "text"),
      await addProp(it.db.id, "Unfilled", "text"),
    ];
    const values = { [it.browser.id]: "value-browser", [steps.id]: "value-steps", [internal.id]: "value-internal", [it.notes.id]: "value-notes" };
    const bug = await addRow(it.db, "Bug", { ...values, [it.kind.id]: "bug" });
    const idea = await addRow(it.db, "Idea", { ...values, [it.kind.id]: "idea" });
    await save(
      it.db.id,
      doc(
        { [it.browser.id]: on(it.kind, "bug") },
        section("For bugs", [[steps]], on(it.kind, "bug")),
        section("General", [[it.notes], [internal, "never"], [empty, "filled"], [it.browser]]),
      ),
    );
    const rest = [...it.db.properties.slice(1), it.project, it.kind].map(({ id }) => id);
    for (const token of [await publish(it.db.id), await publish(it.db.id, { wholeDatabases: true })]) {
      const page = async (id: string) => ok(await visitor().get(`/api/public/${token}/pages/${id}`)).page;
      const outline = (sections: ArrangedSection[]) => sections.map(({ title, propertyIds }) => [title, ...propertyIds]);
      const [ofBug, ofIdea] = [await page(bug), await page(idea)];
      expect(outline(ofBug.row.sections)).toEqual([
        ["For bugs", steps.id],
        ["General", it.notes.id, it.browser.id],
        ["", ...rest],
      ]);
      expect(outline(ofIdea.row.sections)).toEqual([
        ["General", it.notes.id],
        ["", ...rest],
      ]);
      for (const text of ["value-internal", "Internal", "For bugs", "value-browser", "value-steps", steps.id, it.browser.id])
        expect(JSON.stringify(ofIdea), text).not.toContain(text);
      for (const text of ["value-internal", "Internal"]) expect(JSON.stringify(ofBug), text).not.toContain(text);
      const table = ok(await visitor().get(`/api/public/${token}/databases/${it.db.id}`)).database as DatabaseData;
      const cells = (id: string) => Object.values(table.rows.find((row) => row.id === id)!.values).filter((value) => String(value).startsWith("value-"));
      expect(cells(idea)).toEqual(["value-notes"]);
      expect(cells(bug).sort()).toEqual(expect.arrayContaining(["value-notes", "value-steps"]));
      // Hidden on every row: the column isn't there.
      expect(table.properties.map(({ name }) => name)).not.toContain("Internal");
      expect(JSON.stringify(table)).not.toMatch(/value-internal|Internal layout|Internal tab|For bugs|"auto"/);
    }
  });

  it("shows what it always did where the layout has a header and a side column, and tells nothing of either", async () => {
    const it = await tracker();
    const link = await addProp(it.db.id, "Spec", "url");
    const values = { [it.browser.id]: "value-browser", [it.notes.id]: "value-notes", [link.id]: "https://example.com/spec" };
    const [bug, idea] = [await addRow(it.db, "Bug", { ...values, [it.kind.id]: "bug" }), await addRow(it.db, "Idea", { ...values, [it.kind.id]: "idea" })];
    const lists = [section("Main", [[it.notes]]), section("Beside", [[it.browser], [link, "never"]])];
    const conditions = { [it.browser.id]: on(it.kind, "bug") };
    const token = await publish(it.db.id);
    const pages = async () => {
      const all = await Promise.all([bug, idea].map(async (id) => ok(await visitor().get(`/api/public/${token}/pages/${id}`)).page));
      // The addresses of files and the like are made anew; nothing here has any.
      return all.map((page) => JSON.stringify(page));
    };
    await save(it.db.id, doc(conditions, ...lists));
    const before = await pages();
    const plain = doc(conditions, ...lists);
    await save(it.db.id, {
      ...plain,
      layouts: [
        {
          ...plain.layouts[0]!,
          header: { icon: "none", cover: false, pinned: [it.browser.id, link.id, it.notes.id] },
          tabs: [{ id: "t", name: "Internal tab", main: [lists[0]!], side: [lists[1]!, { id: "links", kind: "links", title: "", folded: false }] }],
        },
      ],
    });
    const after = await pages();
    expect(after).toEqual(before);
    // With tabs, everything of all of them is on one page, in their order. Neither their names nor what they hold besides is told.
    const single = (kind: "text" | "comments" | "backlinks") => ({ id: kind, kind, title: `Internal ${kind}`, folded: false });
    await save(it.db.id, {
      ...plain,
      layouts: [
        {
          ...plain.layouts[0]!,
          tabs: [
            { id: "t1", name: "Internal first", main: [single("comments"), lists[0]!], side: [] },
            { id: "t2", name: "Internal second", main: [single("text")], side: [lists[1]!] },
            { id: "t3", name: "Internal third", main: [single("backlinks"), section("Internal section", [], on(it.kind, "bug"))], side: [] },
          ],
        },
      ],
    });
    const tabbed = await pages();
    expect(tabbed).toEqual(before);
    expect(tabbed.join()).not.toMatch(/Internal|"t[123]"|tabs|layout/);
    expect(after[0]).toContain("value-browser");
    for (const hidden of ["value-browser", it.browser.id, "example.com/spec", link.id, "Beside"]) expect(after[1], hidden).not.toContain(hidden);
    expect(after.join()).not.toMatch(/example\.com\/spec|pinned/);
  });

  it("sends a property whose condition holds under a link to views, though their tables hide the column", async () => {
    const it = await tracker();
    const values = { [it.browser.id]: "value-browser", [it.notes.id]: "value-notes" };
    const [bug, idea] = [await addRow(it.db, "Bug", { ...values, [it.kind.id]: "bug" }), await addRow(it.db, "Idea", { ...values, [it.kind.id]: "idea" })];
    const token = await publish(it.db.id);
    const page = async (id: string) => (await visitor().get(`/api/public/${token}/pages/${id}`)).body;
    const table = async () => ok(await visitor().get(`/api/public/${token}/databases/${it.db.id}`)).database as DatabaseData;
    await save(it.db.id, doc({ [it.browser.id]: on(it.kind, "bug") }));
    expect(await page(bug)).toContain("value-browser");
    expect(await page(idea)).not.toMatch(new RegExp(`value-browser|${it.browser.id}`));
    const { views, rows } = await table();
    expect(views[0]!.config.columns).toEqual([{ propertyId: it.browser.id, hidden: true }]);
    expect(rows.filter((row) => it.browser.id in row.values).map(({ id }) => id)).toEqual([bug]);
    // Hidden by hand there: that keeps it from visitors, also after another save.
    const view = it.db.views[0]!.id;
    for (const hidden of [false, true])
      ok(await boris.patch(`/api/databases/${it.db.id}/views/${view}`, { config: { columns: [{ ...auto(it.browser), hidden }] } }));
    await save(it.db.id, doc({ [it.browser.id]: on(it.kind, "bug", "idea") }));
    for (const body of [await page(bug), await page(idea), JSON.stringify(await table())]) expect(body).not.toContain("value-browser");
  });

  it("doesn't tell when a row was made or changed where a column that says so is hidden", async () => {
    const it = await tracker();
    ok(await boris.put("/api/admin/settings", { pageTypes: { whiteboard: true } }));
    const [made, edited] = [await addProp(it.db.id, "Made", "created_time"), await addProp(it.db.id, "Edited", "last_edited_time")];
    await addProp(it.db.id, "Reads it", "formula", { expression: 'prop("Made")' });
    const parent = await createDb("Reports");
    const linked = await addProp(parent.id, "Items", "relation", { databaseId: it.db.id });
    await addProp(parent.id, "Latest", "rollup", { relationPropertyId: linked.id, targetPropertyId: made.id, rollupFunction: "show_original" });
    const [bug, idea] = await Promise.all(
      ["bug", "idea"].map(async (kind) => {
        const body = { pageType: "whiteboard", values: { [it.db.properties[0]!.id]: kind, [it.kind.id]: kind } };
        return ok(await boris.post(`/api/databases/${it.db.id}/rows`, body)).row.id as string;
      }),
    );
    const report = await addRow(parent, "Report", { [linked.id]: [idea] });
    for (const id of [bug, idea]) {
      const surface = ok(await boris.get(`/api/pages/${id}/surface`));
      const item = {
        id: randomUUID(),
        scopeId: surface.scopes[0].id,
        type: "sticky",
        order: "a0",
        payload: { rect: [0, 0, 100, 100], text: "Note", color: "yellow", size: 16 },
      };
      const operation = { opId: randomUUID(), ...surface.epoch, baseSeq: surface.seq, mutations: [{ op: "create", item }] };
      expect(ok(await boris.post(`/api/pages/${id}/surface/ops`, { operations: [operation] })).results).toMatchObject([{ outcome: "applied" }]);
    }
    // Two moments that nothing else has: the row's, and those of its drawing, which follow them.
    const [createdAt, updatedAt] = [new Date("2031-03-04T05:06:07.089Z"), new Date("2032-04-05T06:07:08.091Z")];
    for (const id of [bug, idea]) app.db.update(pages).set({ createdAt, updatedAt }).where(eq(pages.id, id)).run();
    for (const table of [surfaceScopes, surfaceItems]) app.db.update(table).set({ createdAt, updatedAt }).run();
    const root = await boris.createPage(space, "All of it");
    for (const id of [it.db.id, parent.id]) ok(await boris.post(`/api/pages/${id}/move`, { parentId: root, position: 0 }));
    const token = await publish(root, { includeSubpages: true, wholeDatabases: true });
    const bodies = async (id: string) => {
      const at = `/api/public/${token}`;
      const surface = ok(await visitor().get(`${at}/pages/${id}/surface`));
      const paths = [
        "",
        `/pages/${id}`,
        `/pages/${id}/surface`,
        `/pages/${id}/surface/scopes/${surface.scopes[0].id}/items`,
        `/databases/${parent.id}`,
        `/pages/${report}`,
      ];
      const table = ok(await visitor().get(`${at}/databases/${it.db.id}`)).database as DatabaseData;
      const answers = await Promise.all(paths.map(async (path) => visitor().get(at + path)));
      expect(answers.map((answer) => answer.statusCode)).toEqual(paths.map(() => 200));
      return [...answers.map((answer) => answer.body), JSON.stringify(table.rows.find((row) => row.id === id))];
    };
    const told = /2031-03-0|2032-04-0|19302\d{8}|19649\d{8}/;
    expect((await bodies(idea)).map((body) => told.test(body))).toEqual([false, true, true, true, true, true, true]);
    const never = (column: DatabaseProperty) => doc({}, section("s", [[column, "never"]]));
    for (const document of [
      doc({ [made.id]: on(it.kind, "bug"), [edited.id]: on(it.kind, "bug") }),
      doc({}, section("s", [[made], [edited]], on(it.kind, "bug"))),
      doc({ [edited.id]: on(it.kind, "bug") }, section("s", [[made, "never"]])),
    ]) {
      await save(it.db.id, document);
      for (const body of await bodies(idea)) expect(body).not.toMatch(told);
    }
    await save(it.db.id, doc({ [made.id]: on(it.kind, "bug"), [edited.id]: on(it.kind, "bug") }));
    expect((await bodies(bug)).slice(1, 4).every((body) => told.test(body))).toBe(true);
    // One of the two alone: a row that nobody has changed was last edited when it was made.
    app.db.update(pages).set({ updatedAt: createdAt }).where(eq(pages.id, idea)).run();
    await save(it.db.id, never(made));
    const page = ok(await visitor().get(`/api/public/${token}/pages/${idea}`)).page;
    expect(page.updatedAt).toBe("");
    const row = ok(await visitor().get(`/api/public/${token}/databases/${it.db.id}`)).database.rows.find(({ id }: { id: string }) => id === idea);
    expect([row.createdAt, row.updatedAt]).toEqual(["", ""]);
  });

  it("still filters and sorts by hidden values, and names no group by them", async () => {
    const it = await tracker();
    const level = await addProp(it.db.id, "Level", "select", {
      options: ["high", "low"].map((id) => ({ id: `opt-${id}`, name: `Level ${id}`, color: "red" })),
    });
    const rank = await addProp(it.db.id, "Rank", "number");
    const row = (title: string, kind: string, of: string, at: number) => addRow(it.db, title, { [it.kind.id]: kind, [level.id]: of, [rank.id]: at });
    const [first, second] = [await row("Second", "idea", "opt-high", 7710202), await row("First", "idea", "opt-high", 7710101)];
    const shown = await row("Third", "bug", "opt-high", 7710303);
    await row("Left out", "bug", "opt-low", 7710404);
    const view = it.db.views[0]!.id;
    const config: ViewConfig = {
      filters: [{ propertyId: level.id, operator: "is", value: "opt-high" }],
      sorts: [{ propertyId: rank.id, direction: "asc" }],
      groupBy: level.id,
      groupOrder: ["opt-low", "opt-high"],
      columns: [level, rank].map(({ id }) => ({ propertyId: id })),
    };
    ok(await boris.patch(`/api/databases/${it.db.id}/views/${view}`, { type: "board", config }));
    const token = await publish(it.db.id);
    const read = async () => ok(await visitor().get(`/api/public/${token}/databases/${it.db.id}`)).database as DatabaseData;
    // A board has a column for every option.
    expect(JSON.stringify(await read())).toContain("Level low");
    await save(it.db.id, doc({ [level.id]: on(it.kind, "bug"), [rank.id]: on(it.kind, "bug") }));
    const partly = await read();
    expect(partly.views[0]!.rowIds).toEqual([second, first, shown]);
    expect(partly.views[0]!.config).toMatchObject({ groupBy: level.id, groupOrder: ["opt-high"] });
    expect(partly.rows.filter((row) => level.id in row.values || rank.id in row.values).map(({ id }) => id)).toEqual([shown]);
    expect(JSON.stringify(partly)).not.toMatch(/Level low|7710101|7710202/);

    await save(
      it.db.id,
      doc(
        {},
        section("s", [
          [level, "never"],
          [rank, "never"],
        ]),
      ),
    );
    const never = await read();
    expect(never.views[0]!.rowIds).toEqual([second, first, shown]);
    expect(never.views[0]!.config.groupBy).toBeNull();
    for (const text of [level.id, rank.id, "Level high", "7710303"]) expect(JSON.stringify(never), text).not.toContain(text);
  });

  it("counts a link that visitors can't follow as an empty cell", async () => {
    const it = await tracker();
    const item = await addRow(it.db, "Item", { [it.project.id]: [it.web] });
    await save(it.db.id, doc({ [it.browser.id]: on(it.project, it.web) }, section("s", [[it.project, "filled"], [it.browser]])));
    const { row } = ok(await visitor().get(`/api/public/${await publish(item)}/pages/${item}`)).page;
    // The condition holds, and nothing says by which project.
    expect(row.sections[0].propertyIds).toEqual([it.browser.id]);
    expect(JSON.stringify(row)).not.toContain(it.web);
  });
});

it("copies the arrangement with the database, for its own columns and views", async () => {
  const parent = await boris.createPage(space, "Everything");
  const it = await tracker(parent);
  await save(it.db.id, doc({ [it.browser.id]: on(it.kind, "bug") }, section("Bugs", [[it.notes, "filled"]], on(it.kind, "bug"))));
  const page = ok(await boris.post(`/api/pages/${parent}/duplicate`)).page.id as string;
  const list = ok(await boris.get(`/api/workspaces/${space}/pages`)).pages as { id: string; parentId: string | null; title: string }[];
  const copyId = list.find((entry) => entry.parentId === page && entry.title === "Items")!.id;
  const { database: copy, presentation } = ok(await boris.get(`/api/databases/${copyId}`));
  const id = (name: string) => copy.properties.find((property: DatabaseProperty) => property.name === name)!.id as string;
  expect(id("Browser")).not.toBe(it.browser.id);
  const kind = { id: id("Kind") };
  expect(presentation.document.properties).toEqual({ [id("Browser")]: on(kind, "bug") });
  expect(presentation.document.layouts[0].tabs[0].main).toMatchObject([
    { title: "Bugs", when: on(kind, "bug"), items: [{ propertyId: id("Notes"), show: "filled" }] },
  ]);
  expect(copy.views[0].config.columns).toEqual([auto({ id: id("Browser") })]);
});
