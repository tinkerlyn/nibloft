import { eq } from "drizzle-orm";
import type { AdoptComparison, AdoptDraftInput } from "@nibloft/shared/tracker-adopt";
import { addingOnly } from "../src/adopt-comparison.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessColumns, pages } from "../src/db/schema.js";
import { addRow, adopt, ask, columnIn, comparisonOf, draftOf, idOf, makeDatabase, makeHub, meaningsIn, read, start } from "./adopt-hub.js";
import { usePartialDatabases } from "./helpers.js";
import { ada, anna, app, cleo, FEATURE, goOn, named, notFound, ok, person, prepare, space, trackerList, waiting } from "./tracker-setup-fixture.js";

// What is shown before databases become a tracker, and what follows from each answer.

beforeEach(prepare);
afterEach(() => (usePartialDatabases(false), app.close()));
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const keysIn = async (id: string, column: string) => {
  const data = await read(id);
  return Object.fromEntries(data.rows.map((row) => [row.title, (row as any).key ?? (data as any).keys?.[row.id] ?? (row as any).values[idOf(data, column)]]));
};
const currentKeys = (databaseId: string) =>
  Object.fromEntries(
    (
      app.db.$client
        .prepare("SELECT title, key FROM pages LEFT JOIN item_keys ON page_id = pages.id AND current = 1 WHERE parent_id = ? AND kind = 'row' AND template = 0")
        .all(databaseId) as { title: string; key: string | null }[]
    ).map(({ title, key }) => [title, key]),
  );

