import { randomUUID } from "node:crypto";
import type { DatabaseProperty } from "@nibloft/shared";
import { isPropertiesSection } from "@nibloft/shared/page-arrangement";
import type { PresentationDocument } from "@nibloft/shared/presentation";
import { taskColumns } from "@nibloft/shared/task-columns";
import { isWorthSaying, type TrackerInfo } from "@nibloft/shared/trackers";
import { keyFromName, SETUP_STEPS, type NewTrackerInput, type TrackerSetupInfo } from "@nibloft/shared/tracker-setup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pages, publicLinks, trackers, trackerSetups } from "../src/db/schema.js";
import { patchPolicy } from "../src/policy.js";
import { isPublicWithSubpages } from "../src/public-views.js";
import { idIn } from "../src/tracker-setup.js";
import { NEW_TRACKER_TEXT } from "../src/new-tracker-text.js";
import { Client } from "./helpers.js";
import {
  anna,
  app,
  begin,
  breakStep,
  cleo,
  database,
  databasesOf,
  FEATURE,
  goOn,
  named,
  newSpace,
  notFound,
  ok,
  optionsOf,
  person,
  prepare,
  progressOf,
  setUp,
  space,
  trackerList,
  waiting,
  WEB,
} from "./tracker-setup-fixture.js";

// Setting up a tracker of the feature "Product management": what it makes, by the answers.

beforeEach(prepare);
afterEach(() => app.close());
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/** What its settings would say is missing. A database that somebody didn't want is nothing that is missing. */
const pausesOf = ({ parts }: TrackerInfo) =>
  parts
    .flatMap(({ pause, columns }) => [pause, ...columns.map((column) => column.pause)])
    .filter((pause) => pause && pause.reason !== "no_database" && isWorthSaying(pause));

