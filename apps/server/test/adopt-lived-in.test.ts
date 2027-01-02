import type { DatabaseData } from "@nibloft/shared";
import type { AdoptDraftInput } from "@nibloft/shared/tracker-adopt";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAccessColumn } from "../src/access-columns.js";
import { accessColumns, groupMembers, groups, invitations, pageGroupPermissions, pages } from "../src/db/schema.js";
import { NOTICE_WAIT } from "../src/notices.js";
import { addRow, adopt, columnIn, comparisonOf, draftOf, idOf, makeDatabase, makeHub, read, start } from "./adopt-hub.js";
import { usePartialDatabases, type Client } from "./helpers.js";
import {
  ada,
  anna,
  app,
  breakStep,
  cleo,
  contentsOf,
  FEATURE,
  goOn,
  mails,
  named,
  notFound,
  ok,
  person,
  prepare,
  space,
  waiting,
} from "./tracker-setup-fixture.js";

// A tracker of databases in which people are at work: who is told, what is locked, what is in the trash, and what changes on the way.

beforeEach(prepare);
afterEach(() => (usePartialDatabases(false), app.close()));
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let projects: DatabaseData;
let items: DatabaseData;
let web: string;
/** A project, and work items with some columns more. */
async function team(...more: Parameters<typeof makeDatabase>[1]) {
  projects = await makeDatabase("Projects", [["Key", "text"]]);
  web = await addRow(projects, "Website");
  items = await makeDatabase("Tasks", [["Status", "status"], ["Project", "relation", { databaseId: projects.id }, true], ["Nr", "text"], ...more]);
}
const item = (title: string, project: string | null = null, cells: Record<string, unknown> = {}) =>
  addRow(items, title, { ...(project && { Project: [project] }), ...cells });
const draft = (more: Partial<AdoptDraftInput> = {}): AdoptDraftInput => ({ databases: { items: items.id, projects: projects.id }, ...more });
const lock = async (id: string, locked = true) => ok(await anna.patch(`/api/pages/${id}`, { locked }));
const projectOf = async (id: string) => (await read(items.id)).rows.find((row) => row.id === id)!.values[idOf(items, "Project")] ?? null;
const write = async (id: string, cells: Record<string, unknown>, data = items) =>
  ok(
    await anna.patch(`/api/databases/${data.id}/rows/${id}`, {
      values: Object.fromEntries(Object.entries(cells).map(([name, value]) => [idOf(data, name), value])),
    }),
  );
const keyOf = (id: string) => app.db.$client.prepare("SELECT key FROM item_keys WHERE page_id = ? AND current = 1").pluck().get(id) as string | undefined;

describe("who is told", () => {
  const delivered = async () => {
    await app.eventDelivery.idle();
    await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
    await app.eventDelivery.idle();
    await app.mailer.idle();
  };
  /** All that somebody was told of: the list in the app shows only the first ones. */
  const told = async (who: Client) =>
    app.db.$client
      .prepare("SELECT * FROM notifications WHERE user_id = ? ORDER BY id")
      .all(await who.id())
      .map((line) => JSON.stringify(line));

  it("nobody of each item: not who watches it or a view it comes into, nor who is responsible, by a notice or by e-mail", async () => {
    await team(["Who", "person"]);
    const viewOf = async (data: DatabaseData, filter: Record<string, unknown>) => {
      const { view } = ok(await anna.post(`/api/databases/${data.id}/views`, { name: "Watched", type: "table" }));
      ok(await anna.patch(`/api/databases/${data.id}/views/${view.id}`, { config: { filters: [filter] } }));
      ok(await ada.put(`/api/views/${view.id}/watch`, { watching: true }));
    };
    await viewOf(items, { propertyId: idOf(items, "Project"), operator: "contains", rowIds: [web] });
    await viewOf(projects, { propertyId: idOf(projects, "Key"), operator: "is_not_empty" });
    const ids: string[] = [];
    for (let i = 0; i < 60; i++) ids.push(await item(`Item ${i}`, null, { Who: [await ada.id()] }));
    ok(
      await anna.put("/api/admin/mail", {
        provider: "smtp",
        from: "Nibloft <nibloft@example.com>",
        smtp: { host: "127.0.0.1", port: 25, security: "none", user: "" },
      }),
    );
    ok(await ada.put("/api/account/email", { watched: true }));
    for (const id of [...ids.slice(0, 5), web]) ok(await ada.put(`/api/pages/${id}/watch`, { watching: true }));
    await delivered();
    const [before, mailed] = [await told(ada), mails.length];
    const changes = () => app.db.$client.prepare("SELECT count(*) FROM row_changes WHERE database_id = ?").pluck().get(items.id) as number;
    const recorded = changes();

    const { setup } = await adopt(draft({ defaultProject: web, numbers: { on: true, from: null }, keys: { [web]: "WEB" } }));
    expect(setup.state).toBe("finished");
    expect(await projectOf(ids[59]!)).toEqual([web]);
    await delivered();
    expect(await told(ada)).toEqual(before);
    expect(mails).toHaveLength(mailed);
    // What happened to each item is on its page all the same.
    expect(changes() - recorded).toBeGreaterThanOrEqual(60);

    // They still watch: the next change by hand is told.
    await write(ids[0]!, { Status: named(await read(items.id), "Status").config.options!.at(-1)!.id });
    const late = await item("Late", web);
    await delivered();
    expect((await told(ada)).length).toBeGreaterThan(before.length);
    expect(mails.length).toBeGreaterThan(mailed);
    expect(late).toBeTruthy();
  });
});

