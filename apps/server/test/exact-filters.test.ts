import { randomUUID } from "node:crypto";
import {
  applyView,
  mobileViewMembershipBasis,
  viewConfigSchema,
  viewFilterSchema,
  type DatabaseData,
  type DatabaseProperty,
  type MobileDatabaseFrame,
  type ViewConfig,
  type ViewFilter,
} from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { databaseViews, pagePermissions, pages } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { applyPage, collect, deviceDatabase, responsePage } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/**
 * Filters on exactly these rows of a related database, and on "this page": sprints with nearly the same names, and with the
 * very same one, tasks in them, and a page per sprint with a view of the tasks.
 */
let app: FastifyInstance;
let owner: Client;
let ws: string;
let tasks: DatabaseData;
let sprints: DatabaseData;
let sprint: DatabaseProperty;
const s = {} as Record<"one" | "twelve" | "twin", string>;
const task = {} as Record<"inOne" | "inTwelve" | "inTwin" | "inBoth" | "inNone", string>;

const ok = (answer: LightMyRequestResponse) => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
const refused = (answer: LightMyRequestResponse) => [answer.statusCode, answer.json().error];
const database = async (title: string, workspaceId = ws): Promise<DatabaseData> => ok(await owner.post("/api/databases", { workspaceId, title })).database;
const add = async (databaseId: string, title: string, values = {}): Promise<string> =>
  ok(await owner.post(`/api/databases/${databaseId}/rows`, { title, values })).row.id;
const read = async (client: Client, id: string, place = ""): Promise<DatabaseData> => ok(await client.get(`/api/databases/${id}${place}`)).database;
const exactly = (...rowIds: string[]): ViewFilter => ({ propertyId: sprint.id, operator: "contains", rowIds });
const none = (...rowIds: string[]): ViewFilter => ({ ...exactly(...rowIds), operator: "not_contains" });
const own = () => tasks.views[0]!.id;
const save = (config: ViewConfig, view = own()) => owner.patch(`/api/databases/${tasks.id}/views/${view}`, { config });
/** Past the checks of the API, as another version may have stored it. */
const store = (config: object, view = own()) =>
  app.db
    .update(databaseViews)
    .set({ config: config as Record<string, unknown> })
    .where(eq(databaseViews.id, view))
    .run();
const names = (rows: { title: string }[]) => rows.map(({ title }) => title);
/** The rows of a view, as the app, the API and both exports have them. They must agree. */
async function shown(view = own(), place = "") {
  const data = await read(owner, tasks.id, place);
  const inApp = applyView({ ...data, me: await owner.id(), page: data.linked?.pageId }, data.views.find(({ id }) => id === view)!.config).map(({ id }) => id);
  const queried = ok(await owner.post(`/api/databases/${tasks.id}/query`, { viewId: view })).rows as { id: string; title: string }[];
  const json = ok(await owner.get(`/api/databases/${tasks.id}/export?viewId=${view}&format=json`)).rows as { id: string }[];
  const csv = (await owner.get(`/api/databases/${tasks.id}/export?viewId=${view}`)).body.trim().split("\r\n").slice(1);
  expect(queried.map(({ id }) => id)).toEqual(inApp);
  expect(json.map(({ id }) => id)).toEqual(inApp);
  expect(csv.map((line) => line.split(",")[0])).toEqual(names(queried));
  return names(queried);
}
/** The first view of the tasks in a block of a page, with its place as the app asks for it. */
async function placed(page: string, block = "block") {
  const place = `?page=${page}&block=${block}`;
  return { place, view: (await read(owner, tasks.id, place)).views[0]!.id };
}

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  ws = ok(await owner.post("/api/workspaces", { name: "Team" })).workspace.id;
  sprints = await database("Sprints");
  tasks = await database("Tasks");
  sprint = ok(await owner.post(`/api/databases/${tasks.id}/properties`, { name: "Sprint", type: "relation", config: { databaseId: sprints.id } })).property;
  s.one = await add(sprints.id, "Sprint 1");
  s.twelve = await add(sprints.id, "Sprint 12");
  s.twin = await add(sprints.id, "Sprint 1");
  const of = (...ids: string[]) => ({ [sprint.id]: ids });
  task.inOne = await add(tasks.id, "In 1", of(s.one));
  task.inTwelve = await add(tasks.id, "In 12", of(s.twelve));
  task.inTwin = await add(tasks.id, "In the other 1", of(s.twin));
  task.inBoth = await add(tasks.id, "In 1 and 12", of(s.one, s.twelve));
  task.inNone = await add(tasks.id, "In none");
});
afterEach(() => app.close());