describe("a new tracker", () => {
  it("with the default answers: a board with the first item WEB-1, and no pause", async () => {
    const setup = await setUp();
    expect([setup.state, setup.failed, setup.name]).toEqual(["finished", undefined, "Web"]);
    expect(setup.steps.map(({ name }) => name)).toEqual(SETUP_STEPS.filter((name) => name !== "roadmap" && name !== "assign"));

    const [tracker] = await trackerList();
    expect(tracker).toMatchObject({ id: setup.trackerId, title: "Web", taskList: true });
    expect(pausesOf(tracker!)).toEqual([]);
    expect(tracker!.parts.flatMap(({ columns }) => columns.flatMap(({ meaning, column }) => (column ? [meaning] : []))).sort()).toEqual(
      [
        "estimate",
        "labels",
        "lead",
        "priority",
        "project",
        "project_status",
        "release",
        "reporter",
        "reviewer",
        "sprint",
        "sprint_dates",
        "target_date",
        "type",
      ].map((name) => `tracker.${name}`),
    );

    const items = await database(setup.opens);
    expect([items.views[0]!.name, items.views[0]!.type]).toEqual(["Board", "board"]);
    expect(items.views.map(({ name }) => name)).toEqual(["Board", "Backlog", "Sprint planning", "My items", "By project", "All"]);
    expect(optionsOf(items, "Status")).toEqual(["Backlog", "To do", "In progress", "In review", "Done", "Cancelled"]);
    expect(optionsOf(items, "Type")).toEqual(["Task", "Feature", "Bug", "Epic"]);
    for (const name of ["Assignee", "Project", "Sprint", "Release", "Reviewer"]) expect(named(items, name).config.single, name).toBe(true);
    // All four kinds of links.
    expect(items.properties.flatMap(({ config }) => config.role ?? []).sort()).toEqual([
      "blockedBy",
      "blocks",
      "children",
      "duplicatedBy",
      "duplicates",
      "parent",
      "related",
    ]);

    const [item] = items.rows;
    expect(items.rows).toHaveLength(1);
    const id = named(items, "ID").id;
    expect(item!.keys?.[id]).toBe("WEB-1");
    // Their own task, as everything that shows the tasks of a person finds it: by what the columns mean.
    const task = taskColumns(items)!;
    expect(item!.values[task.assignee!.id]).toEqual([await anna.id()]);
    expect([task.status.name, task.due!.name]).toEqual(["Status", "Due date"]);
    const { projects, sprints, releases } = await databasesOf(setup);
    for (const part of [projects, sprints, releases]) expect((await database(part!)).rows).toHaveLength(1);
  });

  it("what “New” makes is a task of the first project with the next key, called like its template", async () => {
    const setup = await setUp();
    const { row } = ok(await anna.post(`/api/databases/${setup.opens}/rows`, {}));
    const items = await database(setup.opens);
    const option = (name: string) => named(items, name).config.options!.find(({ id }) => id === row.values[named(items, name).id])?.name;
    expect([row.title, row.keys[named(items, "ID").id], option("Type"), option("Status")]).toEqual(["Task", "WEB-2", "Task", "To do"]);
    expect(items.templates!.map(({ title }) => title)).toEqual(["Task", "Feature", "Bug", "Epic"]);
  });

  it.each([
    { way: "product", estimate: "hours", sprints: true, releases: true, roadmap: true },
    { way: "product" },
    { way: "general" },
    { way: "general", estimate: "points", sprints: true, releases: true, roadmap: true },
    { way: "software", estimate: "sizes", sprints: false, releases: false, roadmap: true },
    { way: "software", estimate: "none", sprints: true, releases: false },
  ] satisfies Partial<NewTrackerInput>[])("with other answers: $way, $estimate, $sprints, $releases, $roadmap", async (answers) => {
    const setup = await setUp({ ...WEB, ...answers });
    expect([setup.state, setup.failed]).toEqual(["finished", undefined]);
    const [tracker] = await trackerList();
    expect(pausesOf(tracker!)).toEqual([]);
    const shown = {
      parts: tracker!.parts.flatMap(({ part, database }) => (database ? [part] : [])),
      views: (await database(setup.opens)).views.map(({ name }) => name),
      estimate: (await database(setup.opens)).properties.find(({ name }) => ["Points", "Size", "Hours"].includes(name))?.name,
      roadmap: app.db
        .select({ title: pages.title })
        .from(pages)
        .all()
        .some(({ title }) => title === "Roadmap"),
    };
    expect(shown).toMatchSnapshot();
  });

  it("has a page of its own for a bug and for an epic, and shows the items of a project, a sprint and a release on theirs", async () => {
    const setup = await setUp();
    const layouts = async (id: string) => (ok(await anna.get(`/api/databases/${id}/presentation`)).document as PresentationDocument).layouts;
    const items = await database(setup.opens);
    const type = named(items, "Type");
    const found = await layouts(setup.opens);
    const typeOf = (name: string) => type.config.options!.find((option) => option.name === name)!.id;
    expect(found.map(({ name, when }) => [name, when?.isAnyOf])).toEqual([
      ["Bug", [typeOf("Bug")]],
      ["Epic", [typeOf("Epic")]],
      ["", undefined],
    ]);
    expect(found.map(({ tabs: [tab] }) => tab!.main.map(({ kind }) => kind))).toEqual([
      ["properties", "text", "files", "links", "activity"],
      ["links", "text", "files", "activity"],
      ["text", "links", "files", "activity"],
    ]);
    // Details don't repeat what stands under the title.
    for (const { header, tabs } of found) {
      const listed = tabs[0]!.side.flatMap((section) => (isPropertiesSection(section) ? section.items.map(({ propertyId }) => propertyId) : []));
      expect(header!.pinned).toEqual(["Status", "Assignee", "Priority", "Sprint"].map((name) => named(items, name).id));
      expect(listed.filter((id) => header!.pinned.includes(id))).toEqual([]);
      expect(listed).toContain(type.id);
    }
    const parts = await databasesOf(setup);
    for (const [part, column] of [
      ["projects", "Project"],
      ["sprints", "Sprint"],
      ["releases", "Release"],
    ] as const) {
      const [layout] = await layouts(parts[part]!);
      // What is to be done first, what is written below.
      expect(layout!.tabs[0]!.main.map(({ kind }) => kind)).toEqual(["view", "text", "activity"]);
      expect(layout!.tabs[0]!.main[0]).toMatchObject({ databaseId: setup.opens, within: named(items, column).id });
      expect(layout!.tabs[0]!.side[0]).toMatchObject({ kind: "plugin", name: "progress" });
      // The section can show its view: on the page of the first row.
      const [row] = (await database(parts[part]!)).rows;
      const section = layout!.tabs[0]!.main.find(({ kind }) => kind === "view")!;
      const shown = ok(await anna.get(`/api/databases/${setup.opens}?page=${row!.id}&section=${section.id}`)).database;
      expect(shown.rows.length, part).toBe(1);
    }
  });

  it("is named in the language of who starts it, also when somebody else finishes it", async () => {
    const dora = await person("Dora", "de");
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await dora.id(), role: "owner" }));
    const repair = breakStep("views");
    const stopped = await setUp(WEB, { client: dora });
    expect([stopped.state, stopped.failed?.step]).toEqual(["stopped", "views"]);
    repair();
    const setup = await goOn(stopped.id, anna);
    const items = await database(setup.opens);
    expect(items.title).toBe("Aufgaben");
    expect(items.views.map(({ name }) => name)).toEqual(["Board", "Backlog", "Sprintplanung", "Meine Aufgaben", "Nach Projekt", "Alle"]);
    expect(
      items.properties
        .map(({ name }) => name)
        .filter((name) => ["Status", "Typ", "Priorität", "Zuständig", "Fällig am", "Übergeordnetes Element"].includes(name)).length,
    ).toBeGreaterThan(4);
    // The first item is that of who finished it, whose rights it was made with.
    expect(items.rows[0]!.values[taskColumns(items)!.assignee!.id]).toEqual([await anna.id()]);
  });

  it.each(Object.keys(NEW_TRACKER_TEXT))("makes no name twice in one list, in %s", async (locale) => {
    ok(await anna.patch("/api/auth/me", { locale }));
    for (const way of ["software", "product", "general"] as const) {
      const into = await newSpace();
      const setup = await setUp({ ...WEB, way, estimate: "points", sprints: true, releases: true, roadmap: true }, { into });
      expect([setup.state, setup.failed]).toEqual(["finished", undefined]);
      for (const id of Object.values(await databasesOf(setup, into))) {
        const { properties, views } = await database(id);
        for (const names of [
          properties.map(({ name }) => name),
          views.map(({ name }) => name),
          ...properties.map(({ config }) => (config.options ?? []).map(({ name }) => name)),
        ])
          expect(new Set(names.map((name) => name.toLowerCase())).size, names.join()).toBe(names.length);
      }
    }
  });

  it("two of them lie side by side in one space", async () => {
    const web = await setUp();
    const ops = await setUp({ name: "Ops", project: { name: "Servers", key: "OPS" }, way: "general" });
    expect((await trackerList()).map(({ id, title }) => [id, title])).toEqual([
      [web.trackerId, "Web"],
      [ops.trackerId, "Ops"],
    ]);
    const [a, b] = [await databasesOf(web), await databasesOf(ops)];
    expect(Object.values(a).filter((id) => Object.values(b).includes(id))).toEqual([]);
    const key = async (setup: TrackerSetupInfo) => Object.values((await database(setup.opens)).rows[0]!.keys!);
    expect([await key(web), await key(ops)]).toEqual([["WEB-1"], ["OPS-1"]]);
  });

  it("is called like its page for who can read that, and like its work items for everybody else", async () => {
    const setup = await setUp({ ...WEB, name: "Plans" });
    ok(await anna.put(`/api/pages/${setup.opens}/shares`, { userId: await cleo.id(), role: "editor" }));
    const titleFor = async (client: Client) => ok(await client.get(`${FEATURE}/databases/${setup.opens}`)).tracker.title;
    expect([await titleFor(anna), await titleFor(cleo)]).toEqual(["Plans", "Work items"]);
    // Without a page above them, they say it themselves.
    ok(await anna.post(`/api/pages/${setup.opens}/move`, { parentId: null }));
    expect([await titleFor(anna), (await trackerList())[0]!.title]).toEqual(["Work items", "Work items"]);
  });

  it("under a page it is shared like that page, and linked there", async () => {
    const { page } = ok(await anna.post("/api/pages", { workspaceId: space, title: "Team" }));
    ok(await anna.put(`/api/pages/${page.id}/shares`, { userId: await cleo.id(), role: "viewer" }));
    const setup = await setUp({ ...WEB, parentId: page.id });
    expect((await database(setup.opens, cleo)).rows).toHaveLength(1);
    const text = JSON.stringify(
      app.db
        .select({ id: pages.id, json: pages.contentJson })
        .from(pages)
        .all()
        .find(({ id }) => id === page.id)!.json,
    );
    expect(text.match(/"pageLink"/g)).toHaveLength(1);
    // A page of another space, and none at all, are refused before anything is stored.
    const elsewhere = ok(await anna.post("/api/pages", { workspaceId: await newSpace(), title: "Other" })).page.id;
    for (const parentId of [elsewhere, randomUUID(), setup.opens]) expect((await begin({ ...WEB, parentId })).statusCode).toBeGreaterThanOrEqual(400);
    expect(app.db.select().from(trackerSetups).all()).toHaveLength(1);
  });

  it("publishes nothing, and its roadmap page shows visitors releases only", async () => {
    const setup = await setUp({ ...WEB, roadmap: true });
    expect(setup.failed).toBeUndefined();
    expect(app.db.select().from(publicLinks).all()).toEqual([]);
    const roadmap = app.db
      .select({ id: pages.id, title: pages.title })
      .from(pages)
      .all()
      .find(({ title }) => title === "Roadmap")!.id;
    const { releases } = await databasesOf(setup);
    const data = await database(releases!);
    const status = named(data, "Status");
    const add = async (title: string, state: string, notes: string) =>
      ok(
        await anna.post(`/api/databases/${releases}/rows`, {
          title,
          values: { [status.id]: status.config.options!.find(({ name }) => name === state)!.id, [named(data, "Notes").id]: notes },
        }),
      );
    await add("Version 0.9", "Released", "Faster search");
    await add("Version 0.8", "Cancelled", "Never mind");
    const { token } = ok(await anna.put(`/api/pages/${roadmap}/public-link`, {})).link;
    const visitor = new Client(app);
    const page = await visitor.get(`/api/public/${token}/pages/${roadmap}`);
    const blocks = [...page.body.matchAll(/"linkId":"([^"]+)"/g)].map(([, id]) => id);
    expect(blocks).toHaveLength(2);
    const shown = await Promise.all(blocks.map((id) => visitor.get(`/api/public/${token}/databases/${releases}?page=${roadmap}&block=${id}`)));
    expect([page, ...shown].map(({ statusCode }) => statusCode)).toEqual([200, 200, 200]);
    const [planned, released] = shown.map(({ body }) => body);
    expect([planned!.includes("Version 1.0"), planned!.includes("Version 0.9"), released!.includes("Version 1.0"), released!.includes("Version 0.9")]).toEqual([
      true,
      false,
      false,
      true,
    ]);
    const seen = [page.body, planned, released].join();
    for (const text of ["Faster search", "Once it is published"]) expect(seen).toContain(text);
    // Neither the work, nor what was given up.
    for (const text of ["Try it out", "WEB-1", "Website", "Sprint 1", "Version 0.8", "Never mind", await anna.id()]) expect(seen, text).not.toContain(text);
    // Inside, one view has all of them.
    expect(data.views.map(({ name, type, config }) => [name, type, config.filters?.length ?? 0])).toEqual([
      ["Planned", "table", 1],
      ["Released", "table", 1],
      ["All", "table", 0],
    ]);
    for (const { body } of shown) expect(JSON.parse(body).database.views.map(({ type }: { type: string }) => type)).toEqual(["list"]);
    const release = data.rows[0]!.id;
    const open = await visitor.get(`/api/public/${token}/pages/${release}`);
    expect(open.statusCode).toBe(200);
    for (const text of ["Try it out", "WEB-1", setup.opens]) expect(open.body, text).not.toContain(text);
  });
});

