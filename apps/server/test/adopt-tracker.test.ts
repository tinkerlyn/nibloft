import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { pages } from "../src/db/schema.js";
import type { AdoptDraftInput } from "@nibloft/shared/tracker-adopt";
import { addRow, adopt, columnIn, comparisonOf, draftOf, idOf, makeDatabase, makeHub, meaningsIn, read, start, valuesOf, type Hub } from "./adopt-hub.js";
import {
  ada,
  anna,
  app,
  breakStep,
  contentsOf,
  goOn,
  named,
  newSpace,
  notFound,
  ok,
  person,
  prepare,
  setUp,
  space,
  trackerList,
  waiting,
} from "./tracker-setup-fixture.js";

// A tracker made of databases that are there: nothing in them is renamed, deleted or given another value.

beforeEach(prepare);
afterEach(() => app.close());
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const idsOf = ({ packages, projects, milestones, meetings }: Hub) => [packages.id, projects.id, milestones.id, meetings.id];
/** What is another thing than before, or gone. */
const changed = (before: Map<string, unknown>, after: Map<string, unknown>) =>
  [...before].flatMap(([what, value]) => (JSON.stringify(after.get(what)) === JSON.stringify(value) ? [] : [[what, value, after.get(what)]]));
/** With all that can be added: keys with the numbers that are there, a project for everything, and a layout for each that has none. */
const everything = (hub: Hub): AdoptDraftInput =>
  draftOf(hub, {
    numbers: { on: true, from: idOf(hub.packages, "Nr") },
    defaultProject: hub.garden,
    columns: { items: { "tracker.reporter": "new", "tracker.agent": "new" } },
  });

