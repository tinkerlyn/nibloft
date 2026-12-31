import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  GROUP_SETTINGS,
  groupRows,
  moveToGroup,
  subItemProps,
  viewConfigSchema,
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
import { collect, deviceDatabase } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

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
let devices: Map<Client, Record<string, string>>;
/** What the browser gets, and a device of the same account the same. */
const ask = async (property: string, more: Record<string, string> = {}, client = owner, id = tasks) => {
  const answer = await client.get(`/api/databases/${id}/groups?${new URLSearchParams({ property, ...more })}`);
  let headers = devices.get(client);
  if (!headers) devices.set(client, (headers = bearer((await signInDevice(new Client(app), client)).access_token)));
  const query = new URLSearchParams({ databaseId: id, property, ...more });
  const device = await new Client(app).request("GET", `/api/mobile/v1/database/groups?${query}`, undefined, headers);
  expect([device.statusCode, device.body]).toEqual([answer.statusCode, answer.body]);
  return answer;
};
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
/** Of a device: a UUID that begins with the time. */
const commandId = () => {
  const [time, rest] = [Date.now().toString(16).padStart(12, "0"), randomBytes(9).toString("hex")];
  return `${time.slice(0, 8)}-${time.slice(8)}-7${rest.slice(0, 3)}-8${rest.slice(3, 6)}-${rest.slice(6)}`;
};
const guest = (name: string) => inviteUser(app, owner, { name, email: `${name.toLowerCase()}@example.test`, password: "groups-passphrase" });