describe("below a page with a public link", () => {
  const roadmapText = (setup: TrackerSetupInfo) =>
    JSON.stringify(
      app.db
        .select({ id: pages.id, json: pages.contentJson })
        .from(pages)
        .all()
        .find(({ id }) => id === idIn(setup.id, "roadmap"))!.json,
    );
  const PRIVATE = ["until you publish it", "stay private"];
  const PUBLIC = ["public already", "sees the whole tracker"];

  it("that includes its subpages, the box on the roadmap says that all of it is public, and it is", async () => {
    const top = await anna.createPage(space, "Top");
    const below = ok(await anna.post("/api/pages", { workspaceId: space, title: "Below", parentId: top })).page.id as string;
    const { token } = ok(await anna.put(`/api/pages/${top}/public-link`, {})).link;
    const setup = await setUp({ ...WEB, roadmap: true, parentId: below });
    for (const text of PUBLIC) expect(roadmapText(setup)).toContain(text);
    for (const text of PRIVATE) expect(roadmapText(setup)).not.toContain(text);
    expect((await new Client(app).get(`/api/public/${token}/databases/${setup.opens}`)).body).toContain("Try it out");
  });

  it.each([
    ["without its subpages", { includeSubpages: false }],
    ["that has ended", { expiresAt: new Date(Date.now() + 1000).toISOString() }],
  ])("%s, it is as private as ever", async (_, link) => {
    const parentId = await anna.createPage(space, "Team");
    ok(await anna.put(`/api/pages/${parentId}/public-link`, link));
    if ("expiresAt" in link)
      app.db
        .update(publicLinks)
        .set({ expiresAt: new Date(0) })
        .run();
    const setup = await setUp({ ...WEB, roadmap: true, parentId });
    for (const text of PRIVATE) expect(roadmapText(setup)).toContain(text);
    for (const text of PUBLIC) expect(roadmapText(setup)).not.toContain(text);
  });

  it("where the space allows no public links, it is private too", async () => {
    const parentId = await anna.createPage(space, "Team");
    ok(await anna.put(`/api/pages/${parentId}/public-link`, {}));
    expect(isPublicWithSubpages(app.db, parentId)).toBe(true);
    patchPolicy(app.db, { kind: "instance" }, 0, { features: { publicLinks: false } });
    expect(isPublicWithSubpages(app.db, parentId)).toBe(false);
  });
});