describe("a setup that stopped", () => {
  it.each(["columns", "tracker"] as const)("at %s, and another one finished with these databases: it can only be discarded", async (step) => {
    const hub = await makeHub();
    const repair = breakStep(step);
    const { setup: old } = await adopt(draftOf(hub));
    repair();
    expect([old.state, old.failed?.step]).toEqual(["stopped", step]);
    expect((await adopt(draftOf(hub))).setup.state).toBe("finished");
    const before = JSON.parse(contentsOf(space));
    const still = await goOn(old.id);
    expect([still.state, still.failed?.step]).toEqual(["stopped", step]);
    expect(still.failed!.message).toMatch(/^“Packages” is part of another tracker/);
    const { steps: _steps, ...after } = JSON.parse(contentsOf(space));
    expect({ ...after, steps: before.steps }).toEqual(before);
    ok(await anna.delete(`${FEATURE}/setups/${old.id}`));
    expect((await waiting()).some(({ id }) => id === old.id)).toBe(false);
    expect((await read(hub.packages.id)).properties.map(({ name }) => name)).toEqual(
      before.columns
        .filter(({ database_id }: any) => database_id === before.columns.find(({ name }: any) => name === "Phase").database_id)
        .map(({ name }: any) => name),
    );
  });

  it("at its first step asks for the databases as well", async () => {
    await team();
    const repair = breakStep("databases");
    const { setup } = await adopt({ databases: { items: items.id, projects: null } });
    repair();
    expect(setup.failed?.step).toBe("databases");
    await lock(items.id);
    const before = contentsOf(space);
    expect((await goOn(setup.id)).failed).toMatchObject({ step: "databases", message: expect.stringContaining("“Tasks”") });
    expect(JSON.parse(contentsOf(space)).pages).toEqual(JSON.parse(before).pages);
    await lock(items.id, false);
    expect((await goOn(setup.id)).state).toBe("finished");
  });

  it("leaves a key that somebody wrote in the meantime, and uses it", async () => {
    await team();
    const one = await item("One", web);
    const repair = breakStep("numbers");
    const { setup } = await adopt(draft({ numbers: { on: true, from: null }, keys: { [web]: "WEB" } }));
    repair();
    expect(setup.failed?.step).toBe("numbers");
    await write(web, { Key: "SITE" }, projects);
    expect((await goOn(setup.id)).state).toBe("finished");
    expect((await read(projects.id)).rows[0]!.values[idOf(projects, "Key")]).toBe("SITE");
    expect(keyOf(one)).toBe("SITE-1");
  });

  it.each(["in the trash", "gone for good"])("puts nothing into a project that is %s by then", async (where) => {
    await team();
    const one = await item("One");
    const repair = breakStep("tracker");
    const { setup } = await adopt(draft({ defaultProject: web }));
    repair();
    ok(await anna.delete(`/api/pages/${web}`));
    if (where === "gone for good") ok(await anna.delete(`/api/pages/${web}/permanent`));
    expect((await goOn(setup.id)).state).toBe("finished");
    expect(await projectOf(one)).toBeNull();
    const stored = app.db.select({ props: pages.props }).from(pages).where(eq(pages.id, one)).get()!.props;
    expect(stored?.[idOf(items, "Project")]).toBeUndefined();
  });

  it("keeps nothing of a step that changes a value", async () => {
    await team();
    const one = await item("One", web, { Nr: "12" });
    // As a fault in the step itself would: it writes to a cell that is somebody's.
    app.db.$client.exec(`CREATE TEMP TRIGGER wrong AFTER INSERT ON database_properties WHEN NEW.database_id = '${items.id}'
      BEGIN UPDATE pages SET props = json_set(props, '$."${idOf(items, "Nr")}"', '13') WHERE id = '${one}'; END`);
    const before = (await read(items.id)).properties.length;
    const { setup } = await adopt(draft());
    expect([setup.state, setup.failed?.step]).toEqual(["stopped", "columns"]);
    expect(setup.failed!.message).toContain("“One”");
    const now = await read(items.id);
    expect([now.properties.length, now.rows[0]!.values[idOf(items, "Nr")]]).toEqual([before, "12"]);
  });
});

