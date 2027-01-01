import { t } from "@nibloft/shared";
import { type NewTrackerInput, type TrackerSetupInfo } from "@nibloft/shared/tracker-setup";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listViews } from "../src/databases.js";
import { accessColumns, databaseViews } from "../src/db/schema.js";
import { idIn } from "../src/tracker-setup.js";
import { usePartialDatabases } from "./helpers.js";
import { anna, app, breakStep, database, FEATURE, goOn, named, newSpace, ok, prepare, setUp, space, WEB } from "./tracker-setup-fixture.js";

// What an owner does to the databases while a setup is stopped stays as they did it, and the setup goes on around it.

beforeEach(prepare);
afterEach(() => app.close());
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const ALL: NewTrackerInput = { ...WEB, roadmap: true };
/** A setup that stopped before `step`, which would work now. */
async function stoppedAt(step: Parameters<typeof breakStep>[0], answers = ALL, into = space) {
  const repair = breakStep(step);
  const stopped = await setUp(answers, { into });
  repair();
  const id = (name: string) => idIn(stopped.id, name);
  return { stopped, id };
}
const finished = (setup: TrackerSetupInfo, what: string) => expect([setup.state, setup.failed], what).toEqual(["finished", undefined]);
const DATABASES = ["items", "projects", "sprints", "releases"] as const;

describe("a column that was deleted", () => {
  it.each(DATABASES)(
    "is left out of all that follows: each one of %s",
    async (part) => {
      const { id } = await stoppedAt("tracker");
      const names = (await database(id(part))).properties.filter(({ type }) => type !== "title").map(({ name }) => name);
      for (const name of names) {
        const into = await newSpace();
        const { stopped, id } = await stoppedAt("tracker", ALL, into);
        const column = named(await database(id(part)), name);
        ok(await anna.delete(`/api/databases/${id(part)}/properties/${column.id}`));
        finished(await goOn(stopped.id), name);
        const data = await database(id(part));
        expect(data.properties.map((property) => property.name)).not.toContain(name);
        // Nothing that was made asks for it.
        const arranged = ok(await anna.get(`/api/databases/${id(part)}/presentation`)).document;
        expect(JSON.stringify([data.views, data.rows, arranged, (await database(id("items"))).views]), name).not.toContain(column.id);
        expect(data.views.length, name).toBeGreaterThan(0);
        expect((await database(id("items"))).rows, name).toHaveLength(1);
      }
    },
    120_000,
  );

  it("and so is one of another type, and all of them at once", async () => {
    const { stopped, id } = await stoppedAt("tracker");
    const status = named(await database(id("items")), "Status");
    ok(await anna.patch(`/api/databases/${id("items")}/properties/${status.id}`, { type: "text" }));
    finished(await goOn(stopped.id), "another type");
    expect((await database(stopped.opens)).views.map(({ name }) => name)).toEqual(["Sprint planning", "My items", "By project", "All"]);

    const other = await stoppedAt("tracker", ALL, await newSpace());
    for (const part of DATABASES)
      for (const { id: column, type } of (await database(other.id(part))).properties)
        if (type !== "title") ok(await anna.delete(`/api/databases/${other.id(part)}/properties/${column}`));
    finished(await goOn(other.stopped.id), "all of them");
    expect((await database(other.stopped.opens)).views.map(({ name }) => name)).toEqual(["All"]);
  });
});

it("an option that was taken out isn't put back, and its type has no template", async () => {
  const { stopped, id } = await stoppedAt("templates");
  const without = async (part: string, column: string, ...gone: string[]) => {
    const { id: property, config } = named(await database(id(part)), column);
    const options = config.options!.filter(({ name }) => !gone.includes(name));
    ok(await anna.patch(`/api/databases/${id(part)}/properties/${property}`, { config: { ...config, options } }));
  };
  await without("items", "Status", "To do");
  await without("items", "Type", "Bug", "Epic");
  await without("projects", "Status", "Planned");
  await without("releases", "Status", "Planned");
  finished(await goOn(stopped.id), "options");
  const items = await database(stopped.opens);
  const status = named(items, "Status");
  expect(status.config.options!.map(({ name }) => name)).not.toContain("To do");
  expect(items.templates!.map(({ title }) => title)).toEqual(["Task", "Feature"]);
  expect(items.rows[0]!.values[status.id] ?? null).toBeNull();
  const { layouts } = ok(await anna.get(`/api/databases/${stopped.opens}/presentation`)).document;
  expect(layouts).toHaveLength(1);
});

it("a page layout, a view and a default template that somebody made or changed stay as they are", async () => {
  const { stopped, id } = await stoppedAt("templates");
  const at = `/api/databases/${stopped.opens}`;
  const mine = { format: 1, layouts: [{ id: "mine", name: "", tabs: [{ id: "page", name: "", main: [], side: [] }] }], properties: {} };
  ok(await anna.put(`${at}/presentation`, { baseVersion: 0, document: mine }));
  const { template } = ok(await anna.post(`${at}/templates`, {}), 200);
  ok(await anna.put(`${at}/default-template`, { templateId: template.id }));
  const [plain] = (await database(stopped.opens)).views;
  ok(await anna.patch(`${at}/views/${plain!.id}`, { name: "Everything" }));
  ok(await anna.patch(`/api/databases/${id("projects")}/views/${(await database(id("projects"))).views[0]!.id}`, { config: { cardSize: "large" } }));
  finished(await goOn(stopped.id), "their own");
  const items = await database(stopped.opens);
  expect(ok(await anna.get(`${at}/presentation`))).toMatchObject({ version: 1, document: { layouts: [{ id: "mine" }] } });
  expect(items.defaultTemplateId).toBe(template.id);
  expect(items.views.find(({ id }) => id === plain!.id)).toEqual({ ...plain, name: "Everything" });
  expect((await database(id("projects"))).views[0]!.config).toEqual({ cardSize: "large" });
  // The others are arranged as in any setup.
  expect(ok(await anna.get(`/api/databases/${id("projects")}/presentation`)).document.layouts[0].tabs[0].main[0].kind).toBe("view");
});

