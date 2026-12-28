import { randomUUID } from "node:crypto";
import {
  groupRows,
  moveToGroup,
  subItemProps,
  type DatabaseData,
  type DatabaseProperty,
  type RelatedGroups,
  type RelatedGroupsPage,
  type ViewConfig,
} from "@nibloft/shared";
import { recordedChangeSchema } from "@nibloft/shared/row-events";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setAccessColumn } from "../src/access-columns.js";
import { pagePermissions, pages } from "../src/db/schema.js";
import { changesOfDatabase } from "../src/row-change-log.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";

/** Boards by relation: tasks in sprints and projects, some of them without a task. */
let app: FastifyInstance;
let owner: Client;
let ws: string;
let tasks: string;
let sprints: string;
let projects: string;
let sprint: DatabaseProperty;
let project: DatabaseProperty;
let state: DatabaseProperty;
let view: string;
const s = {} as Record<"one" | "two" | "three", string>;
const p = {} as Record<"web" | "app", string>;
const task = {} as Record<"inOne" | "inBoth" | "inNone", string>;

const ok = (answer: LightMyRequestResponse) => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
const database = async (title: string, workspaceId = ws) => ok(await owner.post("/api/databases", { workspaceId, title })).database as DatabaseData;
const column = async (id: string, name: string, type: string, config = {}, twoWay = false): Promise<DatabaseProperty> =>
  ok(await owner.post(`/api/databases/${id}/properties`, { name, type, config, twoWay })).property;
const add = async (databaseId: string, title: string, values = {}): Promise<string> =>
  ok(await owner.post(`/api/databases/${databaseId}/rows`, { title, values })).row.id;
const read = async (client: Client = owner, id = tasks): Promise<DatabaseData> => ok(await client.get(`/api/databases/${id}`)).database;
const save = async (config: ViewConfig, id = tasks) => ok(await owner.patch(`/api/databases/${id}/views/${view}`, { config, type: "board" }));
const ask = (property: string, more: Record<string, string> = {}, client = owner, id = tasks) =>
  client.get(`/api/databases/${id}/groups?${new URLSearchParams({ property, ...more })}`);
const groups = async (property: string, more: Record<string, string> = {}, client = owner, id = tasks): Promise<RelatedGroupsPage> =>
  ok(await ask(property, more, client, id));
const titles = ({ rows }: { rows: { title: string }[] }) => rows.map(({ title }) => title);
const chosen = async (relatedGroups?: RelatedGroups) => {
  await save({ groupBy: sprint.id, ...(relatedGroups && { relatedGroups }) });
  return titles(await groups(sprint.id, { viewId: view }));
};
const give = async (client: Client, pageId: string, role: "viewer" | "editor") =>
  app.db
    .insert(pagePermissions)
    .values({ pageId, userId: await client.id(), role })
    .run();
const guest = (name: string) => inviteUser(app, owner, { name, email: `${name.toLowerCase()}@example.test`, password: "groups-passphrase" });

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  ws = ok(await owner.post("/api/workspaces", { name: "Team" })).workspace.id;
  sprints = (await database("Sprints")).id;
  projects = (await database("Projects")).id;
  const made = await database("Tasks");
  tasks = made.id;
  view = made.views[0]!.id;
  state = await column(sprints, "State", "select", { options: ["Open", "Closed"].map((name) => ({ id: name.toLowerCase(), name })) });
  sprint = await column(tasks, "Sprint", "relation", { databaseId: sprints });
  project = await column(tasks, "Project", "relation", { databaseId: projects }, true);
  s.one = await add(sprints, "Sprint 1", { [state.id]: "closed" });
  s.two = await add(sprints, "Sprint 2", { [state.id]: "open" });
  s.three = await add(sprints, "Sprint 3", { [state.id]: "open" });
  p.web = await add(projects, "Web");
  p.app = await add(projects, "App");
  task.inOne = await add(tasks, "In 1", { [sprint.id]: [s.one], [project.id]: [p.web] });
  task.inBoth = await add(tasks, "In 1 and 2", { [sprint.id]: [s.one, s.two] });
  task.inNone = await add(tasks, "In none");
});
afterEach(async () => {
  usePartialDatabases(false);
  await app.close();
});