describe("locked items", () => {
  it("are named and stay as they are; the rest is set up, and they are offered once they are unlocked", async () => {
    await team();
    const [open, locked, inProject] = [await item("Open"), await item("Locked", null, { Nr: "7" }), await item("In a project", web, { Nr: "3" })];
    for (const id of [locked, inProject]) await lock(id);
    const before = app.db.select({ props: pages.props }).from(pages).where(eq(pages.id, locked)).get();
    const { comparison, setup } = await adopt(
      draft({ defaultProject: web, numbers: { on: true, from: idOf(items, "Nr") }, keys: { [web]: "WEB" }, templates: false }),
    );
    const left = { total: 1, rows: [{ id: locked, title: "Locked" }] };
    expect([comparison.items.withoutProject, comparison.items.locked, comparison.blocked]).toEqual([2, left, false]);
    expect([setup.state, setup.left, setup.offers, setup.steps.find(({ name }) => name === "assign")!.state]).toEqual(["finished", left, [], "open"]);
    expect([await projectOf(open), await projectOf(locked)]).toEqual([[web], null]);
    expect(app.db.select({ props: pages.props }).from(pages).where(eq(pages.id, locked)).get()).toEqual(before);
    // Its number waits for it: nobody else gets it.
    expect([keyOf(inProject), keyOf(open), keyOf(locked)]).toEqual(["WEB-3", "WEB-8", undefined]);

    const later = await item("Later");
    expect(await waiting()).toEqual([]);
    await goOn(setup.id);
    expect(await projectOf(locked)).toBeNull();
    await lock(locked, false);
    expect((await waiting()).map((one) => [one.id, one.offers, one.left])).toEqual([[setup.id, ["assign"], left]]);
    const done = await goOn(setup.id);
    expect([done.state, done.left, done.offers]).toEqual(["finished", undefined, []]);
    expect([await projectOf(locked), keyOf(locked)]).toEqual([[web], "WEB-7"]);
    // What came since is nobody's business here.
    expect(await projectOf(later)).toBeNull();
    expect(await waiting()).toEqual([]);
  });

  it("locked after the comparison, it is left as well; with a project given by hand, nothing is left", async () => {
    await team();
    const one = await item("One");
    const comparison = await comparisonOf(draft({ defaultProject: web }));
    expect(comparison.items.locked.total).toBe(0);
    await lock(one);
    const { setup } = ok(await start(comparison));
    expect([setup.state, setup.left.total, await projectOf(one)]).toEqual(["finished", 1, null]);
    await lock(one, false);
    await write(one, { Project: [web] });
    await lock(one);
    expect((await waiting()).map(({ left }) => left)).toEqual([]);
  });

  it("with a project get an ID, also in place of a doubled number, and the other side of a new link; nothing else", async () => {
    projects = await makeDatabase("Projects", []);
    web = await addRow(projects, "Website");
    items = await makeDatabase("Tasks", [
      ["Status", "status"],
      ["Project", "relation", { databaseId: projects.id }, true],
      ["Nr", "unique_id", { prefix: "TASK" }],
      ["Note", "text"],
    ]);
    ok(await anna.post(`/api/databases/${items.id}/properties`, { name: "See also", type: "relation", config: { databaseId: items.id } }));
    items = await read(items.id);
    const [nr, also] = [idOf(items, "Nr"), idOf(items, "See also")];
    const [first, second] = [await item("First", web, { Note: "one" }), await item("Second", web, { Note: "two" })];
    await write(second, { "See also": [first] });
    app.db.$client.prepare("DELETE FROM item_keys WHERE page_id = ?").run(first);
    app.db.$client.prepare(`UPDATE pages SET props = json_set(props, '$."${nr}"', 2) WHERE id = ?`).run(first);
    for (const id of [first, second]) await lock(id);
    const cells = (id: string) => app.db.select({ props: pages.props }).from(pages).where(eq(pages.id, id)).get()!.props!;
    const before = [cells(first), cells(second)] as const;
    const { comparison, setup } = await adopt(draft({ numbers: { on: true, from: null }, keys: { [web]: "WEB" } }));
    expect([setup.state, comparison.numbers.refused.rows.map(({ title }) => title)]).toEqual(["finished", ["Second"]]);
    expect([keyOf(first), keyOf(second)]).toEqual(["WEB-2", "WEB-3"]);
    expect(cells(second)).toEqual({ ...before[1], [nr]: 3 });
    expect(cells(first)).toEqual({ ...before[0], [also]: [second] });
  });

  it("a locked project without a key gets none, and the comparison says so", async () => {
    await team();
    const one = await item("One", web);
    await lock(web);
    const { comparison, setup } = await adopt(draft({ numbers: { on: true, from: null } }));
    expect(comparison.numbers.projects).toEqual([{ id: web, title: "Website", key: null, locked: true }]);
    expect([setup.state, (await read(projects.id)).rows[0]!.values[idOf(projects, "Key")] ?? null, keyOf(one)]).toEqual(["finished", null, undefined]);
  });

  it("nor does one that was locked after the comparison", async () => {
    await team();
    const repair = breakStep("tracker");
    const { setup } = await adopt(draft({ numbers: { on: true, from: null }, keys: { [web]: "WEB" } }));
    repair();
    await lock(web);
    expect((await goOn(setup.id)).state).toBe("finished");
    expect((await read(projects.id)).rows[0]!.values[idOf(projects, "Key")] ?? null).toBeNull();
  });
});

