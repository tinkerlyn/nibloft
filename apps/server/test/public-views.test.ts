import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import type { DatabaseData, DatabaseProperty, PublicLinkInfo, ViewConfig } from "@nibloft/shared";
import { createFilePage } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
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

afterEach(() => {
  vi.useRealTimers();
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
const titles = async (token: string, db: string) => (await read(token, db)).database.rows.map((r) => r.title);
/** What visitors get of a row, as text: in its database, and on its page. */
const answers = async (token: string, db: string, row: Row) => {
  const page = await anon.get(`/api/public/${token}/pages/${row.id}`);
  expect(page.statusCode, page.body).toBe(200);
  return [(await read(token, db)).body, page.body];
};
const hidden = (...ids: string[]): ViewConfig => ({ columns: ids.map((propertyId) => ({ propertyId, hidden: true })) });
const setContent = (page: string, content: object[]) =>
  app.db
    .update(pages)
    .set({ contentJson: { type: "doc", content } })
    .where(eq(pages.id, page))
    .run();
const storeImage = async (pageId: string) => {
  const id = randomUUID();
  const bytes = Buffer.from("R0lGODlhAQABAAAAACwAAAAAAQABAAA=", "base64");
  await fileStore(app.config.dataDir).putBuffer(id, bytes, "image/gif");
  app.db.insert(attachments).values({ id, pageId, filename: "a.gif", mimeType: "image/gif", size: bytes.length }).run();
  return id;
};
const databaseBlock = (pageId: string, linkId: string) => ({ type: "databaseBlock", attrs: { pageId, linked: true, linkId } });

/** The budgets in `roadmap`. Answers are searched for them, so they have more digits than an id has in a row: no id contains one by chance. */
const BUDGET = 4242424242424;
const HIDDEN_BUDGET = 7777777777777;

/** Tasks with a public flag and a budget: the first view hides both, and shows only the public ones. */
async function roadmap(parentId: string | null = null) {
  const db = await createDb("Roadmap", parentId);
  const open = await addProp(db.id, "Shown", "checkbox");
  const budget = await addProp(db.id, "SecretBudget", "number");
  const stage = await addProp(db.id, "Stage", "select", { options: [{ id: "now", name: "Now", color: "blue" }] });
  const pub = await addRow(db, "Dark mode", { [open.id]: true, [budget.id]: BUDGET, [stage.id]: "now" });
  const hidden = await addRow(db, "Buy a rival", { [open.id]: false, [budget.id]: HIDDEN_BUDGET, [stage.id]: "now" });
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
    for (const secret of ["Buy a rival", "SecretBudget", String(BUDGET), "Internal", r.hidden.id, r.budget.id, r.open.id, await boris.id()])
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
    for (const secret of ["SecretBudget", String(BUDGET)]) expect(page.body).not.toContain(secret);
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
    expect(values).toEqual({ "Dark mode": undefined, "Buy a rival": HIDDEN_BUDGET });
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
    expect(row.values[sum.id]).toMatchObject({ value: BUDGET });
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

  it("publishes the views of its databases, linked views included, and lets each be left out", async () => {
    const page = await boris.createPage(ws, "Site");
    const r = await roadmap(page);
    const own = await addView(r.db.id, "Internal", "table", {});
    const linked = await boris.get(`/api/databases/${r.db.id}?page=${page}&block=b1`);
    expect(linked.statusCode).toBe(200);
    const linkedView = linked.json().database.views[0].id;
    setContent(page, [block({ linkId: "b1", pageId: r.db.id, linked: true })]);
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
    for (const secret of ["SecretBudget", String(HIDDEN_BUDGET)]) expect(placed.body).not.toContain(secret);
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
    expect((await get()).row.values[r.budget.id]).toBe(HIDDEN_BUDGET);
    await boris.patch(`/api/pages/${r.hidden.id}`, { propertiesView: "hidden" });
    expect((await get()).row).toBeNull();
    expect(await status(`/api/public/${token}/databases/${r.db.id}`)).toBe(404);
  });
});

describe("what is left out tells nothing of itself", () => {
  const option = (id: string, name: string) => ({ id, name, color: "blue" });

  it("options are named only when a published row has them, or a board shows a column for each", async () => {
    const page = await boris.createPage(ws, "Site");
    const db = await createDb("Tasks", page);
    const stage = await addProp(db.id, "Stage", "select", { options: [option("a", "Open"), option("b", "Secret stage")] });
    const labels = await addProp(db.id, "Labels", "multi_select", { options: [option("c", "Seen"), option("d", "Secret label")] });
    const row = await addRow(db, "One", { [stage.id]: "a", [labels.id]: ["c"] });
    await addRow(db, "Two", { [stage.id]: "b", [labels.id]: ["d"] });
    const filters: ViewConfig["filters"] = [{ propertyId: stage.id, operator: "is", value: "a" }];
    setView(db.views[0]!.id, { filters });
    // A rollup sends the options of the column it lists.
    const projects = await createDb("Projects", page);
    const rel = await addProp(projects.id, "Tasks", "relation", { databaseId: db.id });
    await addProp(projects.id, "Stages", "rollup", { relationPropertyId: rel.id, targetPropertyId: stage.id, rollupFunction: "show_original" });
    const project = await addRow(projects, "P1", { [rel.id]: [row.id] });

    const { token } = await publish(page);
    for (const body of [...(await answers(token, db.id, row)), ...(await answers(token, projects.id, project))]) {
      expect(body).toContain("Open");
      expect(body).not.toMatch(/Secret (stage|label)/);
    }
    const board = await addView(db.id, "Board", "board", { groupBy: stage.id, filters });
    await publish(page, { views: { [db.id]: [board] } });
    const { body } = await read(token, db.id);
    expect(body).toContain("Secret stage");
    expect(body).not.toContain("Secret label");
  });

  it("a view's groups are not named after the values of rows left out", async () => {
    const db = await createDb("Orders");
    const client = await addProp(db.id, "Client", "text");
    await addRow(db, "One", { [client.id]: "Acme" });
    await addRow(db, "Two", { [client.id]: "Secret client" });
    const groups = ["Secret client", "Acme"];
    const config: ViewConfig = {
      filters: [{ propertyId: db.properties[0]!.id, operator: "is", value: "One" }],
      groupOrder: groups,
      collapsedGroups: groups,
      subGroupOrder: groups,
      collapsedSubGroups: groups,
    };
    const { token } = await publish(db.id);
    setView(db.views[0]!.id, { ...config, groupBy: client.id });
    const grouped = await read(token, db.id);
    expect(grouped.body).not.toContain("Secret client");
    expect(grouped.database.views[0]!.config).toMatchObject({ groupOrder: ["Acme"], collapsedGroups: ["Acme"], subGroupOrder: [] });
    // The groups of a column stay in the settings of a view that isn't grouped any more.
    setView(db.views[0]!.id, { ...config, groupBy: null });
    expect((await read(token, db.id)).body).not.toContain("Secret client");
  });

  it("a formula's error doesn't name the columns it reads", async () => {
    const page = await boris.createPage(ws, "Site");
    const db = await createDb("Quotes", page);
    const cost = await addProp(db.id, "Secret cost", "number");
    const broken = await addProp(db.id, "Broken", "formula", { expression: 'prop("Secret cost") + 1' });
    const row = await addRow(db, "One");
    await boris.delete(`/api/databases/${db.id}/properties/${cost.id}`);
    const projects = await createDb("Projects", page);
    const rel = await addProp(projects.id, "Quotes", "relation", { databaseId: db.id });
    await addProp(projects.id, "All", "rollup", { relationPropertyId: rel.id, targetPropertyId: broken.id, rollupFunction: "show_original" });
    const project = await addRow(projects, "P1", { [rel.id]: [row.id] });
    expect((await boris.get(`/api/databases/${projects.id}`)).body).toContain("Secret cost");
    const { token } = await publish(page);
    for (const body of [...(await answers(token, db.id, row)), ...(await answers(token, projects.id, project))]) {
      expect(body).toContain('"kind":"error"');
      expect(body).not.toContain("Secret cost");
    }
  });

  it("a row's page doesn't tell its place, its dates or its author, nor a database the place of its columns and views", async () => {
    const db = await createDb("Log");
    const columns = [await addProp(db.id, "By", "created_by"), await addProp(db.id, "Made", "created_time"), await addProp(db.id, "Who", "person")];
    const note = await addProp(db.id, "Note", "text");
    await addRow(db, "Before");
    const row = await addRow(db, "Shown", { [columns[2]!.id]: [await boris.id()] });
    const view = await addView(db.id, "Second", "table", {
      ...hidden(...columns.map((p) => p.id)),
      filters: [{ propertyId: db.properties[0]!.id, operator: "is", value: "Shown" }],
    });
    const { token } = await publish(db.id, { views: { [db.id]: [view] } });
    const stored = app.db.select().from(pages).where(eq(pages.id, row.id)).get()!;
    expect(stored.position).toBeGreaterThan(0);
    for (const body of await answers(token, db.id, row)) {
      for (const fact of [stored.createdAt.toISOString(), stored.updatedAt.toISOString(), await boris.id(), app.db.select().from(users).get()!.name])
        expect(body).not.toContain(fact);
    }
    expect((await anon.get(`/api/public/${token}/pages/${row.id}`)).json().page.position).toBe(0);
    const { database } = await read(token, db.id);
    expect(database.properties.map((p) => p.position)).toEqual([0, 1, 2]);
    expect(database.properties.at(-1)!.id).toBe(note.id);
    expect(database.views.map((v) => v.position)).toEqual([0]);
    // Its own link says no more of the others.
    const own = await publish(row.id);
    expect((await anon.get(`/api/public/${own.token}`)).json().root.position).toBe(0);
    // Whole databases publish the columns of people and dates; never people's names.
    await publish(db.id, { wholeDatabases: true });
    for (const body of await answers(token, db.id, row)) expect(body).not.toContain(app.db.select().from(users).get()!.name);
  });

  it("a file only in a column left out isn't served, nor one of a row whose own link hides its properties", async () => {
    const db = await createDb("Contracts");
    const files = await addProp(db.id, "Files", "file");
    await addProp(db.id, "Secret note", "text");
    const row = await addRow(db, "Client");
    const file = await storeImage(row.id);
    app.db
      .update(pages)
      .set({ props: { [files.id]: [{ id: file, name: "a.gif" }] } })
      .where(eq(pages.id, row.id))
      .run();
    const served = async (token: string) => [
      await status(`/api/public/${token}/attachments/${file}`),
      await status(`/api/public/${token}/attachments/${file}?w=480`),
    ];
    const shared = await publish(db.id);
    expect(await served(shared.token)).toEqual([200, 200]);
    setView(db.views[0]!.id, hidden(files.id));
    expect(await served(shared.token)).toEqual([404, 404]);

    const { token } = await publish(row.id);
    const page = async () => (await anon.get(`/api/public/${token}/pages/${row.id}`)).body;
    expect(await page()).toContain("Secret note");
    // Only properties with a value: the names of the others stay out.
    await boris.patch(`/api/pages/${row.id}`, { propertiesView: "filled" });
    expect(await page()).toContain(file);
    expect(await page()).not.toContain("Secret note");
    expect(await served(token)).toEqual([200, 200]);
    await boris.patch(`/api/pages/${row.id}`, { propertiesView: "hidden" });
    expect(await page()).not.toContain(file);
    expect(await served(token)).toEqual([404, 404]);
  });
});

describe("filters that stop working", () => {
  it("let no row through once their column is gone or has another type", async () => {
    for (const change of ["delete", "retype"]) {
      for (const where of ["filters", "simpleFilters"] as const) {
        const r = await roadmap();
        setView(r.view, { [where]: [{ propertyId: r.open.id, operator: "checked" }] });
        const { token } = await publish(r.db.id);
        expect(await titles(token, r.db.id)).toEqual(["Dark mode"]);
        const column = `/api/databases/${r.db.id}/properties/${r.open.id}`;
        expect((await (change === "delete" ? boris.delete(column) : boris.patch(column, { type: "number" }))).statusCode).toBe(200);
        expect(await titles(token, r.db.id), `${change}, ${where}`).toEqual([]);
        expect(await status(`/api/public/${token}/pages/${r.hidden.id}`)).toBe(404);
      }
    }
  });

  it("let no row through once the option they leave out is deleted", async () => {
    const db = await createDb("Posts");
    const options = [
      { id: "draft", name: "Draft", color: "red" },
      { id: "ready", name: "Ready", color: "green" },
    ];
    const stage = await addProp(db.id, "Stage", "select", { options });
    await addRow(db, "Not yet", { [stage.id]: "draft" });
    await addRow(db, "Out", { [stage.id]: "ready" });
    setView(db.views[0]!.id, { filters: [{ propertyId: stage.id, operator: "is_not", value: "draft" }] });
    const { token } = await publish(db.id);
    expect(await titles(token, db.id)).toEqual(["Out"]);
    const saved = await boris.patch(`/api/databases/${db.id}/properties/${stage.id}`, { config: { options: options.slice(1) } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(await titles(token, db.id)).toEqual([]);
  });

  it("keep leaving out the same rows when a select column becomes text", async () => {
    const options = [
      { id: "draft-id", name: "Draft", color: "red" },
      { id: "ready-id", name: "Ready", color: "green" },
    ];
    for (const [type, operator, where] of [
      ["select", "is_not", "filters"],
      ["multi_select", "not_contains", "simpleFilters"],
    ] as const) {
      const db = await createDb("Posts");
      const stage = await addProp(db.id, "Stage", type, { options });
      const cell = (id: string) => (type === "select" ? id : [id]);
      await addRow(db, "Not yet", { [stage.id]: cell("draft-id") });
      await addRow(db, "Out", { [stage.id]: cell("ready-id") });
      setView(db.views[0]!.id, { [where]: [{ propertyId: stage.id, operator, value: "draft-id" }] });
      const { token } = await publish(db.id);
      expect(await titles(token, db.id)).toEqual(["Out"]);
      const saved = await boris.patch(`/api/databases/${db.id}/properties/${stage.id}`, { type: "text" });
      expect(saved.statusCode, saved.body).toBe(200);
      expect.soft(await titles(token, db.id), type).toEqual(["Out"]);
    }
  });

  it("let no row through once the people they leave out became text", async () => {
    const db = await createDb("Tasks");
    const who = await addProp(db.id, "Who", "person");
    await addRow(db, "Mine", { [who.id]: [await boris.id()] });
    await addRow(db, "Nobody's");
    const { token } = await publish(db.id);
    const views: ViewConfig[] = ["me", await boris.id()].map((value) => ({ filters: [{ propertyId: who.id, operator: "not_contains", value }] }));
    for (const view of views) {
      setView(db.views[0]!.id, view);
      expect(await titles(token, db.id)).toEqual(["Nobody's"]);
    }
    expect((await boris.patch(`/api/databases/${db.id}/properties/${who.id}`, { type: "text" })).statusCode).toBe(200);
    for (const view of views) {
      setView(db.views[0]!.id, view);
      expect.soft(await titles(token, db.id)).toEqual([]);
    }
  });

  it("leave the others of an 'or' filter their rows, and a filter without a value is still no filter", async () => {
    const r = await roadmap();
    const title = r.db.properties[0]!.id;
    const gone = { propertyId: r.open.id, operator: "checked" as const };
    setView(r.view, { filterMode: "or", filters: [gone, { propertyId: title, operator: "is", value: "Dark mode" }] });
    const { token } = await publish(r.db.id);
    await boris.delete(`/api/databases/${r.db.id}/properties/${r.open.id}`);
    expect(await titles(token, r.db.id)).toEqual(["Dark mode"]);
    setView(r.view, { filterMode: "or", filters: [gone, { propertyId: title, operator: "is", value: "" }] });
    expect(await titles(token, r.db.id)).toEqual([]);
    setView(r.view, { filters: [{ propertyId: title, operator: "is", value: "" }] });
    expect(await titles(token, r.db.id)).toHaveLength(2);
  });

  it("let no row through while the formula they read only gives errors", async () => {
    const r = await roadmap();
    const budget = await addProp(r.db.id, "Total", "formula", { expression: 'prop("SecretBudget") * 1' });
    setView(r.view, { filters: [{ propertyId: budget.id, operator: "lt", value: HIDDEN_BUDGET }] });
    const { token } = await publish(r.db.id);
    expect(await titles(token, r.db.id)).toEqual(["Dark mode"]);
    await boris.delete(`/api/databases/${r.db.id}/properties/${r.budget.id}`);
    expect(await titles(token, r.db.id)).toEqual([]);
  });
});

describe("linked views", () => {
  it("publish nothing while no block of the page shows them: asking for any block makes one", async () => {
    const page = await boris.createPage(ws, "Site");
    const r = await roadmap(page);
    const internal = r.view;
    setView(internal, {});
    const chosen = await addView(r.db.id, "Chosen", "table", r.config);
    const { token } = await publish(page, { views: { [r.db.id]: [chosen] } });
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "motdepasse-alice" });
    expect((await boris.put(`/api/pages/${page}/shares`, { userId: await alice.id(), role: "viewer" })).statusCode).toBe(200);
    // Someone who may only read asks for a block that isn't there: it gets a copy of the first, unpublished view.
    const made = await alice.get(`/api/databases/${r.db.id}?page=${page}&block=made-up`);
    expect(made.json().database.views).toHaveLength(1);
    const { database } = await read(token, r.db.id, `?page=${page}&block=made-up`);
    expect(database.views.map((v) => v.id)).toEqual([chosen]);
    expect(database.rows.map((x) => x.title)).toEqual(["Dark mode"]);
    expect(await status(`/api/public/${token}/pages/${r.hidden.id}`)).toBe(404);
    // In the page, the block's views are published with it; taken out, they are not, whoever still knows its id.
    setContent(page, [databaseBlock(r.db.id, "made-up")]);
    app.db.update(databaseViews).set({ name: "Secret name" }).where(eq(databaseViews.ownerBlockId, "made-up")).run();
    expect((await read(token, r.db.id, `?page=${page}&block=made-up`)).body).toContain("Buy a rival");
    setContent(page, []);
    expect((await read(token, r.db.id, `?page=${page}&block=made-up`)).body).not.toMatch(/Secret|Buy a rival/);
  });

  it("on a row's page don't name columns that no published view shows", async () => {
    const r = await roadmap();
    const { token } = await publish(r.db.id);
    setContent(r.pub.id, [databaseBlock(r.db.id, "b1")]);
    await boris.get(`/api/databases/${r.db.id}?page=${r.pub.id}&block=b1`);
    app.db
      .update(databaseViews)
      .set({ config: { groupBy: r.budget.id, calculations: { [r.budget.id]: "sum" } } })
      .where(eq(databaseViews.ownerBlockId, "b1"))
      .run();
    const placed = await read(token, r.db.id, `?page=${r.pub.id}&block=b1`);
    expect(placed.database.rows.map((x) => x.title)).toEqual(["Dark mode"]);
    for (const secret of ["SecretBudget", r.budget.id, r.open.id]) expect(placed.body).not.toContain(secret);
  });
});

describe("linked views in the content visitors get", () => {
  type Node = { type: string; attrs?: Record<string, unknown>; content?: Node[] };
  const nested = (type: string, inner: string, ...content: object[]) => ({ type, content: [{ type: inner, content }] });
  const synced = (sourceId: string) => ({ type: "syncedBlock", attrs: { sourceId } });
  const createSynced = async (host: string, content: object[], by = boris): Promise<string> => {
    const res = await by.post(`/api/pages/${host}/synced-blocks`, { content });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().id;
  };
  /** The block's first view, as made on first sight, with settings of its own. */
  const place = async (db: string, page: string, block: string, name: string, config: ViewConfig, type: "table" | "board" = "table") => {
    const { database } = (await boris.get(`/api/databases/${db}?page=${page}&block=${block}`)).json();
    setView(database.views[0].id, config);
    app.db.update(databaseViews).set({ name, type }).where(eq(databaseViews.id, database.views[0].id)).run();
  };
  /** What each database block of a page shows visitors, asked for as the web app does. */
  const shown = async (token: string, page: string) => {
    const res = await anon.get(`/api/public/${token}/pages/${page}`);
    expect(res.statusCode, res.body).toBe(200);
    const find = (n: Node): Node[] => (n.type === "databaseBlock" ? [n] : (n.content ?? []).flatMap(find));
    const blocks = find(res.json().page.content);
    const databases = await Promise.all(
      blocks.map(async ({ attrs }) => {
        const query = attrs!.linked ? `?page=${page}&block=${attrs!.linkId}` : "";
        const answer = await anon.get(`/api/public/${token}/databases/${attrs!.pageId}${query}`);
        expect(answer.statusCode, answer.body).toBe(200);
        return answer.json().database as DatabaseData;
      }),
    );
    return {
      body: res.body,
      blocks,
      databases,
      views: databases.map((d) => d.views.map((v) => v.name)),
      rows: databases.map((d) => d.rows.map((r) => r.title)),
    };
  };

  it("are each block's own, on a page and in its columns, toggles and synced blocks", async () => {
    const page = await boris.createPage(ws, "Site");
    const r = await roadmap(page);
    const inner = await createSynced(page, [databaseBlock(r.db.id, "b1")]);
    const outer = await createSynced(page, [nested("columns", "column", databaseBlock(r.db.id, "b1"), synced(inner))]);
    setContent(page, [
      databaseBlock(r.db.id, "b1"),
      nested("columns", "column", databaseBlock(r.db.id, "b2")),
      nested("details", "detailsContent", synced(outer)),
      { type: "databaseBlock", attrs: { pageId: r.db.id } },
      databaseBlock(r.db.id, "without-views"),
    ]);
    // Copies of a block keep its id: the same one in the page and in both synced blocks.
    await place(r.db.id, page, "b1", "In the page", { sorts: [{ propertyId: r.budget.id, direction: "desc" }] });
    await place(r.db.id, page, "b2", "In a column", { filters: [{ propertyId: r.open.id, operator: "unchecked" }] });
    await place(r.db.id, outer, "b1", "In a synced block", { groupBy: r.stage.id }, "board");
    await place(r.db.id, inner, "b1", "Deeper", { ...hidden(r.stage.id), filters: [{ propertyId: r.open.id, operator: "checked" }] });
    const { token } = await publish(page, { password: "sesame-1234" });
    expect(await status(`/api/public/${token}/databases/${r.db.id}?page=${page}&block=b1`)).toBe(401);
    const unlocked = await anon.post(`/api/public/${token}/unlock`, { password: "sesame-1234" });
    expect(unlocked.statusCode).toBe(200);
    anon.cookie = unlocked.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const { views, rows, databases, body } = await shown(token, page);
    const own = r.db.views[0]!.name;
    expect(views).toEqual([["In the page"], ["In a column"], ["In a synced block"], ["Deeper"], [own], [own]]);
    expect(rows).toEqual([["Dark mode", "Buy a rival"], ["Buy a rival"], ["Dark mode", "Buy a rival"], ["Dark mode"], ["Dark mode"], ["Dark mode"]]);
    expect(databases[0]!.views[0]!.rowIds).toEqual([r.hidden.id, r.pub.id]);
    expect(databases[2]!.views[0]).toMatchObject({ type: "board", config: { groupBy: r.stage.id } });
    expect(databases[3]!.properties.map((p) => p.name)).toContain("SecretBudget");
    expect(databases[3]!.properties.map((p) => p.name)).not.toContain("Stage");
    for (const id of [inner, outer]) expect(body).not.toContain(id);
  });

  it("show published rows and columns only, on a row's page and in a synced block from elsewhere", async () => {
    const page = await boris.createPage(ws, "Site");
    const r = await roadmap(page);
    const notes = await boris.createPage(ws, "Private notes");
    const source = await createSynced(notes, [databaseBlock(r.db.id, "b1")]);
    const inRow = await createSynced(r.pub.id, [databaseBlock(r.db.id, "b1")]);
    for (const host of [source, inRow]) await place(r.db.id, host, "b1", "Everything", { groupBy: r.budget.id });
    setContent(page, [synced(source)]);
    setContent(r.pub.id, [synced(source), synced(inRow)]);
    const { token } = await publish(page);
    for (const id of [page, r.pub.id]) {
      const { views, rows, databases } = await shown(token, id);
      for (const names of views) expect(names).toEqual(["Everything"]);
      for (const names of rows) expect(names).toEqual(["Dark mode"]);
      expect(views).toHaveLength(id === page ? 1 : 2);
      for (const secret of ["SecretBudget", String(BUDGET), String(HIDDEN_BUDGET), "Buy a rival"]) expect(JSON.stringify(databases)).not.toContain(secret);
      expect(JSON.stringify(databases)).not.toContain(r.budget.id);
    }
    // The name of the block is worth nothing on a page that doesn't show it, nor is the hidden page's id.
    const { blocks } = await shown(token, page);
    setContent(page, []);
    for (const query of [`?page=${page}&block=${blocks[0]!.attrs!.linkId}`, `?page=${source}&block=b1`])
      expect((await read(token, r.db.id, query)).database.views.map((v) => v.name)).toEqual([r.db.views[0]!.name]);
  });

  it("stay out of sight in a synced block that the link's author can't read", async () => {
    const page = await boris.createPage(ws, "Site");
    const r = await roadmap(page);
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "motdepasse-alice" });
    const source = await createSynced(await alice.createPage(await alice.personalWorkspace(), "Hers"), [databaseBlock(r.db.id, "b1")], alice);
    app.db
      .insert(databaseViews)
      .values({ id: randomUUID(), databaseId: r.db.id, name: "Hers", type: "table", config: {}, position: 0, ownerPageId: source, ownerBlockId: "b1" })
      .run();
    setContent(page, [synced(source)]);
    const { token } = await publish(page);
    expect((await shown(token, page)).blocks).toEqual([]);
    const name = createHash("sha256").update(`${source}:b1`).digest("hex").slice(0, 32);
    for (const block of ["b1", name]) expect((await read(token, r.db.id, `?page=${page}&block=${block}`)).body).not.toContain("Hers");
  });

  it("publish nothing in a synced block that no published page shows any more", async () => {
    const page = await boris.createPage(ws, "Site");
    const r = await roadmap(page);
    const source = await createSynced(page, [databaseBlock(r.db.id, "b1")]);
    const around = await createSynced(page, [synced(source)]);
    await place(r.db.id, source, "b1", "Everything", {});
    const { token } = await publish(page);
    const rival = `/api/public/${token}/pages/${r.hidden.id}`;
    setContent(page, [nested("columns", "column", synced(source))]);
    expect(await status(rival)).toBe(200);
    setContent(page, [synced(around)]);
    expect(await status(rival)).toBe(200);
    setContent(page, []);
    expect(await status(rival)).toBe(404);
    // Shown elsewhere under the link, it counts again; on a private page, or a row's, it doesn't.
    const other = await boris.createPage(ws, "Elsewhere");
    setContent(other, [synced(source)]);
    setContent(r.pub.id, [synced(source)]);
    expect(await status(rival)).toBe(404);
    app.db.update(pages).set({ parentId: page }).where(eq(pages.id, other)).run();
    expect(await status(rival)).toBe(200);
  });
});