describe("the rows a relation can be grouped by", () => {
  it("are all of them, those without a card too, in the order of their database", async () => {
    expect(await groups(sprint.id)).toEqual({
      rows: [s.one, s.two, s.three].map((id, i) => ({ id, title: `Sprint ${i + 1}`, icon: null, pageType: "document" })),
      nextCursor: null,
      writable: true,
    });
    ok(await owner.post(`/api/databases/${sprints}/rows/${s.three}/move`, { after: null }));
    ok(await owner.post(`/api/databases/${sprints}/templates`, {}));
    ok(await owner.delete(`/api/pages/${s.two}`));
    // By its name, as in the rest of the API.
    expect(titles(await groups("sprint"))).toEqual(["Sprint 3", "Sprint 1"]);
  });

  it("have the keys their database gives them", async () => {
    await column(projects, "ID", "unique_id", { prefix: "P" });
    expect((await groups(project.id)).rows.map(({ key }) => key)).toEqual(["P-1", "P-2"]);
  });

  it("come a hundred at a time", async () => {
    for (let i = 4; i <= 101; i++) await add(sprints, `Sprint ${i}`);
    const first = await groups(sprint.id);
    expect([first.rows.length, first.nextCursor]).toEqual([100, "100"]);
    const last = await groups(sprint.id, { cursor: first.nextCursor! });
    expect([titles(last), last.nextCursor]).toEqual([["Sprint 101"], null]);
  });

  it("can be those of the same database: the parents", async () => {
    const parent = subItemProps((ok(await owner.put(`/api/databases/${tasks}/structure`, { subItems: true })), (await read()).properties))!.parent;
    expect(titles(await groups(parent.id))).toEqual(["In 1", "In 1 and 2", "In none"]);
  });

  it("are those the view asks for, for the grouping it has", async () => {
    const open = { filters: [{ propertyId: state.id, operator: "is" as const, value: "open" }] };
    expect(await chosen()).toEqual(["Sprint 1", "Sprint 2", "Sprint 3"]);
    expect(await chosen("used")).toEqual(["Sprint 1", "Sprint 2", "Sprint 3"]);
    expect(await chosen(open)).toEqual(["Sprint 2", "Sprint 3"]);
    // The filter is about sprints: the view's projects are all there.
    expect(titles(await groups(project.id, { viewId: view }))).toEqual(["Web", "App"]);
    await save({ groupBy: project.id, subGroupBy: sprint.id, relatedSubGroups: open });
    expect(titles(await groups(sprint.id, { viewId: view }))).toEqual(["Sprint 2", "Sprint 3"]);
    // A condition that no longer works is left aside, as in every filter.
    ok(await owner.delete(`/api/databases/${sprints}/properties/${state.id}`));
    expect(await chosen(open)).toEqual(["Sprint 1", "Sprint 2", "Sprint 3"]);
  });

  it("refuse what they can't answer, and a view on exact rows or without a condition", async () => {
    const answers = async (...asked: Parameters<typeof ask>[]) =>
      Promise.all(asked.map(async (each) => ((answer) => [answer.statusCode, answer.json().error])(await ask(...each))));
    const title = (await read()).properties.find(({ type }) => type === "title")!.id;
    expect(
      await answers(["Nothing"], [title], [sprint.id, { viewId: randomUUID() }], [sprint.id, { cursor: "-1" }], [sprint.id, {}, owner, randomUUID()]),
    ).toEqual([
      [400, "unknown_property"],
      [400, "not_a_relation"],
      [404, "not_found"],
      [400, expect.any(String)],
      [404, "not_found"],
    ]);
    for (const relatedGroups of [{ filters: [] }, { filters: [{ propertyId: sprint.id, operator: "contains", rowIds: [s.one] }] }, "some"])
      expect((await owner.patch(`/api/databases/${tasks}/views/${view}`, { config: { relatedGroups } })).statusCode).toBe(400);
  });

  it("are none, all the same, where the related database is hidden, in the trash or gone", async () => {
    const elsewhere = await database("Elsewhere", await owner.personalWorkspace());
    await add(elsewhere.id, "Hidden");
    const hidden = await column(tasks, "Hidden", "relation", { databaseId: elsewhere.id });
    const ada = await guest("Ada");
    await give(ada, tasks, "editor");
    const none = { rows: [], nextCursor: null, writable: false };
    expect(await groups(hidden.id, {}, ada)).toEqual(none);
    expect(await groups(sprint.id, {}, ada)).toEqual(none);
    ok(await owner.delete(`/api/pages/${sprints}`));
    expect(await groups(sprint.id)).toEqual(none);
  });

  it("say before a card is dropped whether it can be", async () => {
    const ada = await guest("Ada");
    await give(ada, tasks, "editor");
    for (const id of [sprints, projects]) await give(ada, id, "viewer");
    // The other side of a two-way relation is written too: that takes an editor there.
    expect((await groups(sprint.id, {}, ada)).writable).toBe(true);
    expect((await groups(project.id, {}, ada)).writable).toBe(false);
    expect((await ada.patch(`/api/databases/${tasks}/rows/${task.inOne}`, { values: { [project.id]: [p.app] } })).statusCode).toBe(404);
  });

  it("are cut down to the readable ones, and unknown to a guest of one row", async () => {
    usePartialDatabases();
    ok(await owner.put(`/api/databases/${tasks}/properties/${project.id}/meaning`, { single: true }));
    setAccessColumn(app.db, await owner.id(), tasks, project.id);
    const ada = await guest("Ada");
    const eva = await guest("Eva");
    await give(ada, p.web, "editor");
    await give(eva, task.inOne, "editor");
    const unknown = await ask(project.id, {}, ada, randomUUID());
    for (const on of [false, true]) {
      usePartialDatabases(on);
      expect((await ask(project.id, {}, eva)).body).toBe(unknown.body);
      const answer = await ask(project.id, {}, ada);
      if (!on) expect([answer.statusCode, answer.body]).toEqual([404, unknown.body]);
      else expect(ok(answer)).toEqual({ rows: [{ id: p.web, title: "Web", icon: null, pageType: "document" }], nextCursor: null, writable: false });
      if (on) expect((await ask(project.id, { viewId: view }, ada)).statusCode).toBe(404);
    }
  });

  it("stay within what an API token was given", async () => {
    const personal = await owner.personalWorkspace();
    const mine = await database("Mine", personal);
    const toSprints = await column(mine.id, "Sprint", "relation", { databaseId: sprints });
    const token = ok(await owner.post("/api/tokens", { name: "Script", workspaceIds: [personal], readOnly: true, expiresInDays: null })).token;
    const anon = new Client(app);
    const get = (id: string, property: string) =>
      anon.request("GET", `/api/databases/${id}/groups?property=${property}`, undefined, { authorization: `Bearer ${token}` });
    expect(ok(await get(mine.id, toSprints.id))).toEqual({ rows: [], nextCursor: null, writable: false });
    expect((await get(tasks, sprint.id)).statusCode).toBe(404);
    expect((await anon.get(`/api/databases/${tasks}/groups?property=${sprint.id}`)).statusCode).toBe(401);
  });
});