describe("suggestions", () => {
  it("find columns and options by their names in five languages", async () => {
    const languages: [string, Record<string, string>, string[]][] = [
      [
        "Aufgaben",
        {
          Zustand: "task.status",
          Zuständig: "task.assignee",
          "Fällig am": "task.due",
          Art: "tracker.type",
          Dringlichkeit: "tracker.priority",
          Schlagwörter: "tracker.labels",
          Aufwand: "tracker.estimate",
        },
        ["Ideen", "Offen", "In Arbeit", "Erledigt", "Verworfen"],
      ],
      [
        "Tâches",
        {
          Statut: "task.status",
          Responsable: "task.assignee",
          Échéance: "task.due",
          Genre: "tracker.type",
          Priorité: "tracker.priority",
          Étiquettes: "tracker.labels",
          Estimation: "tracker.estimate",
        },
        ["Idées", "À faire", "En cours", "Terminé", "Annulé"],
      ],
      [
        "Tareas",
        {
          Estado: "task.status",
          Encargada: "task.assignee",
          "Fecha límite": "task.due",
          Tipo: "tracker.type",
          Prioridad: "tracker.priority",
          Etiquetas: "tracker.labels",
          Estimación: "tracker.estimate",
        },
        ["Ideas", "Por hacer", "En curso", "Hecho", "Cancelado"],
      ],
      [
        "Attività",
        {
          Stato: "task.status",
          Assegnato: "task.assignee",
          Scadenza: "task.due",
          Tipo: "tracker.type",
          Priorità: "tracker.priority",
          Etichette: "tracker.labels",
          Stima: "tracker.estimate",
        },
        ["Idee", "Da fare", "In corso", "Fatto", "Annullato"],
      ],
      [
        "Issues",
        {
          Progress: "task.status",
          "Assigned to": "task.assignee",
          Deadline: "task.due",
          Kind: "tracker.type",
          Urgency: "tracker.priority",
          Tags: "tracker.labels",
          Points: "tracker.estimate",
        },
        ["Icebox", "Open", "Doing", "Shipped", "Won't fix"],
      ],
    ];
    const types = {
      "task.status": "status",
      "task.assignee": "person",
      "task.due": "date",
      "tracker.type": "select",
      "tracker.priority": "select",
      "tracker.labels": "multi_select",
      "tracker.estimate": "number",
    } as const;
    for (const [title, columns, names] of languages) {
      const groups = ["todo", "todo", "in_progress", "done", "done"] as const;
      const options = names.map((name, i) => ({ id: `o${i}`, name, color: "gray" as const, group: groups[i]! }));
      const data = await makeDatabase(
        title,
        Object.entries(columns)
          .filter(([name]) => name !== "Tags")
          .map(([name, meaning]) => [name, types[meaning as keyof typeof types], meaning === "task.status" ? { options } : {}]),
      );
      const comparison = await comparisonOf({ databases: { items: data.id, projects: null } });
      for (const [name, meaning] of Object.entries(columns))
        if (meaning !== "tracker.labels") expect(columnIn(comparison, "items", meaning).choice, `${title}: ${name}`).toBe(idOf(data, name));
      const [status] = comparison.databases.find(({ part }) => part === "items")!.statuses;
      expect(
        status!.options.map(({ category }) => category),
        title,
      ).toEqual(["backlog", "todo", "in_progress", "done", "cancelled"]);
      expect(status!.missing, title).toEqual([]);
    }
  });

  it("several that fit are a question, not a guess; what is missing and what has another type is said", async () => {
    const data = await makeDatabase("Things", [
      ["Status", "status", { options: [{ id: "a", name: "Zebra", color: "gray", group: "todo" }] }],
      ["Owner", "person"],
      ["Responsible", "person"],
      ["Priority", "text"],
      ["Shade", "select"],
    ]);
    const draft: AdoptDraftInput = { databases: { items: data.id, projects: null } };
    const open = await comparisonOf(draft);
    const assignee = columnIn(open, "items", "task.assignee");
    expect(assignee.choice).toBeUndefined();
    expect(assignee.fitting.map(({ name }) => name)).toEqual(["Owner", "Responsible"]);
    expect(open.blocked).toBe(true);
    expect((await start(open)).json().error).toBe("adopt_blocked");
    expect(columnIn(open, "items", "tracker.priority")).toMatchObject({ choice: "new", almost: [{ name: "Priority" }] });
    expect(columnIn(open, "items", "tracker.type").choice).toBe("new");
    const items = open.databases.find(({ part }) => part === "items")!;
    expect(items.statuses[0]).toMatchObject({
      options: [{ name: "Zebra", now: "todo", category: "todo" }],
      missing: ["backlog", "in_progress", "done", "cancelled"],
    });
    // "Priority" is taken, so the new one is called otherwise: formulas find columns by their names.
    expect(items.added).toContain("Priority 2");
    expect(items.unused).toContain("Shade");

    const { setup } = await adopt({ ...draft, columns: { items: { "task.assignee": idOf(data, "Responsible") } }, options: ["done", "in_progress"] });
    expect([setup.state, setup.failed]).toEqual(["finished", undefined]);
    const now = await read(data.id);
    expect(meaningsIn(now)).toMatchObject({ "task.assignee": "Responsible", "tracker.priority": "Priority 2" });
    expect(named(now, "Status").config.options!.map(({ name, group }) => [name, group])).toEqual([
      ["Zebra", "todo"],
      ["In progress", "in_progress"],
      ["Done", "done"],
    ]);
  });

  it("names what is added in the language of the person", async () => {
    const dora = await person("Dora", "de");
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await dora.id(), role: "owner" }));
    const data = await makeDatabase("Arbeit", [["Status", "status"]]);
    const { comparison, setup } = await adopt({ databases: { items: data.id, projects: null } }, { client: dora });
    expect(comparison.databases[0]!.added).toEqual(expect.arrayContaining(["Priorität", "Zuständig", "Projekt"]));
    // Continued by somebody else, it goes on in that language.
    expect(setup.state).toBe("finished");
    const now = await read(data.id);
    expect(now.properties.slice(data.properties.length).map(({ name }) => name)).toEqual(comparison.databases[0]!.added);
    expect(now.views.map(({ name }) => name)).toEqual([data.views[0]!.name, "Board", "Backlog", "Meine Aufgaben", "Nach Projekt"]);
  });

  it("without projects, a database of them is made beside the items, and the items go into the first", async () => {
    const above = await anna.createPage(space, "Team");
    const data = await makeDatabase(
      "Tasks",
      [
        ["Status", "status"],
        ["No.", "number"],
      ],
      above,
    );
    for (const [title, number] of [
      ["One", 5],
      ["Two", null],
      ["Three", 7],
    ] as const)
      await addRow(data, title, { "No.": number });
    const { comparison, setup } = await adopt({
      databases: { items: data.id, projects: null },
      project: { name: "Website", key: "WEB" },
      numbers: { on: true, from: idOf(data, "No.") },
    });
    expect([comparison.numbers.kept, comparison.answers.defaultProject]).toEqual([2, "first"]);
    expect([setup.state, setup.failed]).toEqual(["finished", undefined]);
    expect(setup.steps.map(({ name }) => name)).toEqual([
      "databases",
      "columns",
      "tracker",
      "links",
      "project",
      "assign",
      "numbers",
      "templates",
      "views",
      "layouts",
      "sharing",
    ]);
    expect(currentKeys(data.id)).toEqual({ One: "WEB-5", Two: "WEB-8", Three: "WEB-7" });
    const [tracker] = await trackerList();
    const projects = tracker!.parts.find(({ part }) => part === "projects")!.database!;
    expect(app.db.select({ parentId: pages.parentId }).from(pages).where(eq(pages.id, projects.id)).get()!.parentId).toBe(above);
  });

  it("one column holds one kind of links: what somebody chose comes before the suggestion", async () => {
    const hub = await makeHub();
    const depends = idOf(hub.packages, "Depends on");
    const suggested = await comparisonOf(draftOf(hub));
    expect(suggested.answers.links).toMatchObject({ dependencies: `${depends}:blockedBy`, related: "new" });
    expect(suggested.links.find(({ kind }) => kind === "related")!.columns).toEqual([]);
    const other = await comparisonOf(draftOf(hub, { links: { related: `${depends}:related` } }));
    expect(other.answers.links).toMatchObject({ dependencies: "new", related: `${depends}:related` });
  });
});

