import { COLUMN_MEANINGS } from "@nibloft/shared/property-meanings";
import type { DatabaseProperty } from "@nibloft/shared";
import { pauseText, TRACKER_MEANINGS, type TrackerInfo, type TrackerMeaning, type TrackerPart } from "@nibloft/shared/trackers";
import { t } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditEvents, teams, trackerDatabases, trackers, workspaceOwnership } from "../src/db/schema.js";
import { patchPolicy } from "../src/policy.js";
import { columnsFor, resolveTracker, trackerInfo, trackerOf, trackersIn } from "../src/trackers.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { routesOf } from "./space-feature-fixture.js";

// Trackers of the feature "Product management": found by what columns mean, two in one space, and told to nobody else.

const FEATURE = "/api/features/product_management";
let app: FastifyInstance;
/** Owns the space; also the administrator. */
let anna: Client;
/** An editor of the space, somebody with one database of it, somebody with nothing. */
let ada: Client;
let cleo: Client;
let bob: Client;
let space: string;
let other: string;
let web: Databases;
let ops: Databases;

interface Databases {
  id: string;
  items: string;
  projects: string;
  sprints: string;
  columns: Record<string, string>;
}

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const notFound = (res: LightMyRequestResponse, what = "") => expect([res.statusCode, res.json().error], what).toEqual([404, "not_found"]);
const person = (name: string) => inviteUser(app, anna, { name, email: `${name.toLowerCase()}@example.com`, password: `${name}-password`, locale: "en" });
const database = async (title: string, workspaceId = space) => ok(await anna.post("/api/databases", { workspaceId, title })).database.id as string;
const column = async (databaseId: string, name: string, type: string, config = {}) =>
  ok(await anna.post(`/api/databases/${databaseId}/properties`, { name, type, config })).property.id as string;
const row = async (databaseId: string, title: string, values = {}) =>
  ok(await anna.post(`/api/databases/${databaseId}/rows`, { title, values })).row.id as string;
const columnsOf = async (databaseId: string) => ok(await anna.get(`/api/databases/${databaseId}/properties`)).properties as DatabaseProperty[];

const listed = async (client = anna, id = space) => ok(await client.get(`${FEATURE}/spaces/${id}/trackers`)).trackers as TrackerInfo[];
const shown = async (id: string) => (await listed()).find((tracker) => tracker.id === id)!;
const set = (tracker: string, part: TrackerPart, meaning: string, propertyId: string | null, more = {}) =>
  anna.put(`${FEATURE}/trackers/${tracker}/columns`, { part, meaning, propertyId, ...more });
const inSettings = async (id: string, part: TrackerPart, meaning: TrackerMeaning) =>
  (await shown(id)).parts.find((found) => found.part === part)!.columns.find((found) => found.meaning === meaning)!;
/** What sprints need, as the package for sprints will ask it. */
const sprintsOf = (id: string) => columnsFor(resolveTracker(app.db, id)!, { items: ["tracker.sprint"], sprints: ["tracker.sprint_dates"] });
const said = (id: string) => sprintsOf(id).paused?.map((pause) => pauseText(pause, t));

/** A tracker with columns for projects, sprints and estimates, named after `name`. */
async function makeTracker(name: string): Promise<Databases> {
  const [items, projects, sprints] = [await database(`${name} items`), await database(`${name} projects`), await database(`${name} sprints`)];
  const columns = {
    project: await column(items, "Project", "relation", { databaseId: projects }),
    sprint: await column(items, "Sprint", "relation", { databaseId: sprints }),
    estimate: await column(items, "Estimate", "number"),
    dates: await column(sprints, "Dates", "date"),
  };
  const before = new Set((await listed()).map(({ id }) => id));
  const { trackers: all } = ok(await anna.post(`${FEATURE}/spaces/${space}/trackers`, { items, projects, sprints }));
  const { id } = all.find((tracker: TrackerInfo) => !before.has(tracker.id));
  for (const [part, meaning, propertyId] of [
    ["items", "tracker.project", columns.project],
    ["items", "tracker.sprint", columns.sprint],
    ["items", "tracker.estimate", columns.estimate],
    ["sprints", "tracker.sprint_dates", columns.dates],
  ] as const)
    ok(await set(id, part, meaning, propertyId));
  return { id, items, projects, sprints, columns };
}
const turn = async (enabled: boolean, id = space) => ok(await anna.patch(`/api/workspaces/${id}/features/product_management`, { enabled }));