describe("a filter on exact rows", () => {
  it("tells sprints with the same name apart, and Sprint 1 from Sprint 12", async () => {
    ok(await save({ filters: [exactly(s.one)] }));
    expect(await shown()).toEqual(["In 1", "In 1 and 12"]);
    ok(await save({ filters: [exactly(s.twin)] }));
    expect(await shown()).toEqual(["In the other 1"]);
    ok(await save({ simpleFilters: [exactly(s.twelve, s.twin)] }));
    expect(await shown()).toEqual(["In 12", "In the other 1", "In 1 and 12"]);
    ok(await save({ filters: [none(s.one, s.twin)] }));
    expect(await shown()).toEqual(["In 12", "In none"]);
    // All of several: one condition for each.
    ok(await save({ filters: [exactly(s.one), exactly(s.twelve)] }));
    expect(await shown()).toEqual(["In 1 and 12"]);
    ok(await save({ filterMode: "or", filters: [exactly(s.twin), { propertyId: sprint.id, operator: "is_empty" }] }));
    expect(await shown()).toEqual(["In the other 1", "In none"]);
  });

  it("keeps its rows when a sprint is renamed, and names it as it is called now", async () => {
    ok(await save({ filters: [exactly(s.twelve)] }));
    const before = await shown();
    ok(await owner.patch(`/api/pages/${s.twelve}`, { title: "Autumn" }));
    ok(await owner.patch(`/api/pages/${s.one}`, { title: "Sprint 12" }));
    expect(await shown()).toEqual(before);
    const data = await read(owner, tasks.id);
    expect(data.related[s.twelve]!.title).toBe("Autumn");
    expect(JSON.stringify(data.views)).not.toMatch(/Autumn|Sprint 12/);
  });

  it("leaves filters on a title as they were, also after a rename", async () => {
    const text: ViewFilter = { propertyId: sprint.id, operator: "contains", value: "Sprint 1" };
    ok(await save({ filters: [text] }));
    expect(await shown()).toEqual(["In 1", "In 12", "In the other 1", "In 1 and 12"]);
    ok(await owner.patch(`/api/pages/${s.twin}`, { title: "Pause" }));
    expect(await shown()).toEqual(["In 1", "In 12", "In 1 and 12"]);
    expect((await read(owner, tasks.id)).views[0]!.config.filters).toEqual([text]);
  });

  it("exports a view filtered on oneself with the rows it shows", async () => {
    const person = ok(await owner.post(`/api/databases/${tasks.id}/properties`, { name: "Assignee", type: "person" })).property;
    await add(tasks.id, "Mine", { [person.id]: [await owner.id()] });
    ok(await save({ filters: [{ propertyId: person.id, operator: "contains", value: "me" }] }));
    expect(await shown()).toEqual(["Mine"]);
  });

  it("shows no row for a sprint in the trash or gone, and names it like one that never was; restored, it is back", async () => {
    // Named by the filter alone: no cell has it.
    const unused = await add(sprints.id, "Unused");
    ok(await save({ filterMode: "or", filters: [exactly(s.twin), exactly(unused), exactly(randomUUID())] }));
    expect(Object.keys((await read(owner, tasks.id)).related)).toEqual(expect.arrayContaining([s.twin, unused]));
    expect(await shown()).toEqual(["In the other 1"]);
    for (const id of [s.twin, unused]) ok(await owner.delete(`/api/pages/${id}`));
    expect(await shown()).toEqual([]);
    const { related } = await read(owner, tasks.id);
    expect(Object.keys(related).sort()).toEqual([s.one, s.twelve].sort());
    ok(await owner.post(`/api/pages/${s.twin}/restore`));
    expect(await shown()).toEqual(["In the other 1"]);
  });

  it("is stored with ids alone, in one form", async () => {
    const config = { filters: [exactly(s.one)], simpleFilters: [none(s.twelve)] };
    ok(await save(config));
    expect((await read(owner, tasks.id)).views[0]!.config).toEqual(config);
    const bad: object[] = [
      { ...exactly(s.one), value: "Sprint 1" },
      { ...exactly(s.one), operator: "is" },
      { ...exactly(s.one), operator: "is_empty" },
      exactly(),
      exactly(s.one, s.one),
      exactly(...Array.from({ length: 101 }, (_, i) => `${i}`)),
    ];
    for (const filter of bad) {
      expect(viewFilterSchema.safeParse(filter).success, JSON.stringify(filter).slice(0, 200)).toBe(false);
      expect((await save({ filters: [filter as ViewFilter] })).statusCode).toBe(400);
      expect((await owner.post(`/api/databases/${tasks.id}/query`, { filters: [filter] })).statusCode).toBe(400);
    }
    const many = (count: number) => ({ filters: Array.from({ length: count }, (_, n) => exactly(...Array.from({ length: 100 }, (_, i) => `${n}-${i}`))) });
    expect(viewConfigSchema.safeParse(many(10)).success).toBe(true);
    expect(viewConfigSchema.safeParse(many(11)).success).toBe(false);
  });

  it("can be asked for with a query", async () => {
    const query = async (filters: object[]) => names(ok(await owner.post(`/api/databases/${tasks.id}/query`, { filters })).rows);
    expect(await query([{ propertyId: "Sprint", operator: "contains", rowIds: [s.one] }])).toEqual(["In 1", "In 1 and 12"]);
    expect(await query([exactly(randomUUID())])).toEqual([]);
  });

  it("gives a new row that sprint, and guesses none of several", async () => {
    const make = async (links: object, client = owner) =>
      ok(await client.post(`/api/databases/${tasks.id}/rows`, { title: "New", values: {}, links })).row.values[sprint.id];
    expect(await make({ [sprint.id]: [s.twin] })).toEqual([s.twin]);
    // One without rights on the sprints gets the row without it.
    const ada = await inviteUser(app, owner, { name: "Ada", email: "ada@example.test", password: "exact-passphrase" });
    app.db
      .insert(pagePermissions)
      .values({ pageId: tasks.id, userId: await ada.id(), role: "editor" })
      .run();
    expect(await make({ [sprint.id]: [s.twin] }, ada)).toBeNull();
    expect(await make({ [sprint.id]: [randomUUID()] })).toBeNull();
  });

  it("follows a copy to the copied rows", async () => {
    const page = await owner.createPage(ws, "Project");
    const inside = ok(await owner.post("/api/databases", { workspaceId: ws, parentId: page, title: "Sprints" })).database as DatabaseData;
    const items = ok(await owner.post("/api/databases", { workspaceId: ws, parentId: page, title: "Items" })).database as DatabaseData;
    const link = ok(await owner.post(`/api/databases/${items.id}/properties`, { name: "Sprint", type: "relation", config: { databaseId: inside.id } })).property
      .id;
    const target = await add(inside.id, "Sprint 1");
    await add(items.id, "Item", { [link]: [target] });
    const filters = [
      { propertyId: link, operator: "contains", rowIds: [target] },
      { propertyId: link, operator: "not_contains", rowIds: [s.one] },
    ];
    ok(await owner.patch(`/api/databases/${items.id}/views/${items.views[0]!.id}`, { config: { filters } }));
    const copy = ok(await owner.post(`/api/pages/${page}/duplicate`)).page.id as string;
    const copied = app.db.select().from(pages).where(eq(pages.parentId, copy)).all();
    const now = await read(owner, copied.find(({ title }) => title === "Items")!.id);
    const [first, second] = now.views[0]!.config.filters!;
    expect(first!.rowIds).toEqual(now.rows[0]!.values[first!.propertyId]);
    expect(first!.rowIds).not.toEqual([target]);
    // Outside the copy: the same row.
    expect(second!.rowIds).toEqual([s.one]);
    expect(names(applyView(now, now.views[0]!.config))).toEqual(["Item"]);
  });
});