describe("a hub that people have worked in", () => {
  it("is adopted without another value anywhere", async () => {
    const hub = await makeHub();
    const before = await valuesOf(idsOf(hub));
    expect(before.size).toBeGreaterThan(700);
    const { comparison, setup } = await adopt(everything(hub));
    expect([setup.state, setup.failed, setup.opens]).toEqual(["finished", undefined, hub.packages.id]);
    const after = await valuesOf(idsOf(hub));
    const status = idOf(hub.packages, "Status");
    // What was agreed to: two options are now what they say. The cells that got something had nothing.
    const project = idOf(hub.packages, "Project");
    const back = named(hub.projects, "Packages").id;
    const added = changed(before, after).filter(([what]) => !/^shown/.test(what as string));
    const inGarden = [hub.rows.Signs, hub.rows["Roof plan"]];
    expect(added).toEqual([
      [`category ${status} idea`, "todo", "backlog"],
      [`category ${status} dropped`, "done", "cancelled"],
      [`stored ${hub.garden} ${back}`, inGarden, [...inGarden, hub.rows["Music box"], hub.rows["Nothing set"]]],
    ]);
    // Shown otherwise is only what follows from the project that two items have now.
    const shown = changed(before, after).filter(([what]) => /^shown/.test(what as string));
    const follows = new Set([project, idOf(hub.packages, "State of the project"), back, idOf(hub.projects, "Total effort")]);
    for (const [what] of shown) {
      const [, row, column] = (what as string).split(" ") as [string, string, string];
      expect([hub.rows["Music box"], hub.rows["Nothing set"], hub.garden], what as string).toContain(row);
      expect([...follows], what as string).toContain(column);
    }
    // All of what was announced is there, and nothing else.
    for (const { id, title, added: names } of comparison.databases) {
      const old = Object.values(hub).find((one) => (one as { id?: string }).id === id) as Hub["packages"];
      const now = await read(id!);
      expect(
        now.properties.slice(old.properties.length).map(({ name }) => name),
        title,
      ).toEqual(names);
    }
    const items = await read(hub.packages.id);
    expect(meaningsIn(items)).toEqual({
      "task.status": "Status",
      "task.assignee": "Responsible",
      "task.due": "Deadline",
      "tracker.type": "Kind",
      "tracker.priority": "Priority",
      "tracker.project": "Project",
      "tracker.release": "Milestone",
      "tracker.estimate": "Effort",
      "tracker.reporter": "Created by",
      "tracker.agent": "AI agent",
      "tracker.labels": "Tags",
    });
    expect(meaningsIn(await read(hub.projects.id))).toEqual({ "number.key": "Key", "tracker.project_status": "State", "tracker.lead": "Lead" });
    expect(items.views.map(({ name }) => name)).toEqual([
      ...hub.packages.views.map(({ name }) => name),
      "Open by phase",
      "By date",
      "Sizes",
      "Board",
      "Backlog",
      "My items",
      "By project",
    ]);
    const [tracker] = await trackerList();
    expect([tracker!.title, tracker!.parts.filter(({ database }) => database).map(({ part }) => part)]).toEqual([
      "Workshop",
      expect.arrayContaining(["items", "projects", "releases"]),
    ]);
  });

  it("gets everything once, whichever step it stopped at, and keeps what an owner changed in between", async () => {
    const hub = await makeHub();
    // The whole run on a copy of everything there is, as often as there are steps.
    const whole = await adopt(everything(hub));
    const steps = whole.setup.steps.map(({ name }) => name);
    expect(steps).toEqual(["columns", "tracker", "links", "assign", "numbers", "templates", "views", "layouts", "sharing"]);
    expect(whole.setup.steps.at(-1)).toEqual({ name: "sharing", state: "open" });
    const finished = contentsOf(space);
    for (const step of steps.slice(0, -1)) {
      await app.close();
      await prepare();
      const again = await makeHub();
      const repair = breakStep(step);
      const { setup } = await adopt(everything(again));
      expect([setup.state, setup.failed?.step], step).toEqual(["stopped", step]);
      expect(setup.steps.filter(({ state }) => state === "done")).toHaveLength(steps.indexOf(step));
      expect((await waiting()).map(({ id }) => id)).toEqual([setup.id]);
      repair();
      expect((await goOn(setup.id)).state, step).toBe("finished");
      expect(contentsOf(space), step).toBe(finished);
      await goOn(setup.id);
      expect(contentsOf(space), step).toBe(finished);
    }
  }, 120_000);

  it("leaves what an owner changed while it was stopped", async () => {
    const hub = await makeHub();
    const repair = breakStep("columns");
    const { setup } = await adopt(draftOf(hub));
    repair();
    const url = `/api/databases/${hub.packages.id}/properties`;
    const status = named(hub.packages, "Status");
    // "Idea" is in progress by now, "Kind" is a text, and "Effort" is gone.
    ok(
      await anna.patch(`${url}/${status.id}`, {
        config: { options: status.config.options!.map((option) => (option.id === "idea" ? { ...option, group: "in_progress" } : option)) },
      }),
    );
    ok(await anna.patch(`${url}/${idOf(hub.packages, "Kind")}`, { type: "text" }));
    ok(await anna.delete(`${url}/${idOf(hub.packages, "Effort")}`));
    expect((await goOn(setup.id)).state).toBe("finished");
    const now = await read(hub.packages.id);
    expect(named(now, "Status").config.options!.map(({ id, group }) => [id, group])).toEqual([
      ["ready", "todo"],
      ["idea", "in_progress"],
      ["in-progress", "in_progress"],
      ["in-review", "in_progress"],
      ["done", "done"],
      ["dropped", "cancelled"],
    ]);
    expect(Object.keys(meaningsIn(now))).not.toContain("tracker.type");
    expect(Object.keys(meaningsIn(now))).not.toContain("tracker.estimate");
  });

  it("leaves a meaning that an owner gave to another column meanwhile", async () => {
    const hub = await makeHub();
    const repair = breakStep("tracker");
    const { comparison, setup } = await adopt(draftOf(hub));
    repair();
    const { property } = ok(await anna.post(`/api/databases/${hub.packages.id}/properties`, { name: "Wanted by", type: "date" }));
    const chosen = comparison.answers.columns!.items!;
    expect(chosen["task.due"]).not.toBe("none");
    ok(await anna.put(`/api/databases/${hub.packages.id}/task-columns`, { status: chosen["task.status"], assignee: null, due: property.id }));
    expect((await goOn(setup.id)).state).toBe("finished");
    const now = meaningsIn(await read(hub.packages.id));
    expect([now["task.status"], now["task.due"]]).toEqual(["Status", "Wanted by"]);
  });
});