beforeEach(async () => {
  app = await makeApp();
  anna = await setupAdmin(app);
  [ada, cleo, bob] = [await person("Ada"), await person("Cleo"), await person("Bob")];
  [space, other] = [ok(await anna.post("/api/workspaces", { name: "A" })).workspace.id, ok(await anna.post("/api/workspaces", { name: "B" })).workspace.id];
  ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await ada.id(), role: "editor" }));
  ok(await anna.patch("/api/admin/plugins/product_management", { enabled: true }));
  await turn(true);
  web = await makeTracker("Web");
  ops = await makeTracker("Ops");
  ok(await anna.put(`/api/pages/${web.sprints}/shares`, { userId: await cleo.id(), role: "editor" }));
});
afterEach(() => app.close());
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

describe("found by meaning", () => {
  it("renaming every column and every database breaks nothing", async () => {
    const before = resolveTracker(app.db, web.id)!;
    for (const id of [web.items, web.projects, web.sprints]) {
      ok(await anna.patch(`/api/pages/${id}`, { title: "Something else" }));
      for (const { id: columnId } of await columnsOf(id))
        ok(await anna.patch(`/api/databases/${id}/properties/${columnId}`, { name: `Column ${columnId.slice(0, 6)}` }));
    }
    const after = resolveTracker(app.db, web.id)!;
    const ids = (tracker: typeof before) =>
      Object.values(tracker.parts).map(({ part, columns, pauses }) => [part, Object.entries(columns).map(([meaning, { id }]) => [meaning, id]), pauses]);
    expect(ids(after)).toEqual(ids(before));
    expect(sprintsOf(web.id).columns).toMatchObject({
      items: { "tracker.sprint": { id: web.columns.sprint } },
      sprints: { "tracker.sprint_dates": { id: web.columns.dates } },
    });
    expect((await shown(web.id)).title).toBe("Something else");
  });

  it("a deleted column is said in one line with what rests, and another column repairs it", async () => {
    await column(web.items, "Next sprint", "relation", { databaseId: web.sprints });
    ok(await anna.delete(`/api/databases/${web.items}/properties/${web.columns.sprint}`));
    expect(said(web.id)).toEqual(["The column “Sprint” was deleted. Choose another. Sprints are paused until then."]);
    const { pause, column: none, fitting } = await inSettings(web.id, "items", "tracker.sprint");
    expect([none, pause, fitting.map(({ name }) => name)]).toEqual([
      undefined,
      { part: "items", meaning: "tracker.sprint", reason: "deleted", name: "Sprint" },
      ["Next sprint"],
    ]);
    // The rest goes on.
    expect(columnsFor(resolveTracker(app.db, web.id)!, { items: ["tracker.project", "tracker.estimate"] }).paused).toBeUndefined();
    ok(await set(web.id, "items", "tracker.sprint", fitting[0]!.id));
    expect(said(web.id)).toBeUndefined();
    // Taken away on purpose, the old column is no longer what is said.
    ok(await set(web.id, "items", "tracker.sprint", null));
    expect(said(web.id)).toEqual(["No column is chosen. Sprints are paused until then."]);
  });

  it("another type pauses what needs the column, and damages nothing", async () => {
    const item = await row(web.items, "Header", { [web.columns.estimate!]: 5 });
    const estimate = `/api/databases/${web.items}/properties/${web.columns.estimate}`;
    ok(await anna.patch(estimate, { type: "text" }));
    const rests = () => columnsFor(resolveTracker(app.db, web.id)!, { items: ["tracker.estimate"] }).paused;
    expect(rests()).toEqual([{ part: "items", meaning: "tracker.estimate", reason: "retyped", name: "Estimate" }]);
    expect(said(web.id)).toBeUndefined();
    const cell = async () => ok(await anna.get(`/api/databases/${web.items}/rows/${item}`)).row.values[web.columns.estimate!];
    expect(await cell()).toBe("5");
    ok(await anna.patch(estimate, { type: "number" }));
    // The type alone doesn't bring the meaning back: somebody chooses it.
    expect(rests()).toHaveLength(1);
    ok(await set(web.id, "items", "tracker.estimate", web.columns.estimate!));
    expect([rests(), await cell()]).toEqual([undefined, 5]);
  });

  it("a relation has to point to the database of the same tracker", async () => {
    const wrong = await column(web.items, "Sprint of Ops", "relation", { databaseId: ops.sprints });
    expect((await inSettings(web.id, "items", "tracker.sprint")).fitting.map(({ name }) => name)).toEqual(["Sprint"]);
    expect(ok(await set(web.id, "items", "tracker.sprint", wrong), 400).error).toBe("meaning_unfit");
    // By the general way, which knows no trackers, it can be given: it pauses.
    const meaning = (id: string, body: object) => anna.put(`/api/databases/${web.items}/properties/${id}/meaning`, body);
    ok(await meaning(web.columns.sprint!, { meaning: [] }));
    ok(await meaning(wrong, { meaning: ["tracker.sprint"], single: true }));
    expect(said(web.id)).toEqual([expect.stringContaining("points to a database that isn't in this tracker")]);
    ok(await set(web.id, "items", "tracker.sprint", web.columns.sprint!));
    expect(said(web.id)).toBeUndefined();
  });

  it("one entry only is set with the meaning that needs it, and rows with several are asked about", async () => {
    const config = async (id: string) => (await columnsOf(web.items)).find((found) => found.id === id)!.config;
    expect((await config(web.columns.project!)).single).toBe(true);
    const several = await column(web.items, "Sprints", "relation", { databaseId: web.sprints });
    const [one, two] = [await row(web.sprints, "1"), await row(web.sprints, "2")];
    const item = await row(web.items, "Header", { [several]: [one, two] });
    const refused = ok(await set(web.id, "items", "tracker.sprint", several), 409);
    expect([refused.error, refused.total]).toEqual(["several_entries", 1]);
    // Refused as a whole: the sprint is still the column it was.
    expect((await inSettings(web.id, "items", "tracker.sprint")).column?.id).toBe(web.columns.sprint);
    ok(await set(web.id, "items", "tracker.sprint", several, { keep: "first" }));
    expect(ok(await anna.get(`/api/databases/${web.items}/rows/${item}`)).row.values[several]).toEqual([one]);
    expect((await config(web.columns.sprint!)).meaning).toBeUndefined();
  });

  it("every meaning of the plan is in one of the parts, and takes the types it says", async () => {
    const all = Object.keys(COLUMN_MEANINGS).filter((meaning) => meaning.startsWith("tracker."));
    expect([...new Set(Object.values(TRACKER_MEANINGS).flatMap((list) => list.map(({ meaning }) => meaning as string)))].sort()).toEqual(all.sort());
    for (const [meaning, type, unfit] of [
      ["tracker.type", "select", "text"],
      ["tracker.priority", "select", "status"],
      ["tracker.labels", "multi_select", "select"],
      ["tracker.reporter", "created_by", "last_edited_by"],
      ["tracker.reviewer", "person", "created_by"],
      ["tracker.agent", "select", "multi_select"],
      ["tracker.accepted", "checkbox", "select"],
    ] as const) {
      const [fits, not] = [await column(web.items, `${meaning} yes`, type), await column(web.items, `${meaning} no`, unfit)];
      expect(ok(await set(web.id, "items", meaning, not), 400).error, meaning).toBe("meaning_unfit");
      ok(await set(web.id, "items", meaning, fits));
      expect((await inSettings(web.id, "items", meaning)).column?.id, meaning).toBe(fits);
    }
    // A meaning belongs to its database.
    expect((await set(web.id, "projects", "tracker.sprint", web.columns.sprint!)).statusCode).toBe(400);
  });
});