describe("this page", () => {
  it("is the page the view lies on", async () => {
    const [one, twelve] = [await placed(s.one), await placed(s.twelve)];
    for (const { view } of [one, twelve]) ok(await save({ filters: [exactly("@page")] }, view));
    expect(await shown(one.view, one.place)).toEqual(["In 1", "In 1 and 12"]);
    expect(await shown(twelve.view, twelve.place)).toEqual(["In 12", "In 1 and 12"]);
    ok(await save({ simpleFilters: [none("@page")] }, one.view));
    expect(await shown(one.view, one.place)).toEqual(["In 12", "In the other 1", "In none"]);
    // The page's title, for the filter's menu: it is a row this column can name.
    expect((await read(owner, tasks.id, one.place)).related[s.one]!.databaseId).toBe(sprints.id);
  });

  it("is never one that the request names", async () => {
    const { view } = await placed(s.one);
    ok(await save({ filters: [exactly("@page")] }, view));
    const query = `/api/databases/${tasks.id}/query`;
    expect(names(ok(await owner.post(`${query}?page=${s.twelve}`, { viewId: view, page: s.twelve })).rows)).toEqual(["In 1", "In 1 and 12"]);
    expect(refused(await owner.post(query, { filters: [exactly("@page")] }))).toEqual([400, "view_needs_page"]);
    // With filters of its own, on the view's page.
    expect(names(ok(await owner.post(query, { viewId: view, filters: [none("@page")] })).rows)).toEqual(["In 12", "In the other 1", "In none"]);
  });

  it("isn't stored where there is no page, and a copy of the view there names the page", async () => {
    expect(refused(await save({ filters: [exactly("@page")] }))).toEqual([400, "view_needs_page"]);
    const { view } = await placed(s.one);
    ok(await save({ filters: [exactly("@page", s.one)] }, view));
    const copy = ok(await owner.post(`/api/databases/${tasks.id}/views`, { name: "Copy", duplicateOf: view })).view;
    expect(copy.config.filters).toEqual([exactly(s.one)]);
    const elsewhere = ok(
      await owner.post(`/api/databases/${tasks.id}/views`, { name: "Copy", duplicateOf: view, owner: { pageId: s.twelve, blockId: "x" } }),
    ).view;
    expect(elsewhere.config.filters).toEqual([exactly("@page", s.one)]);
    // Stored all the same: nothing is shown, whichever way round.
    for (const filter of [exactly("@page"), none("@page")]) {
      store({ filters: [filter] });
      expect(applyView(await read(owner, tasks.id), { filters: [filter] })).toEqual([]);
      expect(refused(await owner.post(`/api/databases/${tasks.id}/query`, { viewId: own() }))).toEqual([400, "view_needs_page"]);
    }
  });
});