describe("items without a project", () => {
  /** 120 of them, and a project whose page lists its items. */
  const many = async () => {
    const projects = await makeDatabase("Projects", []);
    const project = await addRow(projects, "Website");
    const data = await makeDatabase("Tasks", [
      ["Status", "status"],
      ["Project", "relation", { databaseId: projects.id }, true],
    ]);
    const csv = ["Name", ...Array.from({ length: 120 }, (_, i) => `Item ${i}`)].join("\n");
    ok(await anna.post(`/api/databases/${data.id}/import`, { csv, createColumns: false }));
    const column = idOf(data, "Project");
    const back = (await read(projects.id)).properties.find(({ config }) => config.twinPropertyId === column)!;
    const draft: AdoptDraftInput = { databases: { items: data.id, projects: projects.id }, defaultProject: project };
    const inside = async () => (await read(data.id)).rows.filter((row) => JSON.stringify(row.values[column]) === JSON.stringify([project])).length;
    const listed = async () => ((await read(projects.id)).rows[0]!.values[back.id] as string[] | null)?.length ?? 0;
    return { projects, project, back, draft, inside, listed };
  };

  it("go into the chosen one, in portions, and the project lists each of them once", async () => {
    const { draft, inside, listed } = await many();
    const { comparison, setup } = await adopt(draft);
    expect([comparison.items.withoutProject, setup.state, setup.failed]).toEqual([120, "finished", undefined]);
    expect([await inside(), await listed()]).toEqual([120, 120]);
  });

  it("each portion asks again: who stops being an owner in the middle writes no more", async () => {
    const { draft, project, inside, listed } = await many();
    const dora = await person("Dora");
    const doraId = await dora.id();
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: doraId, role: "owner" }));
    app.db.run(
      sql.raw(`CREATE TEMP TRIGGER demoted AFTER UPDATE OF props ON pages WHEN NEW.id = '${project}'
        BEGIN UPDATE workspace_members SET role = 'editor' WHERE user_id = '${doraId}'; END`),
    );
    notFound(await start(await comparisonOf(draft, { client: dora }), { client: dora }));
    app.db.run(sql.raw("DROP TRIGGER demoted"));
    expect([await inside(), await listed()]).toEqual([50, 50]);
    const [left] = await waiting();
    expect((await goOn(left!.id)).state).toBe("finished");
    expect([await inside(), await listed()]).toEqual([120, 120]);
  });

  it("stay as they are where a project can hold only one", async () => {
    const { draft, projects, back, inside } = await many();
    ok(await anna.put(`/api/databases/${projects.id}/properties/${back.id}/meaning`, { single: true }));
    expect((await adopt(draft)).setup.state).toBe("finished");
    expect(await inside()).toBe(0);
  });

  it("two projects in one item have to be sorted out first, and the item is named", async () => {
    const hub = await makeHub();
    const both = await addRow(hub.packages, "For both", { Project: [hub.kiosk, hub.garden] });
    const comparison = await comparisonOf(draftOf(hub));
    expect(columnIn(comparison, "items", "tracker.project").problem).toMatchObject({ total: 1, rows: [{ id: both, title: "For both" }] });
    expect(comparison.blocked).toBe(true);
    expect((await start(comparison)).json().error).toBe("adopt_blocked");
    expect((await read(hub.packages.id)).rows.find(({ id }) => id === both)!.values[idOf(hub.packages, "Project")]).toEqual([hub.kiosk, hub.garden]);
  });
});

describe("a project in the trash", () => {
  it("that an item still holds is named, and deleting it for good is the way on", async () => {
    const projects = await makeDatabase("Projects", []);
    const [old, now] = [await addRow(projects, "Old project"), await addRow(projects, "New project")];
    const items = await makeDatabase("Tasks", [
      ["Status", "status"],
      ["Project", "relation", { databaseId: projects.id }, true],
    ]);
    const item = await addRow(items, "Moved on", { Project: [old] });
    ok(await anna.delete(`/api/pages/${old}`));
    ok(await anna.patch(`/api/databases/${items.id}/rows/${item}`, { values: { [idOf(items, "Project")]: [now] } }));
    const draft = { databases: { items: items.id, projects: projects.id } };
    const { problem } = columnIn(await comparisonOf(draft), "items", "tracker.project");
    expect(problem).toMatchObject({ total: 1, rows: [{ id: item, title: "Moved on" }] });
    expect(problem!.message).toContain("in the trash: Old project.");
    ok(await anna.delete(`/api/pages/${old}/permanent`));
    const { setup } = await adopt(draft);
    expect(setup.state).toBe("finished");
    expect((await read(items.id)).rows.map(({ values }) => (values as any)[idOf(items, "Project")])).toEqual([[now]]);
  });
});

describe("before anything is written", () => {
  it("what changed since the comparison is refused, and the new one shown", async () => {
    const hub = await makeHub();
    const url = `/api/databases/${hub.packages.id}`;
    const changes: [string, () => Promise<unknown>][] = [
      ["a column", async () => ok(await anna.post(`${url}/properties`, { name: "Priority", type: "select" }))],
      [
        "an option",
        async () => ok(await anna.patch(`${url}/properties/${idOf(hub.packages, "Kind")}`, { config: { options: [{ id: "x", name: "X", color: "gray" }] } })),
      ],
      ["a view", async () => ok(await anna.post(`${url}/views`, { name: "Board", type: "board" }))],
      ["a project", async () => addRow(hub.projects, "Bench")],
    ];
    for (const [what, change] of changes) {
      const comparison = await comparisonOf(draftOf(hub));
      await change();
      const before = contentsOf(space);
      const refused = await start(comparison);
      expect([refused.statusCode, refused.json().error], what).toEqual([409, "tracker_comparison_changed"]);
      expect(contentsOf(space), what).toBe(before);
    }
    expect(await waiting()).toEqual([]);
    expect(await trackerList()).toEqual([]);
    // Somebody who adds an item or writes in one changes nothing of what was agreed to.
    const comparison = await comparisonOf(draftOf(hub));
    await addRow(hub.packages, "One more", { Project: [hub.kiosk] });
    expect(ok(await start(comparison)).setup.state).toBe("finished");
  });

  it("the comparison itself writes nothing, and its answers give the same comparison again", async () => {
    const hub = await makeHub();
    const before = contentsOf(space);
    const first = await comparisonOf(everything(hub));
    expect(await comparisonOf(first.answers)).toEqual(first);
    expect(contentsOf(space)).toBe(before);
  });
});

