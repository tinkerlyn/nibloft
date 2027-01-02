import { randomUUID } from "node:crypto";
import { SETUP_STEPS, type NewTrackerInput } from "@nibloft/shared/tracker-setup";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessColumns, auditEvents, trackerSetups } from "../src/db/schema.js";
import { usePartialDatabases } from "./helpers.js";
import {
  ada,
  anna,
  app,
  begin,
  breakStep,
  cleo,
  contentsOf,
  database,
  databasesOf,
  FEATURE,
  goOn,
  named,
  newSpace,
  notFound,
  ok,
  person,
  prepare,
  progressOf,
  setUp,
  space,
  turn,
  waiting,
  WEB,
} from "./tracker-setup-fixture.js";

// Who may set a tracker up, and sharing single projects as its last step.

beforeEach(prepare);
afterEach(() => app.close());
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

describe("for whom", () => {
  it("only an owner of the space starts, continues or hears of a setup", async () => {
    const repair = breakStep("views");
    const stopped = await setUp();
    repair();
    const before = contentsOf(space);
    for (const [who, client] of Object.entries({ ada, cleo })) {
      notFound(await begin(WEB, { client }), who);
      notFound(await client.get(`${FEATURE}/spaces/${space}/setups`), who);
      // Like one that doesn't exist.
      for (const id of [stopped.id, randomUUID()]) {
        notFound(await client.post(`${FEATURE}/setups/${id}/continue`), who);
        notFound(await client.delete(`${FEATURE}/setups/${id}`), who);
      }
    }
    expect(contentsOf(space)).toBe(before);
    // An id that a setup of another space has: nothing is told of that one.
    const mine = await newSpace();
    notFound(await begin(WEB, { into: mine, id: stopped.id }));
    expect(await waiting(mine)).toEqual([]);
    // Finished, with nothing left to refuse, it still isn't shown to them.
    await goOn(stopped.id);
    for (const client of [ada, cleo]) notFound(await client.post(`${FEATURE}/setups/${stopped.id}/continue`));
  });

  it("nobody while the feature is off in the space or on the server", async () => {
    const repair = breakStep("views");
    const stopped = await setUp();
    repair();
    const refused = async () => {
      notFound(await begin());
      notFound(await anna.get(`${FEATURE}/spaces/${space}/setups`));
      notFound(await anna.post(`${FEATURE}/setups/${stopped.id}/continue`));
      notFound(await anna.get(`${FEATURE}/progress/${stopped.opens}`));
    };
    await turn(false);
    await refused();
    await turn(true);
    ok(await anna.patch("/api/admin/plugins/product_management", { enabled: false }));
    await refused();
    ok(await anna.patch("/api/admin/plugins/product_management", { enabled: true }));
    expect((await goOn(stopped.id)).state).toBe("finished");
  });

  it("is asked again before each step: who stops being an owner in the middle doesn't finish", async () => {
    const dora = await person("Dora");
    const doraId = await dora.id();
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: doraId, role: "owner" }));
    // The moment the numbers are on, she is an editor.
    app.db.run(
      sql.raw(`CREATE TEMP TRIGGER demoted AFTER UPDATE OF steps ON tracker_setups WHEN NEW.steps LIKE '%"numbers","state":"done"%'
        BEGIN UPDATE workspace_members SET role = 'editor' WHERE user_id = '${doraId}'; END`),
    );
    const id = randomUUID();
    notFound(await begin(WEB, { client: dora, id }));
    app.db.run(sql.raw("DROP TRIGGER demoted"));
    const [left] = await waiting();
    expect([left!.id, left!.state, left!.failed]).toEqual([id, "stopped", undefined]);
    expect(left!.steps.filter(({ state }) => state === "done").map(({ name }) => name)).toEqual(SETUP_STEPS.slice(0, 5));
    expect((await goOn(id)).state).toBe("finished");
  });

  it("refuses answers that don't fit, and is in the audit log", async () => {
    for (const answers of [
      { ...WEB, name: " " },
      { ...WEB, project: { name: "Website", key: "1WEB" } },
      { ...WEB, way: "waterfall" },
      { ...WEB, colour: "red" },
    ])
      expect((await begin(answers as NewTrackerInput)).statusCode).toBe(400);
    // A place they can't create pages in: of another space, of somebody else, or nowhere.
    const elsewhere = await anna.createPage(await newSpace(), "Elsewhere");
    const hers = await cleo.createPage(await newSpace(cleo), "Hers");
    for (const parentId of [elsewhere, hers, randomUUID()]) notFound(await begin({ ...WEB, parentId }));
    expect(app.db.select().from(trackerSetups).all()).toEqual([]);
    await setUp();
    expect(
      app.db
        .select()
        .from(auditEvents)
        .all()
        .filter(({ details }) => (details as Record<string, unknown> | null)?.tracker === "set_up"),
    ).toHaveLength(1);
  });
});