describe("the list of people", () => {
  const listOf = async (more: Partial<AdoptDraftInput> = {}) => (await comparisonOf(draft(more))).sharing.access!.projects;
  const share = async (page: string, who: Client, role: string) => ok(await anna.put(`/api/pages/${page}/shares`, { userId: await who.id(), role }));

  it("counts the items they will get: also those that are about to join the project, without the locked ones", async () => {
    usePartialDatabases();
    await team();
    await share(web, cleo, "commenter");
    const ids = [await item("In it", web), await item("Joins"), await item("Joins too"), await item("Locked")];
    const gone = await item("In the trash", web);
    ok(await anna.delete(`/api/pages/${gone}`));
    await lock(ids[3]!);
    expect((await listOf())[0]).toMatchObject({ items: 1, people: [{ name: "Cleo", role: "commenter" }] });
    const [shown] = await listOf({ defaultProject: web });
    expect(shown!.items).toBe(3);
    const access = (await comparisonOf(draft({ defaultProject: web }))).sharing.access!;
    expect((await adopt(draft({ defaultProject: web, share: access.fingerprint }))).setup.steps.at(-1)).toEqual({ name: "sharing", state: "done" });
    const readable = [];
    for (const id of [...ids, gone]) readable.push((await cleo.get(`/api/pages/${id}`)).statusCode === 200);
    expect(readable).toEqual([true, true, true, false, false]);
    expect(readable.filter(Boolean)).toHaveLength(shown!.items);
  });

  it("has groups and invitations that can still be used, and no project in the trash", async () => {
    usePartialDatabases();
    await team();
    const [shop, old] = [await addRow(projects, "Shop"), await addRow(projects, "Old")];
    await share(old, cleo, "viewer");
    ok(await anna.delete(`/api/pages/${old}`));
    app.db.insert(groups).values({ id: "helpers", name: "Helpers" }).run();
    app.db
      .insert(groupMembers)
      .values({ groupId: "helpers", userId: await cleo.id() })
      .run();
    app.db.insert(pageGroupPermissions).values({ pageId: web, groupId: "helpers", role: "editor" }).run();
    const createdBy = await anna.id();
    const [later, earlier] = [new Date(Date.now() + 1e8), new Date(Date.now() - 1e8)];
    for (const [id, more] of Object.entries({ open: {}, used: { usedAt: new Date() }, expired: { expiresAt: earlier } }))
      app.db
        .insert(invitations)
        .values({ id, tokenHash: id, role: "guest", createdBy, pageId: shop, pageRole: "viewer", expiresAt: later, ...more })
        .run();
    expect((await listOf()).map(({ id: _id, ...shown }) => shown)).toEqual([
      { title: "Website", items: 0, people: [], groups: [{ name: "Helpers", role: "editor" }], invitations: [] },
      { title: "Shop", items: 0, people: [], groups: [], invitations: [{ email: "", role: "viewer" }] },
    ]);
  });

  it("another column that gives access by then stays the one", async () => {
    usePartialDatabases();
    await team();
    const clients = await makeDatabase("Clients", []);
    await share(web, cleo, "viewer");
    const { property } = ok(await anna.post(`/api/databases/${items.id}/properties`, { name: "For", type: "relation", config: { databaseId: clients.id } }));
    ok(await anna.put(`/api/databases/${items.id}/properties/${property.id}/meaning`, { single: true }));
    const { fingerprint } = (await comparisonOf(draft())).sharing.access!;
    const repair = breakStep("sharing");
    const { setup } = await adopt(draft({ share: fingerprint }));
    expect(setup.failed?.step).toBe("sharing");
    repair();
    expect(app.db.select().from(accessColumns).all()).toEqual([]);
    const me = await anna.id();
    app.db.transaction((tx) => setAccessColumn(tx, me, items.id, property.id));
    expect((await goOn(setup.id)).state).toBe("finished");
    expect(app.db.select({ id: accessColumns.propertyId }).from(accessColumns).where(eq(accessColumns.databaseId, items.id)).all()).toEqual([
      { id: property.id },
    ]);
  });
});