describe("the groups a view puts in order and folds", () => {
  it("name no row the reader can't read, and lose none when such a reader saves the view", async () => {
    const open = { filters: [{ propertyId: state.id, operator: "is" as const, value: "open" }] };
    const config = { groupBy: sprint.id, groupOrder: [s.three, "", s.one, s.two], collapsedGroups: [s.one, ""], relatedGroups: open };
    await save(config);
    const ada = await guest("Ada");
    await give(ada, tasks, "editor");
    const theirs = async () => (await read(ada)).views[0]!.config;
    expect(await theirs()).toEqual({ groupBy: sprint.id, groupOrder: [""], collapsedGroups: [""] });
    expect((await ada.get(`/api/databases/${tasks}`)).body).not.toMatch(new RegExp([s.one, s.two, s.three, state.id].join("|")));
    const copy = await ada.post(`/api/databases/${tasks}/views`, { name: "Copy", type: "board", duplicateOf: view });
    expect(ok(copy).view.config).toEqual(await theirs());

    ok(await ada.patch(`/api/databases/${tasks}/views/${view}`, { config: { ...(await theirs()), collapsedGroups: [], showPreview: true } }));
    const after = (await read()).views[0]!.config;
    expect(after).toMatchObject({ groupOrder: ["", s.three, s.one, s.two], collapsedGroups: [s.one], relatedGroups: open, showPreview: true });
    // Grouped by something else, nothing of the former groups stays.
    ok(await ada.patch(`/api/databases/${tasks}/views/${view}`, { config: { groupBy: project.id } }));
    expect((await read()).views[0]!.config).toEqual({ groupBy: project.id });
  });

  it("leave out a row in the trash until it is back", async () => {
    await save({ groupBy: sprint.id, groupOrder: [s.three, s.one] });
    ok(await owner.delete(`/api/pages/${s.three}`));
    const { config } = (await read()).views[0]!;
    expect(config.groupOrder).toEqual([s.one]);
    await save(config);
    ok(await owner.post(`/api/pages/${s.three}/restore`));
    expect((await read()).views[0]!.config.groupOrder).toEqual([s.one, s.three]);
  });
});