describe("two trackers in one space", () => {
  it("work side by side", async () => {
    expect((await listed()).map(({ title }) => title)).toEqual(["Web items", "Ops items"]);
    ok(await anna.delete(`/api/databases/${web.items}/properties/${web.columns.sprint}`));
    expect([sprintsOf(web.id).paused?.length, sprintsOf(ops.id).paused]).toEqual([1, undefined]);
    const [a, b] = [await row(web.items, "In Web"), await row(ops.items, "In Ops")];
    expect([a, b, web.sprints, ops.projects].map((id) => trackerOf(app.db, id)).map((found) => [found?.tracker.id, found?.part])).toEqual([
      [web.id, "items"],
      [ops.id, "items"],
      [web.id, "sprints"],
      [ops.id, "projects"],
    ]);
    expect(trackerOf(app.db, await anna.createPage(space, "A page"))).toBeUndefined();
  });

  it("a database can't be in two, nor twice in one", async () => {
    const [free, another] = [await database("Free"), await database("Another")];
    const add = (body: object) => anna.post(`${FEATURE}/spaces/${space}/trackers`, body);
    expect(ok(await add({ items: free, projects: ops.projects }), 409).error).toBe("database_in_tracker");
    expect(ok(await add({ items: free, projects: free }), 409).error).toBe("database_in_tracker");
    expect(ok(await anna.patch(`${FEATURE}/trackers/${web.id}`, { releases: ops.sprints }), 409).error).toBe("database_in_tracker");
    expect(await listed()).toHaveLength(2);
    ok(await add({ items: free, projects: another }));
    expect((await listed()).map(({ title }) => title)).toEqual(["Web items", "Ops items", "Free"]);
  });

  it("databases can be changed and swapped, and removing a tracker deletes nothing else", async () => {
    const change = (body: object) => anna.patch(`${FEATURE}/trackers/${web.id}`, body);
    ok(await change({ items: web.projects, projects: web.items }));
    expect(resolveTracker(app.db, web.id)!.parts.items!.databaseId).toBe(web.projects);
    ok(await change({ items: web.items, projects: web.projects, sprints: null }));
    expect(said(web.id)).toEqual(["No database is chosen, or it was deleted. Choose one. Sprints are paused until then."]);
    for (const body of [{}, { items: null }, { sprint: web.sprints }]) expect((await change(body)).statusCode).toBe(400);
    ok(await change({ sprints: web.sprints }));
    expect(said(web.id)).toBeUndefined();

    const before = await columnsOf(web.items);
    expect(ok(await anna.delete(`${FEATURE}/trackers/${web.id}`)).trackers).toHaveLength(1);
    expect(await columnsOf(web.items)).toEqual(before);
    expect(app.db.select().from(trackerDatabases).all()).toHaveLength(3);
    // Added again, it knows its columns.
    ok(await anna.post(`${FEATURE}/spaces/${space}/trackers`, { items: web.items, projects: web.projects, sprints: web.sprints }));
    expect(sprintsOf((await listed())[1]!.id).paused).toBeUndefined();
    const logged = app.db
      .select()
      .from(auditEvents)
      .all()
      .filter(({ action }) => action === "workspace.feature_set");
    expect(logged.map(({ details }) => (details as { tracker?: string }).tracker).filter(Boolean)).toEqual([
      "added",
      "added",
      "changed",
      "changed",
      "changed",
      "removed",
      "added",
    ]);
  });
});