describe("keys and numbers", () => {
  it("numbers stay where they can, and those that can't are named", async () => {
    const hub = await makeHub();
    const nr = idOf(hub.packages, "Nr");
    const off = await comparisonOf(draftOf(hub));
    expect(off.numbers.sources).toEqual([{ id: nr, name: "Nr" }]);
    const draft = draftOf(hub, { numbers: { on: true, from: nr } });
    const { numbers, answers, items } = await comparisonOf(draft);
    expect(items.withoutProject).toBe(2);
    expect(answers.keys).toEqual({ [hub.kiosk]: "KIO", [hub.garden]: "GH" });
    // "Signs" is 3 as well, but of another project. "Lamp flickers" claims the 4 that is taken.
    expect(numbers.refused).toEqual({
      total: 2,
      rows: [
        { id: hub.rows["Lamp flickers"], title: "Lamp flickers", text: "4", problem: "twice" },
        { id: hub.rows["Roof plan"], title: "Roof plan", text: "A7", problem: "format" },
      ],
    });
    const { setup } = await adopt(draft);
    expect([setup.state, setup.failed]).toEqual(["finished", undefined]);
    expect(currentKeys(hub.packages.id)).toEqual({
      "Paint the door": "KIO-3",
      "Order the wood": "KIO-4",
      Signs: "GH-3",
      "Lamp flickers": "KIO-10",
      "Roof plan": "GH-4",
      "Old sketch": "KIO-9",
      "Music box": null,
      "Nothing set": null,
    });
    // The column they came from is as it was.
    expect(Object.values(await keysIn(hub.packages.id, "Nr")).sort()).toEqual(["3", "3", "4", "4", "A7", null, null].sort());
  });

  it("the numbers of an ID column are kept, and a key that can't be used is the person's to change", async () => {
    const hub = await makeHub();
    const url = (id: string) => `/api/databases/${id}/properties`;
    ok(await anna.post(url(hub.packages.id), { name: "Id", type: "unique_id", config: { prefix: "PAK" } }));
    ok(await anna.post(url(hub.projects.id), { name: "Code", type: "text" }));
    const code = idOf(await read(hub.projects.id), "Code");
    const write = async (id: string, value: string) => ok(await anna.patch(`/api/databases/${hub.projects.id}/rows/${id}`, { values: { [code]: value } }));
    const draft = draftOf(hub, { numbers: { on: true, from: null } });
    await write(hub.kiosk, "kio");
    await write(hub.garden, "7x");
    const problems = ({ numbers, blocked }: AdoptComparison) => [blocked, Object.fromEntries(numbers.projects.map(({ title, problem }) => [title, problem]))];
    expect(problems(await comparisonOf(draft))).toEqual([true, { Kiosk: "capitals", "Garden house": "format" }]);
    await write(hub.kiosk, "KIO");
    await write(hub.garden, "KIO");
    expect(problems(await comparisonOf(draft))).toEqual([true, { Kiosk: undefined, "Garden house": "taken" }]);
    await write(hub.garden, "");
    const numbers = Object.fromEntries(Object.entries(currentKeys(hub.packages.id)).map(([title, key]) => [title, key]));
    const { comparison, setup } = await adopt(draft);
    expect([setup.state, setup.failed, comparison.numbers.refused.total]).toEqual(["finished", undefined, 0]);
    const now = currentKeys(hub.packages.id);
    for (const title of ["Paint the door", "Order the wood", "Lamp flickers"]) expect(now[title]).toBe(`KIO-${numbers[title]}`);
    expect(now.Signs).toBe(`GH-${numbers.Signs}`);
  });
});