describe("somebody who can't read the sprints", () => {
  let ada: Client;
  beforeEach(async () => {
    ada = await inviteUser(app, owner, { name: "Ada", email: "ada@example.test", password: "exact-passphrase" });
    app.db
      .insert(pagePermissions)
      .values({ pageId: tasks.id, userId: await ada.id(), role: "editor" })
      .run();
  });

  it("gets no name and can't tell a hidden sprint from an invented one", async () => {
    const answer = async (id: string) => {
      ok(await save({ filters: [exactly(id)] }));
      const { body } = await ada.get(`/api/databases/${tasks.id}`);
      expect(body).not.toMatch(/Sprint \d/);
      const { related, views } = JSON.parse(body).database as DatabaseData;
      expect(views[0]!.config.filters).toEqual([exactly(id)]);
      const queried = ok(await ada.post(`/api/databases/${tasks.id}/query`, { viewId: own() }));
      return JSON.stringify([related, queried.rows, queried.related]);
    };
    expect(await answer(s.twelve)).toBe(await answer(randomUUID()));
    const search = (id: string) => ada.get(`/api/databases/${id}/rows/search?q=Sprint`);
    const [hidden, unknown] = [await search(sprints.id), await search(randomUUID())];
    expect([hidden.statusCode, hidden.body]).toEqual([404, unknown.body]);
  });

  it("isn't sent a view at all with a part of the database, and finds only the rows of that part", async () => {
    ok(await save({ filters: [exactly(s.twelve)] }));
    const eva = await inviteUser(app, owner, { name: "Eva", email: "eva@example.test", password: "exact-passphrase" });
    for (const pageId of [task.inOne, s.one])
      app.db
        .insert(pagePermissions)
        .values({ pageId, userId: await eva.id(), role: "editor" })
        .run();
    const paths = [`/api/databases/${tasks.id}`, `/api/databases/${tasks.id}/export`];
    for (const on of [false, true]) {
      usePartialDatabases(on);
      for (const path of paths) expect((await eva.get(path)).statusCode).toBe(404);
      const search = await eva.get(`/api/databases/${sprints.id}/rows/search?q=Sprint`);
      if (on) expect(ok(search)).toEqual({ rows: [{ id: s.one, title: "Sprint 1", icon: null, pageType: "document" }], more: false });
      else expect(search.statusCode).toBe(404);
    }
    usePartialDatabases(false);
  });
});