it("a project made later is planned, and its page says what the key is for", async () => {
  const setup = await setUp();
  const { projects } = await databasesOf(setup);
  const { row } = ok(await anna.post(`/api/databases/${projects}/rows`, {}));
  const data = await database(projects!);
  const status = named(data, "Status");
  expect(status.config.options!.find(({ id }) => id === row.values[status.id])?.name).toBe("Planned");
  expect(row.values[named(data, "Key").id] ?? null).toBeNull();
  const text = app.db
    .select({ id: pages.id, json: pages.contentJson })
    .from(pages)
    .all()
    .find(({ id }) => id === row.id)!.json;
  expect(JSON.stringify(text)).toContain("Without a key they have no ID");
  // The key is the first thing under the title and in the list.
  const { layouts } = ok(await anna.get(`/api/databases/${projects}/presentation`)).document as PresentationDocument;
  expect(layouts[0]!.header!.pinned[0]).toBe(named(data, "Key").id);
  expect(data.views[0]!.config.columns![0]).toEqual({ propertyId: named(data, "Key").id });
  // Once it has one, its items are numbered with it.
  ok(await anna.patch(`/api/databases/${projects}/rows/${row.id}`, { values: { [named(data, "Key").id]: "APP" } }));
  const items = await database(setup.opens);
  const made = ok(await anna.post(`/api/databases/${setup.opens}/rows`, { values: { [named(items, "Project").id]: [row.id] } })).row;
  expect(made.keys[named(items, "ID").id]).toBe("APP-1");
});