describe("who is told", () => {
  /** Every route of the feature for the tracker "Web", with what it needs. */
  const walk = async (client: Client) => {
    const answers: LightMyRequestResponse[] = [];
    for (const { method, url } of routesOf(app, { page: web.items, space, own: web.id }))
      answers.push(await client.request(method, url, method === "GET" || method === "DELETE" ? undefined : {}));
    return answers;
  };
  const columnUse = (client: Client, id: string) => client.get(`${FEATURE}/databases/${id}`);

  it("with the feature off in the space, or forbidden by the policy, nobody is told anything, and it all comes back", async () => {
    const before = await listed();
    app.db.insert(teams).values({ id: "team_a", name: "Team" }).run();
    app.db.insert(workspaceOwnership).values({ workspaceId: space, teamId: "team_a" }).run();
    const allow = (revision: number, list: string[]) =>
      patchPolicy(app.db, { kind: "team", id: "team_a" }, revision, { pluginAllowlist: list }, (id) => app.plugins.isInstalled(id));
    let revision = 0;
    for (const [off, on] of [
      [() => turn(false), () => turn(true)],
      [
        () => anna.patch("/api/admin/plugins/product_management", { enabled: false }),
        () => anna.patch("/api/admin/plugins/product_management", { enabled: true }),
      ],
      [() => allow(revision++, []), () => allow(revision++, ["product_management"])],
    ] as const) {
      await off();
      for (const client of [anna, ada, cleo]) for (const res of await walk(client)) notFound(res, res.raw.req.url);
      await on();
      expect(await listed()).toEqual(before);
    }
  });

  it("members read them, and only owners change them", async () => {
    expect(await listed(ada)).toEqual(await listed());
    const answers = await walk(ada);
    const statuses = Object.fromEntries(
      routesOf(app, { page: web.items, space, own: web.id }).map(({ method, url }, i) => [`${method} ${url.slice(FEATURE.length)}`, answers[i]!.statusCode]),
    );
    expect(statuses).toEqual({
      [`GET /spaces/${space}/trackers`]: 200,
      [`POST /spaces/${space}/trackers`]: 404,
      [`PATCH /trackers/${web.id}`]: 404,
      [`DELETE /trackers/${web.id}`]: 404,
      [`PUT /trackers/${web.id}/columns`]: 404,
      [`GET /databases/${web.items}`]: 200,
      // Setting one up is for owners (tracker-setup-rights.test.ts); the numbers are of what they can read.
      [`GET /spaces/${space}/setups`]: 404,
      [`POST /spaces/${space}/setups`]: 404,
      [`POST /setups/${web.id}/continue`]: 404,
      [`DELETE /setups/${web.id}`]: 404,
      [`GET /setups/${web.id}/access`]: 404,
      [`GET /spaces/${space}/adoptable`]: 404,
      [`POST /spaces/${space}/comparison`]: 404,
      [`GET /progress/${web.items}`]: 200,
      // Of GitHub repositories, members hear which there are (github.test.ts).
      [`GET /spaces/${space}/github`]: 200,
      [`POST /spaces/${space}/github`]: 404,
      [`PATCH /github/${web.id}`]: 404,
      [`DELETE /github/${web.id}`]: 404,
      [`GET /spaces/${space}/github/projects`]: 404,
      [`PUT /github/${web.id}/projects/${web.items}`]: 404,
      [`DELETE /github/${web.id}/projects/${web.items}`]: 404,
      [`GET /databases/${web.items}/pull-requests`]: 200,
      [`GET /pages/${web.items}/pull-requests`]: 200,
      // Of every feature: whether it is on for a page they can read.
      [`GET /on/${web.items}`]: 200,
    });
    expect(await listed()).toHaveLength(2);
  });

  it("somebody with one database is told what that one is for, and nothing of the others", async () => {
    for (const client of [cleo, bob]) {
      notFound(await client.get(`${FEATURE}/spaces/${space}/trackers`));
      for (const id of [web.items, web.projects, ops.items, ops.sprints]) notFound(await columnUse(client, id));
      notFound(await client.delete(`${FEATURE}/trackers/${web.id}`));
    }
    notFound(await columnUse(bob, web.sprints));
    const answer = await columnUse(cleo, web.sprints);
    expect(ok(answer).tracker).toEqual({
      part: "sprints",
      columns: [{ meaning: "tracker.sprint_dates", column: { id: web.columns.dates, name: "Dates" }, fitting: [{ id: web.columns.dates, name: "Dates" }] }],
    });
    for (const secret of [web.id, web.items, web.projects, "Web items", "Web projects"]) expect(answer.body).not.toContain(secret);
  });

  it("somebody with the work items alone hears nothing of a database they can't read, also when it is in the trash or moved", async () => {
    ok(await anna.put(`/api/pages/${web.items}/shares`, { userId: await bob.id(), role: "editor" }));
    const sprint = async (client: Client) =>
      (ok(await columnUse(client, web.items)).tracker.columns as { meaning: string; pause?: object }[]).find(({ meaning }) => meaning === "tracker.sprint")!
        .pause;
    const missing = { part: "sprints", reason: "no_database" };
    ok(await anna.delete(`/api/pages/${web.sprints}`));
    expect(await sprint(ada)).toEqual({ part: "sprints", reason: "trashed", name: "Web sprints" });
    expect(await sprint(bob)).toEqual(missing);
    expect((await columnUse(bob, web.items)).body).not.toContain("Web sprints");
    ok(await anna.post(`/api/pages/${web.sprints}/restore`));
    expect(await sprint(bob)).toBeUndefined();
    ok(await anna.post(`/api/pages/${web.sprints}/move`, { workspaceId: other, parentId: null }));
    expect(await sprint(bob)).toEqual(missing);
  });

  it("meanings are offered only in a database of a tracker", async () => {
    const offered = ok(await columnUse(ada, web.items)).tracker;
    expect([offered.title, offered.part]).toEqual(["Web items", "items"]);
    expect(offered.columns.find(({ meaning }: { meaning: string }) => meaning === "tracker.estimate").fitting).toEqual([
      { id: web.columns.estimate, name: "Estimate" },
    ]);
    expect(ok(await columnUse(ada, await database("Plain")))).toEqual({ tracker: null });
    expect(ok(await columnUse(ada, await row(web.items, "An item")))).toEqual({ tracker: null });
  });

  it("a database of another space can't be reached through a tracker, whether the feature is on there or not", async () => {
    const [foreign, page] = [await database("Foreign", other), await anna.createPage(space, "A page")];
    for (const on of [false, true]) {
      await turn(on, other);
      notFound(await anna.post(`${FEATURE}/spaces/${space}/trackers`, { items: foreign, projects: await database("Free") }));
      notFound(await anna.patch(`${FEATURE}/trackers/${web.id}`, { releases: foreign }));
    }
    notFound(await anna.patch(`${FEATURE}/trackers/${web.id}`, { releases: page }));
    notFound(await set(web.id, "items", "tracker.estimate", web.columns.dates!));
    expect(await listed()).toHaveLength(2);
  });
});