describe("what nobody sees", () => {
  it("a sprint in the trash that an item still holds is named, and where the items are", async () => {
    await team();
    const sprints = await makeDatabase("Sprints", []);
    const [one, two] = [await addRow(sprints, "Sprint 1"), await addRow(sprints, "Sprint 2")];
    const { property } = ok(await anna.post(`/api/databases/${items.id}/properties`, { name: "Sprint", type: "relation", config: { databaseId: sprints.id } }));
    items = await read(items.id);
    const [live, gone] = [await item("Live", null, { Sprint: [one, two] }), await item("Gone", null, { Sprint: [one, two] })];
    const { template } = ok(await anna.post(`/api/databases/${items.id}/templates`));
    await write(template.id, { Name: "Usual", Sprint: [one, two] });
    ok(await anna.delete(`/api/pages/${gone}`));
    const databases = { items: items.id, projects: projects.id, sprints: sprints.id };
    const places = async () => {
      const { problem } = columnIn(await comparisonOf({ databases }), "items", "tracker.sprint");
      return { ...problem!, rows: Object.fromEntries(problem!.rows!.map(({ id, where }) => [id, where])) };
    };
    const where = { [live]: undefined, [gone]: "trash", [template.id]: "template" };
    expect(await places()).toMatchObject({ total: 3, rows: where });
    ok(await anna.delete(`/api/pages/${two}`));
    const held = await places();
    expect(held).toMatchObject({ total: 3, rows: where });
    expect(held.message).toContain("in the trash: Sprint 2.");
    ok(await anna.delete(`/api/pages/${two}/permanent`));
    const comparison = await comparisonOf({ databases });
    expect([columnIn(comparison, "items", "tracker.sprint"), comparison.blocked]).toEqual([
      expect.objectContaining({ choice: property.id, limited: true }),
      false,
    ]);
  });

  it("items of a project in the trash are counted", async () => {
    await team();
    const old = await addRow(projects, "Old");
    await item("One", old);
    await item("Two", web);
    const trashed = await item("Three", old);
    ok(await anna.delete(`/api/pages/${trashed}`));
    ok(await anna.delete(`/api/pages/${old}`));
    expect((await comparisonOf(draft())).items).toMatchObject({ inTrash: 1, withoutProject: 0 });
  });

  it("databases in the trash or in a template aren't offered", async () => {
    await team();
    const { template } = ok(await anna.post(`/api/databases/${items.id}/templates`));
    const [old, above] = [await makeDatabase("Old", []), await anna.createPage(space, "Above")];
    const [below, inside] = [await makeDatabase("Below", [], above), await makeDatabase("Inside", [], template.id)];
    const offered = async () => (ok(await anna.get(`${FEATURE}/spaces/${space}/adoptable`)).databases as { id: string }[]).map(({ id }) => id);
    expect(new Set(await offered())).toEqual(new Set([items.id, projects.id, old.id, below.id]));
    expect(await offered()).not.toContain(inside.id);
    for (const id of [old.id, above]) ok(await anna.delete(`/api/pages/${id}`));
    expect(new Set(await offered())).toEqual(new Set([items.id, projects.id]));
  });
});

it("somebody with a part of the space is told nothing of what was left", async () => {
  await team();
  await lock(await item("Locked"));
  const { setup } = await adopt(draft({ defaultProject: web }));
  expect(setup.left?.total).toBe(1);
  for (const client of [ada, cleo, await person("Dora")]) {
    notFound(await client.get(`${FEATURE}/spaces/${space}/setups`));
    notFound(await client.post(`${FEATURE}/setups/${setup.id}/continue`));
  }
});