describe("how much is done", () => {
  it("counts by the categories of the status, without what is cancelled, in the trash or a template", async () => {
    const setup = await setUp();
    const { releases, sprints, projects } = await databasesOf(setup);
    const items = await database(setup.opens);
    const [release] = (await database(releases!)).rows;
    const status = named(items, "Status") as DatabaseProperty;
    const add = async (name: string) =>
      ok(
        await anna.post(`/api/databases/${setup.opens}/rows`, {
          title: name,
          values: { [status.id]: status.config.options!.find((option) => option.name === name)!.id, [named(items, "Release").id]: [release!.id] },
        }),
      ).row.id as string;
    for (const name of ["Done", "Done", "In review", "Cancelled"]) await add(name);
    ok(await anna.delete(`/api/pages/${await add("Done")}`));
    expect(await progressOf(release!.id)).toEqual({ databaseId: setup.opens, done: 2, started: 1, total: 4, cancelled: 1 });
    expect(await progressOf((await database(sprints!)).rows[0]!.id)).toMatchObject({ total: 1 });
    expect(await progressOf((await database(projects!)).rows[0]!.id)).toMatchObject({ done: 2, total: 4 });
    // Nothing for the item itself, the database, or whoever can read the release but no item.
    for (const id of [items.rows[0]!.id, releases!, setup.opens]) expect(await progressOf(id)).toBeNull();
    ok(await anna.put(`/api/pages/${release!.id}/shares`, { userId: await cleo.id(), role: "viewer" }));
    expect(await progressOf(release!.id, cleo)).toBeNull();
    notFound(await cleo.get(`${FEATURE}/progress/${items.rows[0]!.id}`));
  });
});

it("a key comes from the name of the project", () => {
  expect(["Website", "Mobile App", "Élan vital", "3D Druck", "学", "a b c d e f g h i j k l", "42"].map(keyFromName)).toEqual([
    "WEB",
    "MA",
    "EV",
    "D",
    "",
    "ABCDEFGHIJ",
    "",
  ]);
});

it("keeps trackers made by hand apart from setups", async () => {
  await setUp();
  app.db.delete(trackers).run();
  expect(await waiting()).toEqual([]);
});
