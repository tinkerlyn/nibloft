import { THIS_PAGE, type DatabaseData, type DatabaseProperty, type ViewConfig, type ViewFilter } from "@nibloft/shared";
import type { ArrangedSection } from "@nibloft/shared/page-arrangement";
import type { PresentationDocument, PresentationSection, PropertyShow, ShowWhen } from "@nibloft/shared/presentation";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { shownFor } from "../src/conditional-columns.js";
import { databaseViews, pages } from "../src/db/schema.js";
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
  it("is put as hidden into every view that isn't filtered to its rows, and leaves with the condition", async () => {
    const it = await tracker();
    const own = it.db.views[0]!.id;
    const contains = (rowIds: string[]) => ({ simpleFilters: [{ propertyId: it.project.id, operator: "contains" as const, rowIds }] });
    const [web, app, both] = [
      await addView(it, "WEB", contains([it.web])),
      await addView(it, "APP", contains([it.other])),
      await addView(it, "Both", contains([it.web, it.other])),
    ];
    const byHand = await addView(it, "By hand", { columns: [{ propertyId: it.browser.id, width: 200 }] });
    const put = await addView(it, "Hidden by hand", { columns: [{ propertyId: it.browser.id, hidden: true }] });

    await save(it.db.id, doc({ [it.browser.id]: on(it.project, it.web) }));
    expect([own, web, app, both].map(columnsOf)).toEqual([[auto(it.browser)], [], [auto(it.browser)], [auto(it.browser)]]);
    expect([byHand, put].map(columnsOf)).toEqual([[{ propertyId: it.browser.id, width: 200 }], [{ propertyId: it.browser.id, hidden: true }]]);
    // Also made afterwards, and saved again: nothing is added twice.
    const later = ok(await boris.post(`/api/databases/${it.db.id}/views`, { name: "Later", type: "board" })).view;
    expect(later.config.columns).toEqual([auto(it.browser)]);
    const copy = ok(await boris.post(`/api/databases/${it.db.id}/views`, { name: "Copy", type: "table", duplicateOf: web })).view;
    expect(copy.config.columns).toBeUndefined();
    await save(it.db.id, doc({ [it.browser.id]: on(it.project, it.web, it.other) }));
    // Now it is for both projects.
    expect([own, web, app, both].map(columnsOf)).toEqual([[auto(it.browser)], [], [], []]);
    // Shown by somebody in one view: theirs from then on.
    ok(await boris.patch(`/api/databases/${it.db.id}/views/${own}`, { config: { columns: [{ ...auto(it.browser), hidden: false }] } }));
    await save(it.db.id, doc({ [it.browser.id]: on(it.project, it.web), [it.notes.id]: on(it.project, it.other) }));
    expect(columnsOf(own)).toEqual([{ propertyId: it.browser.id, hidden: false, auto: true }, auto(it.notes)]);
    expect([web, app].map(columnsOf)).toEqual([[auto(it.notes)], [auto(it.browser)]]);
    await save(it.db.id, null);
    expect([own, web, app, later.id].map(columnsOf)).toEqual([[{ propertyId: it.browser.id, hidden: false, auto: true }], [], [], []]);
    expect([byHand, put].map(columnsOf)).toEqual([[{ propertyId: it.browser.id, width: 200 }], [{ propertyId: it.browser.id, hidden: true }]]);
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
    expect(shows("text", { filters: [mine] })).toBe(false);
    expect(shownFor({ filters: [mine] }, when, undefined, null, () => [])).toBe(false);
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