describe("an ID column with the key of a project as its prefix", () => {
  it("what it showed goes on finding its item, and no other item gets it", async () => {
    const projects = await makeDatabase("Projects", []);
    const [web, other] = [await addRow(projects, "Website"), await addRow(projects, "App")];
    const items = await makeDatabase("Tasks", [
      ["Status", "status"],
      ["Project", "relation", { databaseId: projects.id }, true],
      ["Nr", "unique_id", { prefix: "WEB" }],
    ]);
    for (const [title, project] of Object.entries({ one: [web], two: [other], three: [] })) await addRow(items, title, { Project: project });
    const found = async (key: string) => ok(await anna.get(`/api/items/by-key/${key}`)).matches.map(({ title }: { title: string }) => title);
    await adopt({ databases: { items: items.id, projects: projects.id }, numbers: { on: true, from: null }, keys: { [web]: "WEB", [other]: "APP" } });
    await addRow(items, "new", { Project: [web] });
    expect(await Promise.all(["WEB-1", "WEB-2", "WEB-3", "WEB-4", "APP-2"].map(found))).toEqual([["one"], ["two"], ["three"], ["new"], ["two"]]);
  });
});

describe("how many items", () => {
  const withOpen = async (open: number, closed: number) => {
    const data = await makeDatabase("Tasks", [
      [
        "Status",
        "status",
        {
          options: [
            { id: "a", name: "To do", color: "gray", group: "todo" },
            { id: "b", name: "Done", color: "gray", group: "done" },
            { id: "c", name: "Dropped", color: "gray", group: "done" },
          ],
        },
      ],
    ]);
    const csv = ["Name,Status", ...Array.from({ length: open + closed }, (_, i) => `Item ${i},${i < open ? "To do" : i % 2 ? "Done" : "Dropped"}`)].join("\n");
    ok(await anna.post(`/api/databases/${data.id}/import`, { csv, createColumns: false }));
    return comparisonOf({ databases: { items: data.id, projects: null } });
  };
  it("warns of 2,100 open ones, and not of 1,900, nor of closed ones", async () => {
    expect((await withOpen(2100, 0)).items).toMatchObject({ total: 2100, open: 2100, many: true });
    expect((await withOpen(1900, 300)).items).toMatchObject({ total: 2200, open: 1900, many: false });
  });
});