describe("what happens to databases and spaces", () => {
  const everything = async () => {
    for (const { id } of trackersIn(app.db, space)) {
      const info = await shown(id);
      for (const { part, pause } of info.parts) if (pause) expect(pauseText(pause, t), part).not.toBe("");
    }
    for (const id of [web.items, web.projects, web.sprints]) expect([200, 404]).toContain((await anna.get(`${FEATURE}/databases/${id}`)).statusCode);
  };

  it("in the trash, everything of it rests, and restored it is back", async () => {
    ok(await anna.delete(`/api/pages/${web.sprints}`));
    await everything();
    expect(said(web.id)).toEqual(["“Web sprints” is in the trash. Restore it or choose another database. Sprints are paused until then."]);
    // Other parts can still be changed without it.
    ok(await anna.patch(`${FEATURE}/trackers/${web.id}`, { releases: await database("Releases") }));
    ok(await anna.post(`/api/pages/${web.sprints}/restore`));
    expect(said(web.id)).toBeUndefined();
  });

  it("deleted for good, its line goes, also with the work items and with all of them", async () => {
    for (const [id, left] of [
      [web.sprints, 2],
      [web.items, 1],
      [web.projects, 0],
    ] as const) {
      ok(await anna.delete(`/api/pages/${id}`));
      ok(await anna.delete(`/api/pages/${id}/permanent`));
      await everything();
      expect(Object.keys(resolveTracker(app.db, web.id)!.parts)).toHaveLength(left);
    }
    expect((await shown(web.id)).title).toBe("");
    ok(await anna.patch(`${FEATURE}/trackers/${web.id}`, { items: await database("New items"), projects: await database("New projects") }));
    expect((await shown(web.id)).title).toBe("New items");
    ok(await anna.delete(`${FEATURE}/trackers/${web.id}`));
  });

  it("moved to another space, it is gone for the tracker, can join one there, and is back when it returns", async () => {
    await turn(true, other);
    const move = async (to: string) => ok(await anna.post(`/api/pages/${web.sprints}/move`, { workspaceId: to, parentId: null }));
    await move(other);
    await everything();
    expect(said(web.id)).toEqual(["The database was moved to another space. Choose another one. Sprints are paused until then."]);
    expect(JSON.stringify(await listed())).not.toContain("Web sprints");
    expect(ok(await anna.get(`${FEATURE}/databases/${web.sprints}`))).toEqual({ tracker: null });
    await move(space);
    expect(said(web.id)).toBeUndefined();

    await move(other);
    ok(await anna.post(`${FEATURE}/spaces/${other}/trackers`, { items: web.sprints, projects: await database("There", other) }));
    expect((await listed(anna, other))[0]!.title).toBe("Web sprints");
    await move(space);
    await everything();
    expect(Object.keys(resolveTracker(app.db, web.id)!.parts).sort()).toEqual(["items", "projects"]);
  });

  it("when the work items move away, the tracker no longer says what they are called, and a database in the trash can't be chosen", async () => {
    ok(await anna.post(`/api/pages/${web.items}/move`, { workspaceId: other, parentId: null }));
    await everything();
    expect((await shown(web.id)).title).toBe("");
    expect(JSON.stringify(await listed(ada))).not.toContain("Web items");
    const gone = await database("Gone");
    ok(await anna.delete(`/api/pages/${gone}`));
    notFound(await anna.patch(`${FEATURE}/trackers/${web.id}`, { releases: gone }));
    notFound(await anna.post(`${FEATURE}/spaces/${space}/trackers`, { items: gone, projects: await database("Free") }));
  });

  it("the tracker itself is for who has a role on all of its databases that are in the space", async () => {
    const tracker = resolveTracker(app.db, web.id)!;
    expect(trackerInfo(app.db, await ada.id(), tracker)?.id).toBe(web.id);
    for (const client of [cleo, bob]) expect(trackerInfo(app.db, await client.id(), tracker)).toBeUndefined();
  });

  it("goes with its space, and a space without pages keeps a tracker that can be removed", async () => {
    ok(await anna.delete(`/api/workspaces/${space}/content`));
    await everything();
    ok(await anna.delete(`${FEATURE}/trackers/${web.id}`));
    ok(await anna.delete(`/api/workspaces/${space}`));
    expect([app.db.select().from(trackers).all(), app.db.select().from(trackerDatabases).all()]).toEqual([[], []]);
  });

  it("a copy of a database keeps what its columns mean, and is in no tracker", async () => {
    const { page } = ok(await anna.post(`/api/pages/${web.items}/duplicate`, {}));
    const copied = (await columnsOf(page.id)).filter(({ config }) => config.meaning?.length);
    expect(copied.map(({ name }) => name).sort()).toEqual(["Estimate", "Project", "Sprint"]);
    expect(trackerOf(app.db, page.id)).toBeUndefined();
    expect(await listed()).toHaveLength(2);
  });
});