describe("sharing single projects", () => {
  afterEach(() => usePartialDatabases(false));

  it("while the server can't, the step is open, nothing fails and nothing is offered", async () => {
    const setup = await setUp();
    expect([setup.state, setup.failed, setup.steps.at(-1), setup.offers]).toEqual(["finished", undefined, { name: "sharing", state: "open" }, []]);
    expect(app.db.select().from(accessColumns).all()).toEqual([]);
    expect(await waiting()).toEqual([]);
  });

  it("a tracker from before is offered it once the server can, and done once it is gone it isn't", async () => {
    const [web, ops] = [await setUp(), await setUp({ name: "Ops", project: { name: "Ops", key: "OPS" } })];
    usePartialDatabases();
    expect((await waiting()).map(({ id, state, offers }) => [id, state, offers])).toEqual([
      [web.id, "finished", ["sharing"]],
      [ops.id, "finished", ["sharing"]],
    ]);
    ok(await anna.delete(`${FEATURE}/trackers/${ops.trackerId}`));
    expect((await waiting()).map(({ id }) => id)).toEqual([web.id]);
    const setup = await goOn(web.id);
    expect([setup.steps.at(-1)!.state, setup.offers]).toEqual(["done", []]);
    expect(await waiting()).toEqual([]);
    expect(app.db.select().from(accessColumns).all()).toMatchObject([{ databaseId: web.opens }]);
  });

  it("a tracker from before names who has a project already, and waits until that list was seen", async () => {
    const setup = await setUp();
    const { projects } = await databasesOf(setup);
    const [project] = (await database(projects!)).rows;
    const [item] = (await database(setup.opens)).rows;
    const share = async (who: typeof cleo) => ok(await anna.put(`/api/pages/${project!.id}/shares`, { userId: await who.id(), role: "viewer" }));
    await share(cleo);
    usePartialDatabases();
    const list = async () => ok(await anna.get(`${FEATURE}/setups/${setup.id}/access`)).access;
    const goOnWith = async (seen?: string) => ok(await anna.post(`${FEATURE}/setups/${setup.id}/continue`, { ...(seen && { seen }) })).setup;
    const first = await list();
    expect(first.projects).toMatchObject([{ id: project!.id, people: [{ name: "Cleo", role: "viewer" }] }]);
    expect((await goOnWith()).offers).toEqual(["sharing"]);
    await share(await person("Dora"));
    expect((await goOnWith(first.fingerprint)).offers).toEqual(["sharing"]);
    notFound(await cleo.get(`/api/pages/${item!.id}`));
    expect(app.db.select().from(accessColumns).all()).toEqual([]);
    expect((await goOnWith((await list()).fingerprint)).offers).toEqual([]);
    ok(await cleo.get(`/api/pages/${item!.id}`));
  });

  it("a new one can share a project at once: its page shows its items, and nothing of the others", async () => {
    usePartialDatabases();
    const setup = await setUp();
    expect(setup.steps.at(-1)).toEqual({ name: "sharing", state: "done" });
    const { projects, releases } = await databasesOf(setup);
    const items = await database(setup.opens);
    const [project] = (await database(projects!)).rows;
    const key = named(await database(projects!), "Key").id;
    const other = ok(await anna.post(`/api/databases/${projects}/rows`, { title: "Secret", values: { [key]: "SEC" } })).row.id;
    const [release] = (await database(releases!)).rows;
    const done = named(items, "Status").config.options!.find(({ name }) => name === "Done")!.id;
    const secret = { [named(items, "Project").id]: [other], [named(items, "Release").id]: [release!.id], [named(items, "Status").id]: done };
    ok(await anna.post(`/api/databases/${setup.opens}/rows`, { title: "Hidden", values: secret }));
    ok(await anna.put(`/api/pages/${project!.id}/shares`, { userId: await cleo.id(), role: "editor" }));
    const theirs = await database(setup.opens, cleo);
    expect(theirs.rows.map(({ id }) => id)).toEqual([items.rows[0]!.id]);
    notFound(await cleo.get(`/api/pages/${other}`));
    // Numbers as well: of what they can read.
    expect(await progressOf(project!.id, cleo)).toMatchObject({ done: 0, total: 1 });
    expect(await progressOf(release!.id)).toMatchObject({ done: 1, total: 2 });
    ok(await anna.put(`/api/pages/${release!.id}/shares`, { userId: await cleo.id(), role: "viewer" }));
    expect(await progressOf(release!.id, cleo)).toMatchObject({ done: 0, total: 1 });
  });
});