beforeEach(async () => {
  app = await makeApp();
  devices = new Map();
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

  it("name with the first hundred the later ones that have a card, in their order, to whoever reads all cards", async () => {
    const more: string[] = [];
    for (let i = 4; i <= 110; i++) more.push(await add(sprints, `Sprint ${i}`));
    const [s105, s107, s109] = [more[101]!, more[103]!, more[105]!];
    // Linked in another order, one of them twice; a template and a card in the trash don't count.
    for (const id of [s109, s105, s109]) await add(tasks, "Later", { [sprint.id]: [id, s.one] });
    ok(await owner.delete(`/api/pages/${await add(tasks, "Gone", { [sprint.id]: [s107] })}`));
    for (const setting of [undefined, "used", "all"] as const) {
      await save({ groupBy: sprint.id, ...(setting && { relatedGroups: setting }) });
      const first = await groups(sprint.id, { viewId: view });
      expect([first.rows.length, first.later], setting).toEqual([100, [s105, s109]]);
      expect(await groups(sprint.id, { viewId: view, cursor: first.nextCursor! })).not.toHaveProperty("later");
    }
    // A filter has its own rows only, and without a view nobody asked for cards.
    await save({ groupBy: sprint.id, relatedGroups: { filters: [{ propertyId: state.id, operator: "is_empty" }] } });
    expect(await groups(sprint.id, { viewId: view })).not.toHaveProperty("later");
    expect(await groups(sprint.id)).not.toHaveProperty("later");

    // Of the sprints, only those shared with them.
    await save({ groupBy: sprint.id });
    usePartialDatabases();
    ok(await owner.put(`/api/databases/${sprints}/properties/${(await column(sprints, "Project", "relation", { databaseId: projects })).id}/meaning`, { single: true }));
    const area = (await read(owner, sprints)).properties.find(({ name }) => name === "Project")!.id;
    setAccessColumn(app.db, await owner.id(), sprints, area);
    for (const id of [s.one, s.two, s.three, ...more].filter((id) => id !== s105)) ok(await owner.patch(`/api/databases/${sprints}/rows/${id}`, { values: { [area]: [p.web] } }));
    const ada = await guest("Ada");
    await give(ada, tasks, "viewer");
    await give(ada, p.web, "viewer");
    const theirs = await ask(sprint.id, { viewId: view }, ada);
    expect(ok(theirs).later).toEqual([s109]);
    expect(theirs.body).not.toContain(s105);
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
      else expect(ok(answer)).toEqual({ rows: [{ id: p.web, title: "Web", icon: null, pageType: "document" }], nextCursor: null, writable: true, readOnly: [""] });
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
    expect(after).toMatchObject({ groupOrder: config.groupOrder, collapsedGroups: [s.one], relatedGroups: open, showPreview: true });
    // Grouped by something else, nothing of the former groups stays.
    ok(await ada.patch(`/api/databases/${tasks}/views/${view}`, { config: { groupBy: project.id } }));
    expect((await read()).views[0]!.config).toEqual({ groupBy: project.id });
  });

  it("say the same to a device as on the web: in its copy, in what a command starts from and in the answer to one", async () => {
    // In Sprints, only the rows linked to a project somebody can read are theirs.
    const area = await column(sprints, "Project", "relation", { databaseId: projects });
    for (const [id, to] of [[s.one, p.web], [s.two, p.app], [s.three, p.web]] as const)
      ok(await owner.patch(`/api/databases/${sprints}/rows/${id}`, { values: { [area.id]: [to] } }));
    usePartialDatabases();
    ok(await owner.put(`/api/databases/${sprints}/properties/${area.id}/meaning`, { single: true }));
    setAccessColumn(app.db, await owner.id(), sprints, area.id);
    const open = { filters: [{ propertyId: state.id, operator: "is" as const, value: "secret" }] };
    const config = { groupBy: sprint.id, groupOrder: [s.three, "", s.one, s.two], collapsedGroups: [s.one, s.two, ""], relatedGroups: open };
    const [ada, ben] = [await guest("Ada"), await guest("Ben")];
    for (const person of [ada, ben]) await give(person, tasks, "editor");
    await give(ben, p.web, "viewer");
    const anon = new Client(app);

    for (const on of [false, true]) {
      usePartialDatabases(on);
      await save(config);
      for (const [person, own] of [[owner, [s.one, s.two, s.three]], [ada, []], [ben, on ? [s.one, s.three] : []]] as [Client, string[]][]) {
        const seen = (list: string[]) => list.filter((id) => !id || own.includes(id));
        const whole = person === owner;
        const expected = { groupBy: sprint.id, groupOrder: seen(config.groupOrder), collapsedGroups: seen(config.collapsedGroups), ...(whole && { relatedGroups: open }) };
        const hidden = [s.one, s.two, s.three].filter((id) => !own.includes(id)).concat(whole ? [] : [state.id, "secret"]);
        const withoutTrace = (value: unknown) => hidden.forEach((text) => expect(JSON.stringify(value)).not.toContain(text));
        expect((await read(person)).views[0]!.config).toEqual(expected);

        const headers = bearer((await signInDevice(anon, person)).access_token);
        const { frames } = await collect(deviceDatabase(app, headers), { databaseId: tasks });
        const sent = [...frames.values()].filter((frame) => frame.type === "view");
        expect(sent.map((frame) => frame.view.config)).toEqual([expected]);
        withoutTrace(sent);

        const revision = async () => ok(await anon.request("GET", `/api/mobile/v1/commands/revisions?${new URLSearchParams({ id: view, kind: "view", databaseId: tasks })}`, undefined, headers));
        const before = await revision();
        withoutTrace(before);
        expect(before.fields.view.value.config).toEqual(expected);
        expect(before.fields["config:groupOrder"].value).toEqual({ value: expected.groupOrder });
        expect(before.fields["config:relatedGroups"].value).toEqual(whole ? { value: open } : null);

        // Folding everything they see, and once more from the state before that: a conflict, which says what there is now.
        const incarnation = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, headers)).watermark.incarnation;
        const fold = async (collapsedGroups: string[]) => {
          const base = { "config:collapsedGroups": before.fields["config:collapsedGroups"].revision };
          const command = { id: commandId(), type: "view.update", payload: { id: view, databaseId: tasks, config: { collapsedGroups } }, base, dependsOn: [] };
          return ok(await anon.post("/api/mobile/v1/commands", { incarnation, commands: [command] }, headers)).outcomes[0];
        };
        const folded = await fold([...own]);
        expect(folded).toMatchObject({ outcome: "applied", target: { fields: { "config:collapsedGroups": { value: { value: [...own] } } } } });
        const refused = await fold([]);
        expect(refused).toMatchObject({ outcome: "conflicted", current: { fields: { "config:collapsedGroups": { value: { value: [...own] } } } } });
        withoutTrace([folded, refused]);
        // What they don't know of is as it was.
        const { collapsedGroups, ...rest } = (await read()).views[0]!.config;
        expect([...collapsedGroups!].sort()).toEqual([...new Set([...own, ...config.collapsedGroups.filter(Boolean)])].sort());
        expect(rest).toEqual({ groupBy: sprint.id, groupOrder: config.groupOrder, relatedGroups: open });
        await save(config);
      }
    }
  });

  /** Somebody's device: what its copy would hold of the view, and a command that starts from that. */
  async function deviceOf(person: Client) {
    const anon = new Client(app);
    const headers = bearer((await signInDevice(anon, person)).access_token);
    const get = async (path: string) => ok(await anon.request("GET", `/api/mobile/v1/${path}`, undefined, headers));
    const { incarnation } = (await get("catalog/snapshot")).watermark;
    type Seen = { fields: Record<string, { value: unknown; revision: string }> };
    const seen = (): Promise<Seen> => get(`commands/revisions?${new URLSearchParams({ id: view, kind: "view", databaseId: tasks })}`);
    const send = async (type: string, more: object, base: object) => {
      const command = { id: commandId(), type, payload: { id: view, databaseId: tasks, ...more }, base, dependsOn: [] };
      return ok(await anon.post("/api/mobile/v1/commands", { incarnation, commands: [command] }, headers)).outcomes[0];
    };
    return {
      seen,
      change: (from: Seen, config: object) =>
        send("view.update", { config }, Object.fromEntries(Object.keys(config).map((key) => [`config:${key}`, from.fields[`config:${key}`]!.revision]))),
      remove: (from: Seen) => send("view.delete", {}, { view: from.fields.view!.revision }),
    };
  }
  /** Ada may change the tasks. She reads no sprint, or one of them where a part of a database can be shared. */
  const partReader = async (part: boolean) => {
    usePartialDatabases(part);
    const ada = await guest("Ada");
    await give(ada, tasks, "editor");
    if (part) await give(ada, s.one, "viewer");
    ok(await owner.post(`/api/databases/${tasks}/views`, { name: "Another", type: "table" }));
    return deviceOf(ada);
  };
  const where = (value: string) => ({ filters: [{ propertyId: state.id, operator: "is" as const, value }] });
  const storedConfig = async () => (await read()).views.find(({ id }) => id === view)?.config;

  for (const part of [false, true])
    for (const [axis, related] of [["groupBy", "relatedGroups"], ["subGroupBy", "relatedSubGroups"]] as const)
      it(`ask before a filter on them goes that somebody isn't sent and others changed (${axis}, ${part ? "part" : "none"} of the rows shared)`, async () => {
        const device = await partReader(part);
        const board = axis === "groupBy" ? { groupBy: sprint.id } : { groupBy: project.id, subGroupBy: sprint.id };
        for (const [before, after] of [[where("open"), where("closed")], [undefined, where("open")]] as const) {
          for (const mine of ["all", "used"]) {
            await save({ ...board, ...(before && { [related]: before }) });
            const seen = await device.seen();
            expect(seen.fields[`config:${related}`]!.value).toBeNull();
            await save({ ...board, [related]: after });
            const refused = await device.change(seen, { [related]: mine });
            expect(refused).toMatchObject({ outcome: "conflicted", current: { fields: { [`config:${related}`]: { value: null } } } });
            expect(JSON.stringify(refused)).not.toContain(state.id);
            expect(await storedConfig()).toEqual({ ...board, [related]: after });
            // "Apply mine" starts from what is there now.
            expect(await device.change(await device.seen(), { [related]: mine })).toMatchObject({ outcome: "applied" });
            expect(await storedConfig()).toEqual({ ...board, [related]: mine });
          }
        }
        // What the server keeps for them needs no question.
        await save({ ...board, [related]: where("open") });
        const seen = await device.seen();
        await save({ ...board, [related]: where("closed") });
        expect(await device.change(seen, { showPreview: true })).toMatchObject({ outcome: "applied" });
        expect(await storedConfig()).toEqual({ ...board, [related]: where("closed"), showPreview: true });
      });

  it.each([false, true])("ask before a view goes, or its order with a new grouping, when a hidden part of it changed (a part shared: %s)", async (part) => {
    const device = await partReader(part);
    const board = { groupBy: sprint.id, groupOrder: [s.two, s.three, s.one], collapsedGroups: [s.two] };
    const regroup = { groupBy: project.id, groupOrder: [], collapsedGroups: [] };
    for (const change of [{ relatedGroups: where("open") }, { groupOrder: [s.three, s.two, s.one] }, { collapsedGroups: [s.three] }]) {
      await save(board);
      const seen = await device.seen();
      await save({ ...board, ...change });
      expect((await device.seen()).fields.view!.value).toEqual(seen.fields.view!.value);
      expect(await device.remove(seen)).toMatchObject({ outcome: "conflicted" });
      if (!("relatedGroups" in change)) expect(await device.change(seen, regroup)).toMatchObject({ outcome: "conflicted" });
      expect(await storedConfig()).toEqual({ ...board, ...change });
    }
    // Another order of what they see leaves the rest where it is, whatever changed there.
    await save(board);
    const seen = await device.seen();
    await save({ ...board, groupOrder: [s.three, s.two, s.one] });
    expect(await device.change(seen, { groupOrder: part ? [s.one, ""] : [""] })).toMatchObject({ outcome: "applied" });
    expect((await storedConfig())!.groupOrder!.filter((id) => id === s.two || id === s.three)).toEqual([s.three, s.two]);
    expect(await device.change(await device.seen(), regroup)).toMatchObject({ outcome: "applied" });
    await save(board);
    expect(await device.remove(await device.seen())).toMatchObject({ outcome: "applied" });
    expect(await storedConfig()).toBeUndefined();
  });

  it.each(["groupBy", "subGroupBy"] as const)("ask before a new grouping that comes alone, when others grouped by something else and back and changed a hidden part (%s)", async (axis) => {
    const device = await partReader(false);
    const { order, collapsed, related } = GROUP_SETTINGS[axis];
    const rest = axis === "groupBy" ? {} : { groupBy: project.id };
    const amount = await column(tasks, "Amount", "number");
    for (const [before, after] of [
      [{ [order]: [s.two, s.three] }, { [order]: [s.three, s.two] }],
      [{ [collapsed]: [s.two] }, { [collapsed]: [s.three] }],
      [{ [related]: where("open") }, { [related]: where("closed") }],
    ]) {
      const board = { ...rest, [axis]: sprint.id };
      await save({ ...board, ...before });
      const seen = await device.seen();
      await save({ ...rest, [axis]: amount.id });
      await save({ ...board, ...after });
      expect((await device.seen()).fields.view!.value).toEqual(seen.fields.view!.value);
      expect(await device.change(seen, { [axis]: amount.id })).toMatchObject({ outcome: "conflicted" });
      expect(await storedConfig()).toEqual({ ...board, ...after });
      expect(await device.change(await device.seen(), { [axis]: amount.id })).toMatchObject({ outcome: "applied" });
      // Nothing of it is hidden: grouped by something else and back is as it was.
      await save(board);
      const plain = await device.seen();
      await save({ ...rest, [axis]: amount.id });
      await save(board);
      expect(await device.change(plain, { [axis]: amount.id })).toMatchObject({ outcome: "applied" });
    }
  });

  it("ask before a view goes, or its order with a new grouping, when others changed options that are only for projects somebody can't read", async () => {
    const forApp = { propertyId: project.id, isAnyOf: [p.app] };
    const stage = await column(tasks, "Stage", "select", {
      options: [{ id: "all", name: "For all" }, ...["one", "two"].map((id) => ({ id, name: `Secret ${id}`, when: forApp }))],
    });
    const device = await partReader(false);
    const board = { groupBy: stage.id, groupOrder: ["one", "two", "all"], collapsedGroups: ["one"] };
    for (const change of [{ groupOrder: ["two", "one", "all"] }, { collapsedGroups: ["two"] }]) {
      await save(board);
      const seen = await device.seen();
      expect([seen.fields["config:groupOrder"]!.value, seen.fields["config:collapsedGroups"]!.value]).toEqual([{ value: ["all"] }, { value: [] }]);
      await save({ ...board, ...change });
      expect(await device.remove(seen)).toMatchObject({ outcome: "conflicted" });
      expect(await device.change(seen, { groupBy: sprint.id, groupOrder: [], collapsedGroups: [] })).toMatchObject({ outcome: "conflicted" });
      expect(await storedConfig()).toEqual({ ...board, ...change });
    }
    expect(await device.remove(await device.seen())).toMatchObject({ outcome: "applied" });
  });

  it("ask nobody who reads them all about a view that is again as it was, also with a row in the trash", async () => {
    ok(await owner.post(`/api/databases/${tasks}/views`, { name: "Another", type: "table" }));
    const device = await deviceOf(owner);
    const board = { groupBy: sprint.id, groupOrder: [s.two, s.three, s.one], collapsedGroups: [s.two], relatedGroups: where("open") };
    await save(board);
    ok(await owner.delete(`/api/pages/${s.two}`));
    const toAndFro = async () => {
      const seen = await device.seen();
      await save({ groupBy: sprint.id });
      await save(board);
      return seen;
    };
    expect(await device.change(await toAndFro(), { groupBy: project.id, groupOrder: [], collapsedGroups: [], relatedGroups: "all" })).toMatchObject({ outcome: "applied" });
    await save(board);
    expect(await device.remove(await toAndFro())).toMatchObject({ outcome: "applied" });
  });

  it("are the only settings of a view that somebody isn't sent whole", async () => {
    const device = await partReader(true);
    const [row, amount] = [{ propertyId: sprint.id, operator: "contains" as const, value: null, rowIds: [s.two] }, await column(tasks, "Amount", "number")];
    const day = await column(tasks, "Day", "date");
    const config: Required<ViewConfig> = {
      columns: [{ propertyId: sprint.id }, { propertyId: amount.id, hidden: true }],
      calculations: { [amount.id]: "sum" },
      filters: [row],
      filterMode: "or",
      simpleFilters: [row],
      sorts: [{ propertyId: sprint.id, direction: "asc" }],
      groupBy: sprint.id,
      groupCategories: true,
      collapsedGroups: [s.two],
      groupOrder: [s.two, s.one],
      relatedGroups: where("open"),
      subGroupBy: sprint.id,
      subGroupCategories: true,
      collapsedSubGroups: [s.two],
      subGroupOrder: [s.two, s.one],
      relatedSubGroups: where("open"),
      dateProperty: day.id,
      calendarMode: "week",
      timelineScale: "week",
      showPreview: false,
      cardSize: "small",
    };
    // A setting that is added belongs here too: is it sent whole?
    expect(Object.keys(config).sort()).toEqual(Object.keys(viewConfigSchema.shape).sort());
    await save(config);
    const stored = (await storedConfig()) as Record<string, unknown>;
    const { fields } = await device.seen();
    const narrowed = Object.keys(config).filter((key) => !isDeepStrictEqual((fields[`config:${key}`]!.value as { value: unknown } | null)?.value, stored[key]));
    expect(narrowed.sort()).toEqual(["collapsedGroups", "collapsedSubGroups", "groupOrder", "relatedGroups", "relatedSubGroups", "subGroupOrder"]);
  });

  it("leave out a row in the trash until it is back", async () => {
    await save({ groupBy: sprint.id, groupOrder: [s.three, s.one] });
    ok(await owner.delete(`/api/pages/${s.three}`));
    const { config } = (await read()).views[0]!;
    expect(config.groupOrder).toEqual([s.one]);
    await save(config);
    ok(await owner.post(`/api/pages/${s.three}/restore`));
    expect((await read()).views[0]!.config.groupOrder).toEqual([s.three, s.one]);
  });

  it("stay in their order when somebody who can't read them all saves the view, and next to their neighbours when they move one", async () => {
    const area = await column(sprints, "Project", "relation", { databaseId: projects });
    const [four, five] = [await add(sprints, "Sprint 4"), await add(sprints, "Sprint 5")];
    for (const id of [s.one, s.three, five]) ok(await owner.patch(`/api/databases/${sprints}/rows/${id}`, { values: { [area.id]: [p.web] } }));
    usePartialDatabases();
    ok(await owner.put(`/api/databases/${sprints}/properties/${area.id}/meaning`, { single: true }));
    setAccessColumn(app.db, await owner.id(), sprints, area.id);
    const [ada, ben] = [await guest("Ada"), await guest("Ben")];
    for (const person of [ada, ben]) await give(person, tasks, "editor");
    await give(ben, p.web, "viewer");

    const groupOrder = [four, five, s.two, "", s.one, s.three];
    await save({ groupBy: sprint.id, groupOrder, collapsedGroups: [s.two, s.one, ""] });
    // As the app does: all settings with each save, those that are the same too.
    const change = async (person: Client, config: ViewConfig) =>
      ok(await person.patch(`/api/databases/${tasks}/views/${view}`, { config: { ...(await read(person)).views[0]!.config, ...config } }));
    const now = async () => (await read()).views[0]!.config;
    const title = (await read()).properties.find(({ type }) => type === "title")!.id;
    for (const [person, seen] of [[ada, [""]], [ben, [five, "", s.one, s.three]]] as [Client, string[]][]) {
      expect((await read(person)).views[0]!.config.groupOrder).toEqual(seen);
      for (const direction of ["asc", "desc"] as const) {
        await change(person, { sorts: [{ propertyId: title, direction }] });
        expect(await now()).toMatchObject({ groupOrder, collapsedGroups: [s.two, s.one, ""], sorts: [{ direction }] });
      }
    }
    // Sprint 3 goes before "No sprint". Sprint 2 stays behind Sprint 5, and Sprint 4 first.
    await change(ben, { groupOrder: [five, s.three, "", s.one] });
    expect((await now()).groupOrder).toEqual([four, five, s.two, s.three, "", s.one]);
    // One that is moved takes the hidden ones behind it along.
    await change(ben, { groupOrder: [s.three, "", s.one, five] });
    expect((await now()).groupOrder).toEqual([four, s.three, "", s.one, five, s.two]);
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

/** The sprint of a task is shown, on its page and in views, only when the task is one of the project Web. */
const arrange = async (on: boolean) => {
  const url = `/api/databases/${tasks}/presentation`;
  const document = on ? { format: 1, layouts: [], properties: { [sprint.id]: { propertyId: project.id, isAnyOf: [p.web] } } } : null;
  ok(await owner.put(url, { baseVersion: ok(await owner.get(url)).version, document }));
};

describe("with a sprint that only some tasks show", () => {
  it("a new card still belongs to the sprint it is added under, and a dragged one goes there", async () => {
    await save({ groupBy: sprint.id, relatedGroups: "all" });
    await arrange(true);
    for (const links of [{ [sprint.id]: [s.two] }, { [sprint.id]: [s.two], [project.id]: [p.app] }]) {
      const { row } = ok(await owner.post(`/api/databases/${tasks}/rows`, { links }));
      expect(row.values).toMatchObject(links);
      expect((await read()).rows.find(({ id }) => id === row.id)!.values[sprint.id]).toEqual([s.two]);
    }
    ok(await owner.patch(`/api/databases/${tasks}/rows/${task.inNone}`, { values: { [sprint.id]: [s.three] } }));
    const { rows, properties, people, related, rollupTargets, views } = await read();
    const listed = await groups(sprint.id, { viewId: view });
    const columns = groupRows(sprint, rows, { rows, properties, people, related, rollupTargets }, views[0]!.config.groupOrder, { rows: listed.rows, empty: true });
    expect(columns.map(({ rows }) => rows.length)).toEqual([2, 3, 1, 0]);
  });

  it("the board keeps what it says of its columns when the arrangement is saved, changed and taken away", async () => {
    const open = { filters: [{ propertyId: state.id, operator: "is" as const, value: "open" }] };
    const config = { groupBy: sprint.id, relatedGroups: open, subGroupBy: project.id, relatedSubGroups: "all" as const, groupOrder: [s.three, s.one], collapsedSubGroups: [p.app] };
    await save(config);
    const now = async () => (await read()).views[0]!.config;
    await arrange(true);
    const { columns, ...rest } = await now();
    expect(columns).toEqual([{ propertyId: sprint.id, hidden: true, auto: true }]);
    expect(rest).toEqual(config);
    // Somebody who can't read the sprints shows the column by hand: theirs from then on, and nothing else changes.
    const ada = await guest("Ada");
    await give(ada, tasks, "editor");
    const seen = (await read(ada)).views[0]!.config;
    expect(seen).not.toHaveProperty("relatedGroups");
    ok(await ada.patch(`/api/databases/${tasks}/views/${view}`, { config: { ...seen, columns: [{ propertyId: sprint.id, hidden: false }] } }));
    const { columns: byHand, ...after } = await now();
    expect(byHand).toEqual([{ propertyId: sprint.id, hidden: false }]);
    expect(after).toEqual(config);
    await arrange(false);
    expect(await now()).toEqual({ ...config, columns: byHand });
  });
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

  it("has no column for a sprint that a card has and doesn't show", async () => {
    await save({ groupBy: sprint.id, relatedGroups: "all", groupOrder: [s.two, s.one], collapsedGroups: [s.two] });
    await arrange(true);
    const { body, columns } = await visit(await page(true));
    expect(columns).toEqual([
      ["Sprint 1", ["In 1"]],
      ["No sprint", ["In 1 and 2", "In none"]],
    ]);
    expect(body).not.toContain(s.two);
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