describe("a card dragged to another column and row of columns", () => {
  const stored = () =>
    app.db
      .select()
      .from(pages)
      .all()
      .map(({ id, props, title }) => ({ id, props, title }));
  const drag = (row: string, values: object) => owner.patch(`/api/databases/${tasks}/rows/${row}`, { values });
  const changes = async () => changesOfDatabase(app.db, await owner.id(), tasks, { since: 0 }).map((line) => recordedChangeSchema.parse(line));

  it("is one operation in the change record, and both sides of the links follow", async () => {
    const before = await changes();
    ok(await drag(task.inOne, { [sprint.id]: [s.three], [project.id]: [p.app] }));
    const made = (await changes()).slice(before.length);
    expect(made.map(({ rowId }) => rowId)).toEqual([task.inOne]);
    expect(Object.keys(made[0]!.cells!).sort()).toEqual([sprint.id, project.id].sort());
    const linked = (await read(owner, projects)).rows.map((row) => row.values[project.config.twinPropertyId!] ?? null);
    expect(linked).toEqual([null, [task.inOne]]);
  });

  it("changes nothing at all when one half is refused", async () => {
    const before = [stored(), await changes()];
    const refused = [
      { [sprint.id]: [s.three], [project.id]: [randomUUID()] },
      { [sprint.id]: [randomUUID()], [project.id]: [p.app] },
    ];
    for (const values of refused) expect((await drag(task.inOne, values)).json().error).toBe("unknown_row");
    expect([stored(), await changes()]).toEqual(before);
  });

  it("is refused where it would make a circle of parents, with the other half", async () => {
    ok(await owner.put(`/api/databases/${tasks}/structure`, { subItems: true }));
    const { parent } = subItemProps((await read()).properties)!;
    ok(await drag(task.inBoth, { [parent.id]: [task.inOne] }));
    const before = stored();
    const answer = await drag(task.inOne, { [parent.id]: [task.inBoth], [sprint.id]: [s.three] });
    expect(answer.statusCode).toBe(400);
    expect(answer.json().message).toEqual(expect.any(String));
    expect(stored()).toEqual(before);
  });

  it("gets the key of the project it goes to", async () => {
    const key = await column(projects, "Key", "text");
    for (const [id, value] of [
      [p.web, "WEB"],
      [p.app, "APP"],
    ] as const)
      ok(await owner.patch(`/api/databases/${projects}/rows/${id}`, { values: { [key.id]: value } }));
    ok(await owner.put(`/api/databases/${tasks}/properties/${project.id}/meaning`, { single: true }));
    const id = await column(tasks, "ID", "unique_id");
    ok(await owner.put(`/api/databases/${tasks}/properties/${id.id}/meaning`, { numberBy: { relationPropertyId: project.id, keyPropertyId: key.id } }));
    const keyOf = async () => (await read()).rows.find((row) => row.id === task.inOne)!.keys?.[id.id];
    expect(await keyOf()).toBe("WEB-1");
    const { row } = ok(await drag(task.inOne, { [project.id]: [p.app], [sprint.id]: [s.two] }));
    expect([row.keys[id.id], await keyOf()]).toEqual(["APP-1", "APP-1"]);
  });
});

it("a new card belongs to the row it is added under", async () => {
  const { row } = ok(await owner.post(`/api/databases/${tasks}/rows`, { links: { [sprint.id]: [s.three], [project.id]: [p.app] } }));
  expect(row.values).toMatchObject({ [sprint.id]: [s.three], [project.id]: [p.app] });
});