describe("access through projects", () => {
  const prepareShares = async () => {
    const hub = await makeHub();
    ok(await anna.put(`/api/pages/${hub.kiosk}/shares`, { userId: await cleo.id(), role: "viewer" }));
    // An editor of the space reads all of it already, and isn't named.
    ok(await anna.put(`/api/pages/${hub.garden}/shares`, { userId: await ada.id(), role: "full" }));
    return hub;
  };
  const access = (databaseId: string) => app.db.select().from(accessColumns).where(eq(accessColumns.databaseId, databaseId)).all();

  it("is offered with the list of people, and given only to who was on it when they agreed", async () => {
    usePartialDatabases();
    const hub = await prepareShares();
    const seen = await comparisonOf(draftOf(hub));
    expect(seen.sharing.access!.projects).toEqual([
      { id: hub.kiosk, title: "Kiosk", items: 3, people: [{ name: "Cleo", role: "viewer" }], groups: [], invitations: [] },
    ]);
    expect(seen.answers.share).toBeNull();
    notFound(await cleo.get(`/api/pages/${hub.rows["Order the wood"]}`));
    const draft = draftOf(hub, { share: seen.sharing.access!.fingerprint });
    const agreed = await comparisonOf(draft);
    expect(agreed.answers.share).toBe(seen.sharing.access!.fingerprint);
    // One more person since: nothing starts.
    const dora = await person("Dora");
    ok(await anna.put(`/api/pages/${hub.garden}/shares`, { userId: await dora.id(), role: "viewer" }));
    expect((await start(agreed)).json().error).toBe("tracker_comparison_changed");
    expect((await comparisonOf(draft)).answers.share).toBeNull();
    const { setup } = await adopt(draftOf(hub, { share: (await comparisonOf(draft)).sharing.access!.fingerprint }));
    expect(setup.steps.at(-1)).toEqual({ name: "sharing", state: "done" });
    expect(access(hub.packages.id)).toHaveLength(1);
    ok(await cleo.get(`/api/pages/${hub.rows["Order the wood"]}`));
    notFound(await cleo.get(`/api/pages/${hub.rows.Signs}`));
  });

  it("names who can read everything and would get to write, and nobody for whom nothing changes", async () => {
    usePartialDatabases();
    const hub = await makeHub();
    const [vera, role] = [await person("Vera"), "viewer"];
    ok(await anna.put(`/api/pages/${hub.packages.id}/shares`, { userId: await vera.id(), role }));
    ok(await anna.put(`/api/pages/${hub.kiosk}/shares`, { userId: await vera.id(), role: "editor" }));
    ok(await anna.put(`/api/pages/${hub.garden}/shares`, { userId: await vera.id(), role }));
    const write = () =>
      vera.patch(`/api/databases/${hub.packages.id}/rows/${hub.rows["Order the wood"]}`, { values: { [idOf(hub.packages, "Name")]: "Order wood" } });
    expect((await write()).statusCode).not.toBe(200);
    const { access } = (await comparisonOf(draftOf(hub))).sharing;
    expect(access!.projects.map(({ title, people }) => [title, people])).toEqual([["Kiosk", [{ name: "Vera", role: "editor" }]]]);
    await adopt(draftOf(hub, { share: access!.fingerprint }));
    ok(await write());
  });

  it("isn't given to anybody if they don't ask for it", async () => {
    usePartialDatabases();
    const hub = await prepareShares();
    const { setup } = await adopt(draftOf(hub));
    expect([setup.state, setup.steps.some(({ name }) => name === "sharing"), setup.offers]).toEqual(["finished", false, []]);
    expect(access(hub.packages.id)).toEqual([]);
    notFound(await cleo.get(`/api/pages/${hub.rows["Order the wood"]}`));
  });

  it("is offered later where the server couldn't, and then only to who has seen the list as it is", async () => {
    const hub = await prepareShares();
    const { comparison, setup } = await adopt(draftOf(hub, { share: "anything" }));
    expect([comparison.sharing, comparison.answers.share]).toEqual([{ possible: false }, null]);
    expect([setup.state, setup.steps.at(-1), setup.offers]).toEqual(["finished", { name: "sharing", state: "open" }, []]);
    usePartialDatabases();
    expect((await waiting()).map(({ id, offers }) => [id, offers])).toEqual([[setup.id, ["sharing"]]]);
    const list = ok(await anna.get(`${FEATURE}/setups/${setup.id}/access`)).access;
    expect(list.projects.map(({ title }: { title: string }) => title)).toEqual(["Kiosk"]);
    for (const client of [ada, cleo]) notFound(await client.get(`${FEATURE}/setups/${setup.id}/access`));
    // Without the list, or with an older one: nothing.
    await goOn(setup.id);
    const dora = await person("Dora");
    ok(await anna.put(`/api/pages/${hub.garden}/shares`, { userId: await dora.id(), role: "viewer" }));
    ok(await anna.post(`${FEATURE}/setups/${setup.id}/continue`, { seen: list.fingerprint }));
    expect(access(hub.packages.id)).toEqual([]);
    const now = ok(await anna.get(`${FEATURE}/setups/${setup.id}/access`)).access;
    ok(await anna.post(`${FEATURE}/setups/${setup.id}/continue`, { seen: now.fingerprint }));
    expect(access(hub.packages.id)).toHaveLength(1);
    expect(await waiting()).toEqual([]);
  });

  it("says of a database that outsiders can see that they will see what is added", async () => {
    const hub = await makeHub();
    const isPublic = async () => Object.fromEntries((await comparisonOf(draftOf(hub))).databases.map(({ part, public: shown }) => [part, !!shown]));
    expect(await isPublic()).toEqual({ items: false, projects: false, releases: false });
    ok(
      await anna.put(`/api/pages/${hub.packages.id}/public-link`, {
        enabled: true,
        subpages: true,
        databaseViews: { [hub.packages.id]: [hub.packages.views[0]!.id] },
      } as never),
    );
    expect(await isPublic()).toMatchObject({ items: true, projects: false });
  });

  it("refuses answers that aren't any", async () => {
    const hub = await makeHub();
    const databases = draftOf(hub).databases;
    for (const draft of [{}, { databases: { items: "" } }, { databases, colour: "red" }, { databases, keys: { [hub.kiosk]: "1A" } }])
      expect((await ask(draft as AdoptDraftInput)).statusCode).toBe(400);
  });
});