it("a meaning and a numbering that somebody chose stay with their column", async () => {
  const { stopped, id } = await stoppedAt("tracker", WEB);
  const at = `/api/databases/${stopped.opens}`;
  const mine = ok(await anna.post(`${at}/properties`, { name: "Mine", type: "status" })).property.id as string;
  const due = named(await database(stopped.opens), "Due date").id;
  ok(await anna.put(`${at}/task-columns`, { status: mine, assignee: null, due }));
  const kind = ok(await anna.post(`${at}/properties`, { name: "Kind", type: "select" })).property.id as string;
  ok(await anna.put(`${at}/properties/${kind}/meaning`, { meaning: ["tracker.type"] }));
  const numberBy = { relationPropertyId: id("items.project"), keyPropertyId: id("projects.key"), prefix: "X" };
  ok(await anna.put(`${at}/properties/${id("items.id")}/meaning`, { numberBy }));
  finished(await goOn(stopped.id), "meanings");
  const items = await database(stopped.opens);
  const holders = (meaning: string) =>
    items.properties.filter(({ config }) => (config.meaning as string[] | undefined)?.includes(meaning)).map(({ name }) => name);
  expect([holders("task.status"), holders("task.assignee"), holders("task.due")]).toEqual([["Mine"], ["Assignee"], ["Due date"]]);
  expect(holders("tracker.type")).toEqual(["Kind"]);
  expect(named(items, "ID").config.numberBy).toEqual(numberBy);
});

it("a roadmap page that was deleted gets no views, and the releases that were taken out of it stay", async () => {
  const { stopped, id } = await stoppedAt("roadmap");
  ok(await anna.post(`/api/pages/${id("releases")}/move`, { parentId: null }));
  ok(await anna.delete(`/api/pages/${id("roadmap")}`));
  finished(await goOn(stopped.id), "roadmap");
  const owners = app.db
    .select({ owner: databaseViews.ownerPageId })
    .from(databaseViews)
    .where(eq(databaseViews.databaseId, id("releases")))
    .all();
  expect(owners.length).toBeGreaterThan(0);
  expect(owners.map(({ owner }) => owner)).not.toContain(id("roadmap"));
});

it("a project that was deleted is in nothing that follows", async () => {
  const { stopped, id } = await stoppedAt("templates");
  ok(await anna.delete(`/api/pages/${id("project")}`));
  finished(await goOn(stopped.id), "project");
  const [item] = (await database(stopped.opens)).rows;
  expect(Object.values(item!.keys ?? {})).toEqual([]);
  const page = JSON.stringify(ok(await anna.get(`/api/pages/${item!.id}`)));
  expect(page).not.toContain("WEB-1");
});

it.each(["projects", "sprints", "releases", "items"] as const)(
  "without the database of %s it says which one is missing, and that what was made stays",
  async (part) => {
    const { stopped, id } = await stoppedAt("layouts");
    const { title } = await database(id(part));
    const missing = t("trackerSetup.missing", { name: title });
    ok(await anna.delete(`/api/pages/${id(part)}`));
    expect((await goOn(stopped.id)).failed).toEqual({ step: "layouts", message: missing });
    ok(await anna.post(`/api/pages/${id(part)}/restore`));
    // In another space it has no name here.
    ok(await anna.patch(`/api/pages/${id(part)}`, { title: "Renamed" }));
    ok(await anna.post(`/api/pages/${id(part)}/move`, { workspaceId: await newSpace(), parentId: null }));
    expect((await goOn(stopped.id)).failed!.message).toBe(missing);
    ok(await anna.delete(`${FEATURE}/setups/${stopped.id}`));
  },
);

it("a setup that is discarded at any point leaves no database without a view", async () => {
  for (const step of ["columns", "tracker", "views"] as const) {
    const { stopped, id } = await stoppedAt(step, ALL, await newSpace());
    ok(await anna.delete(`${FEATURE}/setups/${stopped.id}`));
    for (const part of DATABASES)
      expect(
        listViews(app.db, id(part)).map(({ name, type }) => [name, type]),
        `${step} ${part}`,
      ).toEqual([["All", "table"]]);
  }
});

describe("sharing single projects", () => {
  afterEach(() => usePartialDatabases(false));

  it("isn't offered without the column for it, and nothing fails", async () => {
    const setup = await setUp(WEB);
    usePartialDatabases();
    const project = named(await database(setup.opens), "Project").id;
    ok(await anna.delete(`/api/databases/${setup.opens}/properties/${project}`));
    expect(ok(await anna.get(`${FEATURE}/spaces/${space}/setups`)).setups).toEqual([]);
    const { stopped, id } = await stoppedAt("views", WEB, await newSpace());
    ok(await anna.delete(`/api/databases/${stopped.opens}/properties/${id("items.project")}`));
    const done = await goOn(stopped.id);
    finished(done, "sharing");
    expect(done.steps.at(-1)).toEqual({ name: "sharing", state: "open" });
  });

  it("leaves another column that access follows already", async () => {
    usePartialDatabases();
    const { stopped, id } = await stoppedAt("sharing", WEB);
    app.db
      .insert(accessColumns)
      .values({ databaseId: stopped.opens, propertyId: id("items.release"), scopeDatabaseId: id("releases") })
      .run();
    finished(await goOn(stopped.id), "access");
    expect(app.db.select().from(accessColumns).all()).toMatchObject([{ propertyId: id("items.release") }]);
  });
});