it("a renamed, new or deleted sprint changes the answer of the board's database, which the app then asks again", async () => {
  const tag = async () => (await owner.get(`/api/databases/${tasks}`)).headers.etag;
  const seen = [await tag()];
  const next = await add(sprints, "Sprint 4");
  seen.push(await tag());
  ok(await owner.patch(`/api/pages/${next}`, { title: "Autumn" }));
  seen.push(await tag());
  ok(await owner.delete(`/api/pages/${next}`));
  seen.push(await tag());
  expect(new Set(seen).size).toBe(4);
});

describe("a public board", () => {
  const publish = async (id: string) => ok(await owner.put(`/api/pages/${id}/public-link`, { includeSubpages: true })).link.token as string;
  const visit = async (token: string) => {
    const { body } = await new Client(app).get(`/api/public/${token}/databases/${tasks}`);
    const data = JSON.parse(body).database as DatabaseData;
    const board = data.views[0]!;
    const prop = data.properties.find(({ id }) => id === board.config.groupBy);
    const rows = board.rowIds!.map((id) => data.rows.find((row) => row.id === id)!);
    const listed = (board.relatedGroups?.groupBy ?? []).map((id) => ({ id, title: "", icon: null }));
    const shown = prop ? groupRows(prop, rows, data, board.config.groupOrder, { rows: listed, only: true }).filter((g) => g.rows.length) : null;
    return { body, board, columns: shown?.map(({ label, rows }) => [label, titles({ rows })]) };
  };
  /** A page with the tasks below it, and the sprints too when `both`. */
  const page = async (both: boolean) => {
    const { id } = ok(await owner.post("/api/pages", { workspaceId: ws, title: "Plan" })).page;
    for (const each of both ? [tasks, sprints] : [tasks]) ok(await owner.post(`/api/pages/${each}/move`, { parentId: id, position: 0 }));
    return publish(id);
  };

  it("has only the columns with cards, in the order the app has them in", async () => {
    ok(await owner.patch(`/api/pages/${s.two}`, { title: "Autumn" }));
    await save({ groupBy: sprint.id, relatedGroups: "all", collapsedGroups: [s.three], groupOrder: [] });
    const { body, board, columns } = await visit(await page(true));
    expect(columns).toEqual([
      ["Sprint 1", ["In 1", "In 1 and 2"]],
      ["Autumn", ["In 1 and 2"]],
      ["No sprint", ["In none"]],
    ]);
    expect(body).not.toContain(s.three);
    expect(board.config).not.toHaveProperty("relatedGroups");
  });

  it("publishes no card of a column the view leaves out, and none once its condition no longer works", async () => {
    const open = { filters: [{ propertyId: state.id, operator: "is" as const, value: "open" }] };
    await save({ groupBy: sprint.id, relatedGroups: open });
    const token = await page(true);
    const { body, columns } = await visit(token);
    expect(columns).toEqual([
      ["Sprint 2", ["In 1 and 2"]],
      ["No sprint", ["In none"]],
    ]);
    expect(body).not.toContain(task.inOne);
    expect(body).not.toContain(state.id);
    ok(await owner.delete(`/api/databases/${sprints}/properties/${state.id}`));
    expect((await visit(token)).columns).toEqual([["No sprint", ["In none"]]]);
  });

  it("says nothing of sprints the link doesn't publish: one column, and no rows of columns", async () => {
    await save({ groupBy: sprint.id, subGroupBy: project.id, groupOrder: [s.two, s.one] });
    const { body, board, columns } = await visit(await page(false));
    expect(columns).toEqual([["No sprint", ["In 1", "In 1 and 2", "In none"]]]);
    expect(board.config.subGroupBy).toBeNull();
    expect(body).not.toMatch(new RegExp([...Object.values(s), ...Object.values(p), "Sprint 1"].join("|")));
  });
});

it("moves a card as the shared rules have it, from what the server sent", async () => {
  const row = (await read()).rows.find(({ id }) => id === task.inBoth)!;
  const values = { [sprint.id]: moveToGroup(sprint, row.values[sprint.id]!, s.one, s.three) };
  expect(ok(await owner.patch(`/api/databases/${tasks}/rows/${row.id}`, { values })).row.values[sprint.id]).toEqual([s.two, s.three]);
});