describe("adding only", () => {
  it("keeps nothing of a step that would change or take away a value", async () => {
    const data = await makeDatabase("Tasks", [
      ["Note", "text"],
      ["Labels", "multi_select"],
    ]);
    const row = await addRow(data, "First");
    const [note, labels] = [idOf(data, "Note"), idOf(data, "Labels")];
    const now = () => app.db.select({ title: pages.title, props: pages.props }).from(pages).where(eq(pages.id, row)).get()!;
    const write = (change: Partial<ReturnType<typeof now>>) =>
      app.db.transaction((tx) => addingOnly(tx, [data.id], () => void tx.update(pages).set(change).where(eq(pages.id, row)).run()));
    // Entries whose pages exist: one that is gone for good may go.
    const [one, two] = [data.id, row];
    write({ props: { [note]: "as it is", [labels]: [one] } });
    write({ props: { [note]: "as it is", [labels]: [one, two] } });
    const before = now();
    for (const change of [
      { props: { ...before.props, [note]: "another" } },
      { props: { [labels]: [one, two] } },
      { props: { ...before.props, [labels]: [two] } },
    ])
      expect(() => write(change), JSON.stringify(change)).toThrow("“First”");
    expect(now()).toEqual(before);
    expect(() => app.db.transaction((tx) => addingOnly(tx, [data.id], () => void tx.delete(pages).where(eq(pages.id, row)).run()))).toThrow("“First”");
    expect(now()).toEqual(before);
  });

  it("lets through only the rows and the column that were named", async () => {
    const data = await makeDatabase("Tasks", [
      ["Nr", "text"],
      ["Note", "text"],
    ]);
    const [nr, note] = [idOf(data, "Nr"), idOf(data, "Note")];
    const [first, second] = [await addRow(data, "First", { Nr: "1", Note: "a" }), await addRow(data, "Second", { Nr: "2", Note: "b" })];
    const write = (row: string, props: Record<string, string>) =>
      app.db.transaction((tx) => addingOnly(tx, [data.id], () => void tx.update(pages).set({ props }).where(eq(pages.id, row)).run(), new Map([[first, nr]])));
    write(first, { [nr]: "7", [note]: "a" });
    expect(() => write(first, { [nr]: "7", [note]: "c" })).toThrow("“First”");
    expect(() => write(second, { [nr]: "8", [note]: "b" })).toThrow("“Second”");
  });
});