describe("what a link answered before", () => {
  it("doesn't outlive midnight", async () => {
    const db = await createDb("Agenda");
    const day = await addProp(db.id, "Day", "date");
    for (const n of [1, 2]) await addRow(db, `May ${n}`, { [day.id]: { start: `2030-05-0${n}` } });
    setView(db.views[0]!.id, { filters: [{ propertyId: day.id, operator: "is", value: "today" }] });
    const { token } = await publish(db.id);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2030, 4, 1, 23, 59, 59) });
    expect(await titles(token, db.id)).toEqual(["May 1"]);
    vi.setSystemTime(new Date(2030, 4, 2, 0, 0, 1));
    expect(await titles(token, db.id)).toEqual(["May 2"]);
  });

  it("doesn't outlive the rights of the person who made it, or another author", async () => {
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "motdepasse-alice" });
    const clients = await createDb("Clients");
    const acme = await addRow(clients, "Acme");
    const db = await createDb("Work");
    const rel = await addProp(db.id, "Client", "relation", { databaseId: clients.id });
    await addRow(db, "Theirs", { [rel.id]: [acme.id] });
    await addRow(db, "Other");
    setView(db.views[0]!.id, { filters: [{ propertyId: rel.id, operator: "is_not_empty" }] });
    const { token } = await publish(db.id);
    expect(await titles(token, db.id)).toEqual(["Theirs"]);
    app.db
      .update(publicLinks)
      .set({ createdBy: await alice.id() })
      .run();
    await boris.put(`/api/pages/${db.id}/shares`, { userId: await alice.id(), role: "viewer" });
    expect(await titles(token, db.id)).toEqual([]);
    await boris.put(`/api/pages/${clients.id}/shares`, { userId: await alice.id(), role: "viewer" });
    expect(await titles(token, db.id)).toEqual(["Theirs"]);
    await boris.delete(`/api/pages/${clients.id}/shares/${await alice.id()}`);
    expect(await titles(token, db.id)).toEqual([]);
    // The related row itself, through the API.
    await boris.put(`/api/pages/${clients.id}/shares`, { userId: await alice.id(), role: "viewer" });
    setView(db.views[0]!.id, { filters: [{ propertyId: rel.id, operator: "contains", value: "acme" }] });
    expect(await titles(token, db.id)).toEqual(["Theirs"]);
    await boris.patch(`/api/databases/${clients.id}/rows/${acme.id}`, { values: { [clients.properties[0]!.id]: "Renamed" } });
    expect(await titles(token, db.id)).toEqual([]);
  });

  it("doesn't outlive a change to the view's columns, or the row", async () => {
    const r = await roadmap();
    const { token } = await publish(r.db.id);
    expect((await read(token, r.db.id)).body).toContain("Stage");
    const columns = [...r.config.columns!, { propertyId: r.stage.id, hidden: true }];
    await boris.patch(`/api/databases/${r.db.id}/views/${r.view}`, { config: { ...r.config, columns } });
    for (const body of await answers(token, r.db.id, r.pub)) expect(body).not.toContain("Stage");
    await boris.delete(`/api/pages/${r.pub.id}`);
    expect(await titles(token, r.db.id)).toEqual([]);
  });
});

