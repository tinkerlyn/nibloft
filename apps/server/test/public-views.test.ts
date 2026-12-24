import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import type { DatabaseData, DatabaseProperty, PublicLinkInfo, ViewConfig } from "@nibloft/shared";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { attachments, databaseViews, pages, publicLinks, users } from "../src/db/schema.js";

let app: FastifyInstance;
let boris: Client;
let anon: Client;
let ws: string;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  anon = new Client(app);
  ws = await boris.personalWorkspace();
});

type Row = { id: string };
const createDb = async (title: string, parentId: string | null = null): Promise<DatabaseData> =>
  (await boris.post("/api/databases", { workspaceId: ws, parentId, title })).json().database;
const addProp = async (db: string, name: string, type: string, config = {}): Promise<DatabaseProperty> => {
  const res = await boris.post(`/api/databases/${db}/properties`, { name, type, config });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().property;
};
const addRow = async (db: DatabaseData, title: string, values: Record<string, unknown> = {}): Promise<Row> => {
  const res = await boris.post(`/api/databases/${db.id}/rows`, { values: { [db.properties[0]!.id]: title, ...values } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().row;
};
const setView = (id: string, config: ViewConfig) =>
  app.db
    .update(databaseViews)
    .set({ config: config as Record<string, unknown>, syncClock: Math.floor(Math.random() * 1e9) })
    .where(eq(databaseViews.id, id))
    .run();
const addView = async (db: string, name: string, type: string, config: ViewConfig): Promise<string> => {
  const { view } = (await boris.post(`/api/databases/${db}/views`, { name, type })).json();
  setView(view.id, config);
  return view.id;
};
const publish = async (page: string, body: object = {}): Promise<PublicLinkInfo> => {
  const res = await boris.put(`/api/pages/${page}/public-link`, body);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().link;
};
const read = async (token: string, db: string, query = "") => {
  const res = await anon.get(`/api/public/${token}/databases/${db}${query}`);
  expect(res.statusCode, res.body).toBe(200);
  return { database: res.json().database as DatabaseData, body: res.body };
};
const status = async (path: string) => (await anon.get(path)).statusCode;

/** Tasks with a public flag and a budget: the first view hides both, and shows only the public ones. */
async function roadmap(parentId: string | null = null) {
  const db = await createDb("Roadmap", parentId);
  const open = await addProp(db.id, "Shown", "checkbox");
  const budget = await addProp(db.id, "SecretBudget", "number");
  const stage = await addProp(db.id, "Stage", "select", { options: [{ id: "now", name: "Now", color: "blue" }] });
  const pub = await addRow(db, "Dark mode", { [open.id]: true, [budget.id]: 4242, [stage.id]: "now" });
  const hidden = await addRow(db, "Buy a rival", { [open.id]: false, [budget.id]: 777777, [stage.id]: "now" });
  const view = db.views[0]!.id;
  const config: ViewConfig = {
    columns: [open, budget].map((p) => ({ propertyId: p.id, hidden: true })),
    filters: [{ propertyId: open.id, operator: "checked" }],
    sorts: [{ propertyId: budget.id, direction: "desc" }],
    calculations: { [budget.id]: "sum" },
  };
  setView(view, config);
  return { db, open, budget, stage, pub, hidden, view, config };
}

describe("a public link to a database", () => {
  it("sends only the rows and columns of the published view", async () => {
    const r = await roadmap();
    const all = await addView(r.db.id, "Internal", "table", {});
    const link = await publish(r.db.id);
    expect(link.wholeDatabases).toBe(false);
    expect(link.databases[0]!.views.map((v) => [v.id, v.published])).toEqual([
      [r.view, true],
      [all, false],
    ]);

    const { database, body } = await read(link.token, r.db.id);
    expect(database.rows.map((x) => x.title)).toEqual(["Dark mode"]);
    expect(database.views.map((v) => v.id)).toEqual([r.view]);
    expect(database.views[0]!.rowIds).toEqual([r.pub.id]);
    expect(database.rows[0]!.values[r.stage.id]).toBe("now");
    for (const secret of ["Buy a rival", "SecretBudget", "4242", "Internal", r.hidden.id, r.budget.id, r.open.id, await boris.id()])
      expect(body).not.toContain(secret);
  });

  it("answers 404 for everything under a row it leaves out", async () => {
    const r = await roadmap();
    const under = async (row: Row) => {
      const child = await boris.createPage(ws, "Notes", row.id);
      const file = `file-${row.id}`;
      app.db.insert(attachments).values({ id: file, pageId: row.id, filename: "plan.txt", mimeType: "text/plain", size: 3 }).run();
      return { child, file };
    };
    const [inside, outside] = [await under(r.pub), await under(r.hidden)];
    const { token } = await publish(r.db.id);
    expect(await status(`/api/public/${token}/pages/${r.pub.id}`)).toBe(200);
    expect(await status(`/api/public/${token}/pages/${inside.child}`)).toBe(200);
    for (const path of [
      `pages/${r.hidden.id}`,
      `pages/${r.hidden.id}/file`,
      `pages/${r.hidden.id}/surface`,
      `pages/${outside.child}`,
      `attachments/${outside.file}`,
    ]) {
      expect(await status(`/api/public/${token}/${path}`), path).toBe(404);
    }
    const page = await anon.get(`/api/public/${token}/pages/${r.pub.id}`);
    expect(page.json().page.row.properties.map((p: DatabaseProperty) => p.id)).toContain(r.stage.id);
    expect(page.body).not.toMatch(/SecretBudget|4242/);
  });

  it("doesn't serve a file kept only in a hidden column", async () => {
    const db = await createDb("Contracts");
    const files = await addProp(db.id, "Files", "file");
    const row = await addRow(db, "Client");
    for (const id of ["in-cell", "in-page"])
      app.db
        .insert(attachments)
        .values({ id, pageId: row.id, filename: `${id}.txt`, mimeType: "text/plain", size: 3 })
        .run();
    const cell = ["in-cell", "in-page"].map((id) => ({ id, name: `${id}.txt`, size: 3, mimeType: "text/plain" }));
    const content = { type: "doc", content: [{ type: "fileAttachment", attrs: { url: "/api/attachments/in-page", name: "in-page.txt" } }] };
    app.db
      .update(pages)
      .set({ props: { [files.id]: cell }, contentJson: content })
      .where(eq(pages.id, row.id))
      .run();
    const { token } = await publish(db.id);
    const link = () => app.db.select().from(publicLinks).get()!;
    expect(link().views[db.id]).toEqual([db.views[0]!.id]);
    const served = async (id: string) => (await anon.get(`/api/public/${token}/attachments/${id}`)).json().error !== "not_found";
    const before = await served("in-cell");
    setView(db.views[0]!.id, { columns: [{ propertyId: files.id, hidden: true }] });
    expect(await served("in-cell")).toBe(false);
    // The page itself shows the other one.
    expect(await served("in-page")).toBe(before);
    const shown = (await anon.get(`/api/public/${token}/pages/${row.id}`)).body;
    expect(shown).toContain(`/api/public/${token}/attachments/in-page`);
    expect(shown).not.toContain("in-cell");
  });

  it("gives each row only the columns of the views that show it", async () => {
    const r = await roadmap();
    const costs = await addView(r.db.id, "Costs", "table", { filters: [{ propertyId: r.open.id, operator: "unchecked" }] });
    const link = await publish(r.db.id, { views: { [r.db.id]: [r.view, costs] } });
    const { database } = await read(link.token, r.db.id);
    const values = Object.fromEntries(database.rows.map((x) => [x.title, x.values[r.budget.id]]));
    expect(values).toEqual({ "Dark mode": undefined, "Buy a rival": 777777 });
    expect(database.views.map((v) => v.rowIds)).toEqual([[r.pub.id], [r.hidden.id]]);
    expect((await anon.get(`/api/public/${link.token}/pages/${r.pub.id}`)).body).not.toContain("SecretBudget");
  });

  it("follows the choice of views, and can publish everything", async () => {
    const r = await roadmap();
    const all = await addView(r.db.id, "Internal", "table", {});
    const { token } = await publish(r.db.id, { views: { [r.db.id]: [all] } });
    expect((await read(token, r.db.id)).database.rows).toHaveLength(2);
    await publish(r.db.id, { views: { [r.db.id]: [] } });
    expect((await read(token, r.db.id)).database).toMatchObject({ rows: [], views: [] });
    expect(await status(`/api/public/${token}/pages/${r.pub.id}`)).toBe(404);
    // A view deleted since publishes nothing, and the others don't take its place.
    await publish(r.db.id, { views: { [r.db.id]: [all] } });
    await boris.delete(`/api/databases/${r.db.id}/views/${all}`);
    expect((await read(token, r.db.id)).database.rows).toEqual([]);

    const whole = await publish(r.db.id, { wholeDatabases: true });
    expect(whole.token).toBe(token);
    const { database } = await read(token, r.db.id);
    expect(database.rows).toHaveLength(2);
    expect(database.properties.map((p) => p.id)).toContain(r.budget.id);
    expect(database.views[0]!.rowIds).toEqual([r.pub.id]);
    expect(await status(`/api/public/${token}/pages/${r.hidden.id}`)).toBe(200);
  });

  it("refuses views of another database, and changes nothing", async () => {
    const r = await roadmap();
    const other = await createDb("Other");
    const link = await publish(r.db.id);
    for (const views of [{ [r.db.id]: [other.views[0]!.id] }, { [other.id]: [other.views[0]!.id] }]) {
      expect((await boris.put(`/api/pages/${r.db.id}/public-link`, { views, wholeDatabases: true })).statusCode).toBe(404);
    }
    expect((await boris.get(`/api/pages/${r.db.id}/public-link`)).json().link).toEqual(link);
    expect((await boris.put(`/api/pages/${other.id}/public-link`, { views: { [other.id]: ["nope"] } })).statusCode).toBe(404);
    expect((await boris.get(`/api/pages/${other.id}/public-link`)).json().link).toBeNull();
  });

  it("follows changes to the view, its rows and its filters at once", async () => {
    const r = await roadmap();
    const { token } = await publish(r.db.id);
    const titles = async () => (await read(token, r.db.id)).database.rows.map((x) => x.title);
    expect(await titles()).toEqual(["Dark mode"]);
    await boris.patch(`/api/databases/${r.db.id}/rows/${r.hidden.id}`, { values: { [r.open.id]: true } });
    expect((await read(token, r.db.id)).database.views[0]!.rowIds).toEqual([r.hidden.id, r.pub.id]);
    await boris.patch(`/api/databases/${r.db.id}/rows/${r.pub.id}`, { values: { [r.open.id]: false } });
    expect(await titles()).toEqual(["Buy a rival"]);
    expect(await status(`/api/public/${token}/pages/${r.pub.id}`)).toBe(404);
    const saved = await boris.patch(`/api/databases/${r.db.id}/views/${r.view}`, { config: { ...r.config, filters: [] } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(await titles()).toHaveLength(2);
  });

  it("reads 'me' as the person who made the link, and as nobody once they are gone", async () => {
    const db = await createDb("Tasks");
    const who = await addProp(db.id, "Who", "person");
    const me = await boris.id();
    await addRow(db, "Mine", { [who.id]: [me] });
    await addRow(db, "Nobody's");
    const { token } = await publish(db.id);
    setView(db.views[0]!.id, { filters: [{ propertyId: who.id, operator: "not_contains", value: "me" }] });
    expect((await read(token, db.id)).database.rows.map((x) => x.title)).toEqual(["Nobody's"]);
    app.db.update(publicLinks).set({ createdBy: null }).run();
    expect((await read(token, db.id)).database.rows).toEqual([]);
    expect(app.db.select().from(users).all()).toHaveLength(1);
  });

  it("keeps a board and a timeline working when their columns are hidden", async () => {
    const r = await roadmap();
    const due = await addProp(r.db.id, "Due", "date");
    const [title, tags] = r.db.properties as [DatabaseProperty, DatabaseProperty];
    const hide = [tags, r.open, r.budget, r.stage, due].map((p) => ({ propertyId: p.id, hidden: true }));
    const board = await addView(r.db.id, "Board", "board", { columns: hide, filters: r.config.filters });
    const line = await addView(r.db.id, "Line", "timeline", { columns: hide, filters: r.config.filters });
    const { token } = await publish(r.db.id, { views: { [r.db.id]: [board] } });
    const one = (await read(token, r.db.id)).database;
    expect(one.properties.map((p) => p.id)).toEqual([title.id, r.stage.id]);
    expect(one.views[0]!.config).toMatchObject({ groupBy: r.stage.id, columns: [{ propertyId: r.stage.id, hidden: true }] });
    await publish(r.db.id, { views: { [r.db.id]: [line] } });
    const two = (await read(token, r.db.id)).database;
    expect(two.properties.map((p) => p.id)).toEqual([title.id, due.id]);
    expect(two.views[0]!.config.dateProperty).toBe(due.id);
  });
});

describe("relations, rollups and formulas", () => {
  it("name and count only published rows", async () => {
    const page = await boris.createPage(ws, "Site");
    const tasks = await roadmap(page);
    const projects = await createDb("Projects", page);
    const rel = await addProp(projects.id, "Tasks", "relation", { databaseId: tasks.db.id });
    const sum = await addProp(projects.id, "Total", "rollup", { relationPropertyId: rel.id, targetPropertyId: tasks.budget.id, rollupFunction: "sum" });
    const count = await addProp(projects.id, "Count", "formula", { expression: 'prop("Tasks").length()' });
    await addRow(projects, "P1", { [rel.id]: [tasks.pub.id, tasks.hidden.id] });
    const { token } = await publish(page);
    const { database, body } = await read(token, projects.id);
    const row = database.rows[0]!;
    expect(row.values[rel.id]).toEqual([tasks.pub.id]);
    expect(row.values[sum.id]).toMatchObject({ value: 4242 });
    expect(row.values[count.id]).toMatchObject({ value: 1 });
    expect(Object.keys(database.related)).toEqual([tasks.pub.id]);
    // The formula's text and the rollup's target would name columns that are not published.
    for (const secret of ["Buy a rival", tasks.hidden.id, "SecretBudget", "length()"]) expect(body).not.toContain(secret);
    // Hidden relation: nothing is said of the related rows.
    setView(projects.views[0]!.id, { columns: [{ propertyId: rel.id, hidden: true }] });
    const hidden = await read(token, projects.id);
    expect(hidden.database.related).toEqual({});
    expect(hidden.body).not.toContain("Dark mode");
    expect(hidden.database.rows[0]!.values[count.id]).toMatchObject({ value: 1 });
  });

  it("filters by a relation to a database the link doesn't publish, without naming it", async () => {
    const clients = await createDb("Clients");
    const acme = await addRow(clients, "Acme");
    const db = await createDb("Work");
    const rel = await addProp(db.id, "Client", "relation", { databaseId: clients.id });
    await addRow(db, "Theirs", { [rel.id]: [acme.id] });
    await addRow(db, "Other");
    setView(db.views[0]!.id, { filters: [{ propertyId: rel.id, operator: "contains", value: "acme" }] });
    const { token } = await publish(db.id);
    const { database, body } = await read(token, db.id);
    expect(database.rows.map((x) => x.title)).toEqual(["Theirs"]);
    expect(body).not.toMatch(/acme/i);
  });
});

describe("a public link to a page with databases", () => {
  const block = (attrs: object) => ({ type: "databaseBlock", attrs });
  const setContent = (page: string, content: object[]) =>
    app.db
      .update(pages)
      .set({ contentJson: { type: "doc", content } })
      .where(eq(pages.id, page))
      .run();

  it("publishes the views of its databases, linked views included, and lets each be left out", async () => {
    const page = await boris.createPage(ws, "Site");
    const r = await roadmap(page);
    const own = await addView(r.db.id, "Internal", "table", {});
    const linked = await boris.get(`/api/databases/${r.db.id}?page=${page}&block=b1`);
    expect(linked.statusCode).toBe(200);
    const linkedView = linked.json().database.views[0].id;
    setContent(page, [block({ id: "b1", pageId: r.db.id, linked: true })]);
    const link = await publish(page);
    expect(link.databases[0]!.views.map((v) => v.published)).toEqual([true, true]);
    await publish(page, { views: { [r.db.id]: [r.view] } });

    // The block shows the other row: that one is published too, with the block's columns only.
    setView(linkedView, {
      filters: [{ propertyId: r.open.id, operator: "unchecked" }],
      columns: [r.budget, r.open].map((p) => ({ propertyId: p.id, hidden: true })),
    });
    const placed = await read(link.token, r.db.id, `?page=${page}&block=b1`);
    expect(placed.database.rows.map((x) => x.title)).toEqual(["Buy a rival"]);
    expect(placed.body).not.toMatch(/SecretBudget|777777/);
    expect((await read(link.token, r.db.id)).database.rows.map((x) => x.title)).toEqual(["Dark mode"]);
    expect(await status(`/api/public/${link.token}/pages/${r.hidden.id}`)).toBe(200);
    expect(own).toBeTruthy();
  });

  it("a view placed on a row's page publishes no other row", async () => {
    const r = await roadmap();
    const { token } = await publish(r.db.id);
    await boris.get(`/api/databases/${r.db.id}?page=${r.pub.id}&block=b1`);
    app.db.update(databaseViews).set({ config: {} }).where(eq(databaseViews.ownerBlockId, "b1")).run();
    const placed = await read(token, r.db.id, `?page=${r.pub.id}&block=b1`);
    expect(placed.database.rows.map((x) => x.title)).toEqual(["Dark mode"]);
    expect(placed.database.rows[0]!.values).not.toHaveProperty(r.budget.id);
    expect(await status(`/api/public/${token}/pages/${r.hidden.id}`)).toBe(404);
  });

  it("links and mentions of a row left out don't give its title, and calendars need their date column", async () => {
    const page = await boris.createPage(ws, "Site");
    const r = await roadmap(page);
    const due = await addProp(r.db.id, "Due", "date");
    setContent(page, [
      { type: "pageLink", attrs: { pageId: r.hidden.id, title: "Buy a rival" } },
      { type: "calendarBlock", attrs: { sources: [{ databaseId: r.db.id, propertyId: null, color: "red" }] } },
    ]);
    const { token } = await publish(page);
    const get = async () => await anon.get(`/api/public/${token}/pages/${page}`);
    expect((await get()).body).not.toMatch(/Buy a rival/);
    expect((await get()).json().page.content.content[1].attrs.sources).toEqual([{ databaseId: r.db.id, propertyId: due.id, color: "red" }]);
    setView(r.view, { ...r.config, columns: [...r.config.columns!, { propertyId: due.id, hidden: true }] });
    expect((await get()).json().page.content.content[1].attrs.sources).toEqual([]);
  });

  it("a row shared by its own link keeps its properties, unless its page hides them", async () => {
    const r = await roadmap();
    const { token } = await publish(r.hidden.id);
    const get = async () => (await anon.get(`/api/public/${token}/pages/${r.hidden.id}`)).json().page;
    expect((await get()).row.values[r.budget.id]).toBe(777777);
    await boris.patch(`/api/pages/${r.hidden.id}`, { propertiesView: "hidden" });
    expect((await get()).row).toBeNull();
    expect(await status(`/api/public/${token}/databases/${r.db.id}`)).toBe(404);
  });
});

describe("people who edit a published view", () => {
  it("are told it is public, until the link goes or ends", async () => {
    const r = await roadmap();
    await addView(r.db.id, "Internal", "table", {});
    const get = () => boris.get(`/api/databases/${r.db.id}`);
    const before = await get();
    expect(before.json().database).not.toHaveProperty("publicViews");
    await publish(r.db.id);
    const after = await get();
    expect(after.json().database.publicViews).toEqual([r.view]);
    expect(after.headers.etag).not.toBe(before.headers.etag);
    app.db
      .update(publicLinks)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .run();
    expect((await get()).json().database).not.toHaveProperty("publicViews");
  });
});