it("finds rows by their title, the closest first, twenty at a time", async () => {
  const search = async (q?: string) =>
    ok(await owner.get(`/api/databases/${sprints.id}/rows/search${q === undefined ? "" : `?${new URLSearchParams({ q })}`}`));
  await add(sprints.id, "Before Sprint 12");
  await add(sprints.id, "Évolution");
  ok(await owner.delete(`/api/pages/${await add(sprints.id, "Sprint 12 in the trash")}`));
  expect(names((await search("sprint 12")).rows)).toEqual(["Sprint 12", "Before Sprint 12"]);
  expect(names((await search("evol")).rows)).toEqual(["Évolution"]);
  expect(names((await search()).rows)).toEqual(["Sprint 1", "Sprint 12", "Sprint 1", "Before Sprint 12", "Évolution"]);
  for (let i = 0; i < 20; i++) await add(sprints.id, `Week ${i}`);
  for (const q of ["", "week"]) expect(await search(q)).toMatchObject({ more: q === "", rows: { length: 20 } });
  await add(sprints.id, "Week 20");
  expect((await search("week")).more).toBe(true);
});

describe("a public page", () => {
  const anon = () => new Client(app);
  const publish = async (page: string, client = owner) => ok(await client.put(`/api/pages/${page}/public-link`, {})).link.token as string;
  const published = async (token: string, place = "") => {
    const answer = await anon().get(`/api/public/${token}/databases/${tasks.id}${place}`);
    return { rows: names(ok(answer).database.rows), body: answer.body };
  };

  it("shows the rows of the sprint, and none once it is deleted, whatever the other filters say", async () => {
    const always: ViewFilter = { propertyId: sprint.id, operator: "is_not_empty" };
    const configs: ViewConfig[] = [
      { filters: [exactly(s.twelve)] },
      { simpleFilters: [exactly(s.twelve)] },
      { filters: [none(s.twelve)] },
      { filterMode: "or", filters: [exactly(s.twelve), always] },
      { filterMode: "or", filters: [always, exactly(s.twelve, s.one)] },
    ];
    const token = await publish(tasks.id);
    const rows = async () => {
      const seen: string[][] = [];
      for (const config of configs) {
        ok(await save(config));
        seen.push((await published(token)).rows);
      }
      return seen;
    };
    const all = ["In 1", "In 12", "In the other 1", "In 1 and 12"];
    const before = [["In 12", "In 1 and 12"], ["In 12", "In 1 and 12"], ["In 1", "In the other 1", "In none"], all, all];
    expect(await rows()).toEqual(before);
    ok(await owner.delete(`/api/pages/${s.twelve}`));
    expect(await rows()).toEqual(configs.map(() => []));
    expect((await anon().get(`/api/public/${token}/pages/${task.inOne}`)).statusCode).toBe(404);
    ok(await owner.post(`/api/pages/${s.twelve}/restore`));
    expect(await rows()).toEqual(before);
    ok(await owner.delete(`/api/pages/${s.twelve}`));
    ok(await owner.delete(`/api/pages/${s.twelve}/permanent`));
    expect(await rows()).toEqual(configs.map(() => []));
  });

  it("shows none for a filter that no longer fits its column, or names a row of another database", async () => {
    const token = await publish(tasks.id);
    const title = tasks.properties[0]!.id;
    for (const filter of [
      { propertyId: title, operator: "contains", rowIds: [s.one] },
      { propertyId: sprint.id, operator: "contains", rowIds: [] },
      { propertyId: sprint.id, operator: "is_not", rowIds: [s.one] },
      none(task.inOne),
      none(randomUUID()),
      none("@page"),
    ])
      for (const filters of [[filter], [filter, { propertyId: title, operator: "is_not_empty" }]]) {
        store({ filterMode: "or", filters });
        expect((await published(token)).rows, JSON.stringify(filter)).toEqual([]);
      }
  });

  it("shows none when the author of the link can't read the sprint, and says nothing of it", async () => {
    const ada = await inviteUser(app, owner, { name: "Ada", email: "ada@example.test", password: "exact-passphrase" });
    app.db
      .insert(pagePermissions)
      .values({ pageId: tasks.id, userId: await ada.id(), role: "full" })
      .run();
    const token = await publish(tasks.id, ada);
    for (const config of [
      { filters: [exactly(s.twelve)] },
      { filters: [none(s.twelve)] },
      { filterMode: "or" as const, filters: [none(s.twelve), exactly(s.one)] },
    ]) {
      ok(await save(config));
      const { rows, body } = await published(token);
      expect(rows).toEqual([]);
      for (const secret of [s.twelve, s.one, "Sprint 1"]) expect(body).not.toContain(secret);
    }
  });

  it("takes this page from where the view lies, and sends no filter", async () => {
    // A sprint's page with the tasks below it, and a view of them in its text.
    const page = s.twelve;
    const below = ok(await owner.post("/api/databases", { workspaceId: ws, parentId: page, title: "Tasks below" })).database as DatabaseData;
    const link = ok(await owner.post(`/api/databases/${below.id}/properties`, { name: "Sprint", type: "relation", config: { databaseId: sprints.id } }))
      .property.id;
    await add(below.id, "Here", { [link]: [s.twelve] });
    await add(below.id, "There", { [link]: [s.one] });
    const place = `?page=${page}&block=block`;
    const { id: view } = (await read(owner, below.id, place)).views[0]!;
    const setContent = (...content: object[]) =>
      app.db
        .update(pages)
        .set({ contentJson: { type: "doc", content } })
        .where(eq(pages.id, page))
        .run();
    setContent({ type: "databaseBlock", attrs: { pageId: below.id, linked: true, linkId: "block" } });
    const filter = (operator: string, ...rowIds: string[]) => ({ config: { filters: [{ propertyId: link, operator, rowIds }] } });
    const saved = async (at: string, body: object) => ok(await owner.patch(`/api/databases/${below.id}/views/${at}`, body));
    // The database's own view shows nothing.
    await saved(below.views[0]!.id, filter("contains", s.twin));
    const token = await publish(page);
    const seen = async (query: string) => {
      const { body } = await anon().get(`/api/public/${token}/databases/${below.id}${query}`);
      expect(body).not.toMatch(/@page|"filters"/);
      return names(JSON.parse(body).database.rows);
    };
    await saved(view, filter("contains", "@page"));
    expect(await seen(place)).toEqual(["Here"]);
    await saved(view, filter("not_contains", "@page"));
    expect(await seen(place)).toEqual(["There"]);
    // Another page named in the address changes nothing: that view isn't there.
    expect(await seen(`?page=${s.one}&block=block`)).toEqual(await seen(""));
  });
});