it("everything nested in a row left out answers 404, whatever its type", async () => {
  await boris.put("/api/admin/settings", { pageTypes: { notebook: true, file: true } });
  const r = await roadmap();
  const { token } = await publish(r.db.id);
  const routes = [];
  for (const row of [r.pub, r.hidden]) {
    const notebook = (await boris.post("/api/pages", { workspaceId: ws, parentId: row.id, title: "Sketches", pageType: "notebook" })).json().page.id;
    const bytes = Buffer.from("%PDF-1.4\n%%EOF\n");
    const attachment = {
      id: randomUUID(),
      filename: "a.pdf",
      mimeType: "application/pdf" as const,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      pageCount: 1,
    };
    await fileStore(app.config.dataDir).putBuffer(attachment.id, bytes, attachment.mimeType);
    const input = { id: randomUUID(), workspaceId: ws, parentId: row.id, kind: "page" as const, title: "a.pdf", userId: await boris.id(), attachment };
    const file = (await createFilePage(app.db, app.config.dataDir, input)).id;
    const inner = await createDb("Nested", row.id);
    const image = await storeImage(row.id);
    routes.push([
      `pages/${notebook}`,
      `pages/${notebook}/surface`,
      `pages/${file}`,
      `pages/${file}/file`,
      `databases/${inner.id}`,
      `pages/${inner.id}`,
      `attachments/${image}`,
      `attachments/${image}?w=480`,
    ]);
  }
  for (const path of routes[0]!) expect(await status(`/api/public/${token}/${path}`), path).toBe(200);
  for (const path of routes[1]!) expect(await status(`/api/public/${token}/${path}`), path).toBe(404);
  const scope = (await anon.get(`/api/public/${token}/${routes[0]![1]}`)).json().scopes[0].id;
  expect(await status(`/api/public/${token}/${routes[0]![1]}/scopes/${scope}/items`)).toBe(200);
  expect(await status(`/api/public/${token}/${routes[1]![1]}/scopes/${scope}/items`)).toBe(404);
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

describe("a link whose author lost their role", () => {
  let alice: Client;
  let aliceId: string;
  const share = async (page: string, role: string | null) => {
    const res = role ? await boris.put(`/api/pages/${page}/shares`, { userId: aliceId, role }) : await boris.delete(`/api/pages/${page}/shares/${aliceId}`);
    expect(res.statusCode, res.body).toBe(200);
  };
  const publishAs = async (client: Client, page: string, body: object = {}): Promise<PublicLinkInfo> => {
    const res = await client.put(`/api/pages/${page}/public-link`, body);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().link;
  };

  /** Items with a client; the view leaves out those of the client "Internal". */
  async function items(parentId: string | null = null) {
    const clients = await createDb("Clients");
    const internal = await addRow(clients, "Internal");
    const db = await createDb("Items", parentId);
    const rel = await addProp(db.id, "Client", "relation", { databaseId: clients.id });
    const secret = await addRow(db, "Secret plan", { [rel.id]: [internal.id] });
    const open = await addRow(db, "Open plan");
    const view = db.views[0]!.id;
    setView(view, { filters: [{ propertyId: rel.id, operator: "not_contains", value: "internal" }] });
    return { clients, db, rel, secret, open, view };
  }

  beforeEach(async () => {
    alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "motdepasse-alice" });
    aliceId = await alice.id();
  });

  it("shows nothing of the database, and all of it again under the same address once somebody with a role saves the settings", async () => {
    for (const settings of [{}, { wholeDatabases: true }]) {
      const { clients, db, secret, open, view } = await items();
      await share(clients.id, "viewer");
      await share(db.id, "full");
      const { token } = await publishAs(alice, db.id, settings);
      const before = settings.wholeDatabases ? ["Secret plan", "Open plan"] : ["Open plan"];
      const page = (row: Row) => status(`/api/public/${token}/pages/${row.id}`);
      expect(await titles(token, db.id)).toEqual(before);
      expect(await page(open)).toBe(200);
      const viewers = async () => (await boris.get(`/api/databases/${db.id}`)).json().database.publicViews ?? [];

      await share(clients.id, null);
      await share(db.id, null);
      const { database, body } = await read(token, db.id);
      expect(database).toMatchObject({ rows: [], views: [], related: {} });
      expect(body).not.toMatch(/plan|Client/);
      expect([await page(secret), await page(open)]).toEqual([404, 404]);
      expect(await viewers()).toEqual([]);

      // Reading the settings changes nothing.
      expect((await boris.get(`/api/pages/${db.id}/public-link`)).json().link.token).toBe(token);
      expect(await titles(token, db.id)).toEqual([]);
      expect((await publish(db.id)).token).toBe(token);
      expect(await titles(token, db.id)).toEqual(before);
      expect(await page(open)).toBe(200);
      expect(await page(secret)).toBe(settings.wholeDatabases ? 200 : 404);
      expect(await viewers()).toEqual([view]);
    }
  });

  it("shows it again too when the author gets a role back, and keeps its author as long as they have one", async () => {
    const { clients, db } = await items();
    await share(clients.id, "viewer");
    await share(db.id, "full");
    const { token } = await publishAs(alice, db.id);
    const author = () => app.db.select({ by: publicLinks.createdBy }).from(publicLinks).get()!.by;
    await share(db.id, null);
    expect(await titles(token, db.id)).toEqual([]);
    await share(db.id, "viewer");
    expect(await titles(token, db.id)).toEqual(["Open plan"]);
    await publish(db.id, { includeSubpages: false });
    expect(author()).toBe(aliceId);
  });

  it("shows the rest of a page, but none of the databases on it", async () => {
    const page = await boris.createPage(ws, "Site");
    const { clients, db, open } = await items(page);
    const own = await createDb("News", page);
    await addRow(own, "Hello");
    await share(clients.id, "viewer");
    await share(page, "full");
    const { token } = await publishAs(alice, page);
    expect(await titles(token, db.id)).toEqual(["Open plan"]);
    await share(page, null);
    // A role on one database is a role on that one only.
    await share(own.id, "viewer");
    expect(await status(`/api/public/${token}/pages/${page}`)).toBe(200);
    expect(await titles(token, db.id)).toEqual([]);
    expect(await status(`/api/public/${token}/pages/${open.id}`)).toBe(404);
    expect(await titles(token, own.id)).toEqual(["Hello"]);
    await publish(page);
    expect(await titles(token, db.id)).toEqual(["Open plan"]);
  });

  it("lets no row through a filter on a relation that the author can't read any more", async () => {
    const { clients, db, rel } = await items();
    const count = await addProp(db.id, "Clients", "rollup", {
      relationPropertyId: rel.id,
      targetPropertyId: clients.properties[0]!.id,
      rollupFunction: "count_all",
    });
    const none = await addProp(db.id, "None", "formula", { expression: 'empty(prop("Client"))' });
    await share(clients.id, "viewer");
    await share(db.id, "full");
    const { token } = await publishAs(alice, db.id);
    for (const filter of [
      { propertyId: rel.id, operator: "not_contains" as const, value: "internal" },
      { propertyId: rel.id, operator: "is_empty" as const },
      { propertyId: count.id, operator: "lt" as const, value: 1 },
      { propertyId: none.id, operator: "checked" as const },
    ]) {
      setView(db.views[0]!.id, { filters: [filter] });
      expect(await titles(token, db.id), JSON.stringify(filter)).toEqual(["Open plan"]);
      await share(clients.id, null);
      expect.soft(await titles(token, db.id), JSON.stringify(filter)).toEqual([]);
      await share(clients.id, "viewer");
    }
  });

  describe("one database further", () => {
    /** Clients with a region, and columns that tell whether they have one. The views leave out items whose client has. */
    async function regions() {
      const { clients, db, rel, open, secret } = await items();
      const areas = await createDb("Regions");
      const north = await addRow(areas, "North");
      const region = await addProp(clients.id, "Region", "relation", { databaseId: areas.id });
      const internal = (await boris.get(`/api/databases/${clients.id}`)).json().database.rows[0].id;
      expect((await boris.patch(`/api/databases/${clients.id}/rows/${internal}`, { values: { [region.id]: [north.id] } })).statusCode).toBe(200);
      const kind = await addProp(clients.id, "Kind", "formula", { expression: 'if(empty(prop("Region")), "open", "hidden")' });
      const nested = await addProp(clients.id, "Nested", "formula", { expression: 'prop("Kind") + "!"' });
      for (const page of [areas.id, clients.id]) await share(page, "viewer");
      await share(db.id, "full");
      return { areas, clients, db, rel, open, secret, kind, nested };
    }

    it.each([
      [
        "a rollup of a formula",
        (r: { rel: Row; kind: Row }) => ["rollup", { relationPropertyId: r.rel.id, targetPropertyId: r.kind.id, rollupFunction: "show_original" }],
      ],
      [
        "a rollup of a formula that reads another",
        (r: { rel: Row; nested: Row }) => ["rollup", { relationPropertyId: r.rel.id, targetPropertyId: r.nested.id, rollupFunction: "show_original" }],
      ],
      ["a formula over related rows", () => ["formula", { expression: 'prop("Client").map(current.prop("Kind"))' }]],
      [
        "a formula over the relation of related rows",
        () => ["formula", { expression: 'prop("Client").map(if(empty(current.prop("Region")), "open", "hidden"))' }],
      ],
    ] as [string, (r: { rel: Row; kind: Row; nested: Row }) => [string, object]][])(
      "lets no row through a filter on %s that reads a hidden relation",
      async (_name, column) => {
        const r = await regions();
        const [type, config] = column(r);
        const prop = await addProp(r.db.id, "Told", type, config);
        setView(r.db.views[0]!.id, { filters: [{ propertyId: prop.id, operator: "not_contains", value: "hidden" }] });
        const { token } = await publishAs(alice, r.db.id);
        expect(await titles(token, r.db.id)).toEqual(["Open plan"]);
        await share(r.areas.id, null);
        const { body } = await read(token, r.db.id);
        expect(body).not.toContain("Secret plan");
        expect(await titles(token, r.db.id)).toEqual([]);
        expect(await status(`/api/public/${token}/pages/${r.secret.id}`)).toBe(404);
        await share(r.areas.id, "viewer");
        expect(await titles(token, r.db.id)).toEqual(["Open plan"]);
      },
    );

    it("lets rows through a filter on related columns that read nothing hidden", async () => {
      const r = await regions();
      const names = await addProp(r.db.id, "Names", "formula", { expression: 'prop("Client").map(current.prop("Name"))' });
      const title = r.clients.properties[0]!;
      await boris.patch(`/api/databases/${r.clients.id}/properties/${title.id}`, { name: "Name" });
      setView(r.db.views[0]!.id, { filters: [{ propertyId: names.id, operator: "not_contains", value: "internal" }] });
      const { token } = await publishAs(alice, r.db.id);
      expect(await titles(token, r.db.id)).toEqual(["Open plan"]);
      await share(r.areas.id, null);
      expect(await titles(token, r.db.id)).toEqual(["Open plan"]);
    });
  });

  it("lets no row through a filter on a formula when only one of two columns of the same name is the hidden relation", async () => {
    const { clients, db, secret } = await items();
    const internal = (await boris.get(`/api/databases/${clients.id}`)).json().database.rows[0].id;
    // The formula reads the last column of the name.
    await addProp(db.id, "Account", "text");
    const account = await addProp(db.id, "Account", "relation", { databaseId: clients.id });
    expect((await boris.patch(`/api/databases/${db.id}/rows/${secret.id}`, { values: { [account.id]: [internal] } })).statusCode).toBe(200);
    const none = await addProp(db.id, "None", "formula", { expression: 'empty(prop("Account"))' });
    await share(clients.id, "viewer");
    await share(db.id, "full");
    setView(db.views[0]!.id, { filters: [{ propertyId: none.id, operator: "checked" }] });
    const { token } = await publishAs(alice, db.id);
    expect(await titles(token, db.id)).toEqual(["Open plan"]);
    await share(clients.id, null);
    expect(await titles(token, db.id)).toEqual([]);
  });

  describe("because their account is gone", () => {
    const author = (page: string) => app.db.select({ by: publicLinks.createdBy }).from(publicLinks).where(eq(publicLinks.pageId, page)).get()!.by;

    it("belongs to whoever saves its settings with a role on the database, at the same address", async () => {
      const { clients, db } = await items();
      await share(clients.id, "viewer");
      await share(db.id, "full");
      const { token } = await publishAs(alice, db.id);
      expect(await titles(token, db.id)).toEqual(["Open plan"]);
      app.db.delete(users).where(eq(users.id, aliceId)).run();
      expect(author(db.id)).toBeNull();
      expect(await titles(token, db.id)).toEqual([]);
      // Somebody who may not change the link changes nothing.
      const carol = await inviteUser(app, boris, { name: "Carol", email: "carol@example.com", password: "motdepasse-carol" });
      await boris.put(`/api/pages/${db.id}/shares`, { userId: await carol.id(), role: "editor" });
      expect((await carol.put(`/api/pages/${db.id}/public-link`, {})).statusCode).toBe(404);
      expect(author(db.id)).toBeNull();
      expect((await publish(db.id)).token).toBe(token);
      expect(author(db.id)).toBe(await boris.id());
      expect(await titles(token, db.id)).toEqual(["Open plan"]);
    });

    it("stays without an author when the person saving has no role on a database it reaches", async () => {
      const page = await boris.createPage(ws, "Site");
      const { db } = await items(page);
      await share(page, "full");
      const { token } = await publish(page);
      // As old data can have it: the database is of another space, whose team doesn't let shares of other spaces count.
      const other = (await boris.post("/api/workspaces", { name: "Other" })).json().workspace.id;
      const sqlite = app.db.$client;
      sqlite.prepare("UPDATE pages SET workspace_id = ? WHERE id = ? OR parent_id = ?").run(other, db.id, db.id);
      sqlite
        .prepare("INSERT INTO workspace_ownership (workspace_id, account_id, team_grants_only) VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET team_grants_only = 1")
        .run(other, await boris.id());
      app.db.update(publicLinks).set({ createdBy: null }).run();
      expect((await alice.get(`/api/databases/${db.id}`)).statusCode).toBe(404);
      expect((await publishAs(alice, page)).token).toBe(token);
      expect(author(page)).toBeNull();
      // The owner of the space has a role there, once the space no longer lets in only its team.
      sqlite.prepare("UPDATE workspace_ownership SET team_grants_only = 0 WHERE workspace_id = ?").run(other);
      expect((await publish(page)).token).toBe(token);
      expect(author(page)).toBe(await boris.id());

      // Nor does a link to a page without databases change hands.
      const plain = await boris.createPage(ws, "Plain");
      await publish(plain);
      app.db.update(publicLinks).set({ createdBy: null }).where(eq(publicLinks.pageId, plain)).run();
      await publish(plain);
      expect(author(plain)).toBeNull();
    });
  });
});