describe("whose databases", () => {
  it("only those of this space that the person may change, unlocked, and in no other tracker", async () => {
    const hub = await makeHub();
    const url = (into: string) => `/api/features/product_management/spaces/${into}/adoptable`;
    const other = await newSpace();
    const elsewhere = await makeDatabase("Packages", [["Status", "status"]], null, other);
    const taken = await setUp();
    const list = ok(await anna.get(url(space)));
    expect(list.suggested).toEqual({ projects: hub.projects.id, items: hub.packages.id, releases: hub.milestones.id });
    expect(Object.fromEntries(list.databases.map(({ id, refusal }: any) => [id, refusal]))).toMatchObject({
      [hub.packages.id]: undefined,
      [taken.opens]: "in_tracker",
    });
    expect(list.databases.some(({ id }: any) => id === elsewhere.id)).toBe(false);

    const blocked = async (databases: AdoptDraftInput["databases"], client = anna) =>
      client.post(`/api/features/product_management/spaces/${space}/comparison`, { databases });
    notFound(await blocked({ items: elsewhere.id, projects: null }));
    notFound(await blocked({ items: hub.hub, projects: null }));
    expect((await blocked({ items: taken.opens, projects: null })).json()).toMatchObject({
      error: "database_in_tracker",
      message: expect.stringContaining("already part of another tracker"),
    });
    expect((await blocked({ items: hub.packages.id, projects: hub.packages.id })).json().error).toBe("database_twice");
    // An editor is told nothing, not even that there is such a route.
    notFound(await ada.get(url(space)));
    notFound(await blocked({ items: hub.packages.id, projects: null }, ada));
    const comparison = await comparisonOf(draftOf(hub));
    notFound(await start(comparison, { client: ada }));
    ok(await anna.patch(`/api/pages/${hub.projects.id}`, { locked: true }));
    expect((await start(comparison)).json()).toMatchObject({ error: "database_locked", message: expect.stringContaining("“Projects” is locked") });
    expect(await waiting()).toEqual([]);
  });

  it.each(["columns", "tracker", "assign", "views"] as const)(
    "step %s asks again: a database locked, moved or put in the trash meanwhile isn't written",
    async (step) => {
      const hub = await makeHub();
      const repair = breakStep(step);
      const { setup } = await adopt(everything(hub));
      repair();
      const other = await newSpace();
      const url = `/api/pages/${hub.packages.id}`;
      const ways: [() => Promise<unknown>, () => Promise<unknown>][] = [
        [async () => ok(await anna.patch(url, { locked: true })), async () => ok(await anna.patch(url, { locked: false }))],
        [
          // Another space of the same person: they could change it there as well.
          async () => ok(await anna.post(`${url}/move`, { workspaceId: other, parentId: null })),
          async () => ok(await anna.post(`${url}/move`, { workspaceId: space, parentId: null })),
        ],
        [async () => ok(await anna.delete(url)), async () => ok(await anna.post(`${url}/restore`))],
      ];
      const rowsNow = () => JSON.stringify(app.db.select({ id: pages.id, props: pages.props }).from(pages).where(eq(pages.parentId, hub.packages.id)).all());
      for (const [away, back] of ways) {
        await away();
        const before = rowsNow();
        const still = await goOn(setup.id);
        expect([still.state, still.failed?.step]).toEqual(["stopped", step]);
        // Of one that is in another space, not even its name.
        expect(still.failed?.message).toMatch(/“(Packages|Work items)” is missing/);
        expect(rowsNow()).toBe(before);
        await back();
      }
      expect((await goOn(setup.id)).state).toBe("finished");
    },
  );

  it("two trackers work side by side, one made new and one of these; a database is in one only", async () => {
    const hub = await makeHub();
    await setUp();
    const { setup } = await adopt(draftOf(hub, { numbers: { on: true, from: null } }));
    expect(setup.state).toBe("finished");
    const list = await trackerList();
    expect(list).toHaveLength(2);
    const ids = list.flatMap(({ parts }) => parts.flatMap(({ database }) => database?.id ?? []));
    expect(new Set(ids).size).toBe(ids.length);
    for (const { parts } of list) expect(parts.filter(({ part }) => part === "items" || part === "projects").every(({ database }) => database)).toBe(true);
  });
});