describe("the iPad", () => {
  const related = (frames: Map<string, MobileDatabaseFrame>) =>
    new Map([...frames.values()].flatMap((frame) => (frame.type === "relatedRow" ? [[frame.raw.id, frame.label.title]] : [])));

  it("gets the titles of the rows a filter names, follows them, and gets none that is hidden", async () => {
    const unused = await add(sprints.id, "Unused");
    ok(await save({ filters: [exactly(unused, randomUUID())] }));
    const reader = deviceDatabase(app, bearer((await signInDevice(new Client(app), owner)).access_token));
    const { frames, page } = await collect(reader, { databaseId: tasks.id });
    let { cursor } = page;
    const pull = async () => {
      for (;;) {
        const next = responsePage(await reader("changes", { databaseId: tasks.id }, cursor));
        if (next.replace) frames.clear();
        applyPage(frames, next);
        cursor = next.cursor;
        if (!next.more) break;
      }
      // As in a new copy.
      expect(new Map([...frames].sort())).toEqual(new Map([...(await collect(reader, { databaseId: tasks.id })).frames].sort()));
      return related(frames);
    };
    expect(related(frames).get(unused)).toBe("Unused");
    expect(related(frames).size).toBe(4);
    ok(await owner.patch(`/api/pages/${unused}`, { title: "Renamed" }));
    expect((await pull()).get(unused)).toBe("Renamed");
    ok(await owner.patch(`/api/databases/${tasks.id}/rows/${task.inNone}`, { values: { [sprint.id]: [unused] } }));
    expect((await pull()).get(unused)).toBe("Renamed");
    ok(await owner.patch(`/api/databases/${tasks.id}/rows/${task.inNone}`, { values: { [sprint.id]: [] } }));
    expect((await pull()).get(unused)).toBe("Renamed");
    ok(await owner.delete(`/api/pages/${unused}`));
    expect((await pull()).has(unused)).toBe(false);
    ok(await owner.post(`/api/pages/${unused}/restore`));
    expect((await pull()).get(unused)).toBe("Renamed");
    ok(await save({ filters: [exactly(s.one)] }));
    expect((await pull()).has(unused)).toBe(false);

    ok(await save({ filters: [exactly(unused)] }));
    const ada = await inviteUser(app, owner, { name: "Ada", email: "ada@example.test", password: "exact-passphrase" });
    app.db
      .insert(pagePermissions)
      .values({ pageId: tasks.id, userId: await ada.id(), role: "viewer" })
      .run();
    const theirs = await collect(deviceDatabase(app, bearer((await signInDevice(new Client(app), ada)).access_token)), { databaseId: tasks.id });
    expect(related(theirs.frames).size).toBe(0);
    expect(JSON.stringify([...theirs.frames.values()])).not.toContain("Renamed");
  });

  it("gets the page a placed view lies on, for this page, if the relation can name it, and follows its title", async () => {
    const { view } = await placed(s.twin, "placement");
    ok(await owner.patch(`/api/databases/${tasks.id}/rows/${task.inTwin}`, { values: { [sprint.id]: [] } }));
    const reader = deviceDatabase(app, bearer((await signInDevice(new Client(app), owner)).access_token));
    const place = { databaseId: tasks.id, pageId: s.twin, blockId: "placement" };
    const { frames, page } = await collect(reader, place);
    // No row is linked to it, and no filter names it.
    expect(frames.get(JSON.stringify(["relatedRow", sprints.id, s.twin]))).toMatchObject({ label: { title: "Sprint 1", databaseId: sprints.id } });
    ok(await owner.patch(`/api/pages/${s.twin}`, { title: "Autumn" }));
    const changes = responsePage(await reader("changes", place, page.cursor));
    if (changes.replace) frames.clear();
    applyPage(frames, changes);
    expect(related(frames).get(s.twin)).toBe("Autumn");
    ok(await save({ filters: [exactly("@page")] }, view));
    // On a page that is no sprint, and in the database itself, there is nothing to name.
    const note = await owner.createPage(ws, "Note");
    expect(related((await collect(reader, { ...place, pageId: note })).frames).has(note)).toBe(false);
    expect(related((await collect(reader, { databaseId: tasks.id })).frames).has(s.twin)).toBe(false);
  });

  it("lists the rows of this page, and another list for other rows", async () => {
    const { view, place } = await placed(s.one);
    ok(await save({ filters: [exactly("@page")] }, view));
    const headers = bearer((await signInDevice(new Client(app), owner)).access_token);
    const query = new URLSearchParams({ databaseId: tasks.id, pageId: s.one, blockId: "block", views: view });
    const answer = ok(await new Client(app).request("GET", `/api/mobile/v1/database/membership?${query}`, undefined, headers)).views[0];
    expect(answer.rows).toEqual([task.inOne, task.inBoth]);
    expect(names(applyView({ ...(await read(owner, tasks.id, place)), page: s.one }, { filters: [exactly("@page")] }))).toEqual(["In 1", "In 1 and 12"]);
    const basis = (...ids: string[]) => mobileViewMembershipBasis({ filters: [exactly(...ids)] });
    expect(answer.basis).toBe(basis("@page"));
    expect(basis(s.one)).not.toBe(basis(s.twelve));
  });
});
