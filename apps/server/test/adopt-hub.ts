import { randomUUID } from "node:crypto";
import type { DatabaseData, DatabaseProperty, PropertyConfig, PropertyType, ViewConfig } from "@nibloft/shared";
import type { AdoptComparison, AdoptDraftInput } from "@nibloft/shared/tracker-adopt";
import type { TrackerSetupInfo } from "@nibloft/shared/tracker-setup";
import { anna, app, FEATURE, ok, space } from "./tracker-setup-fixture.js";

/**
 * Databases as a small team has made them by hand over time, all invented: packages of work, projects, milestones and meetings that
 * point to each other, with formulas and rollups, texts, files, comments, arranged pages, templates and views of their own.
 */

type Column = [name: string, type: PropertyType, config?: PropertyConfig, twoWay?: boolean];
const options = (...names: string[]): PropertyConfig => ({
  options: names.map((name, i) => ({
    id: name.toLowerCase().replaceAll(" ", "-"),
    name,
    color: (["gray", "blue", "green", "orange", "pink"] as const)[i % 5]!,
  })),
});
const statuses = (groups: Record<string, string>): PropertyConfig => ({
  options: options(...Object.keys(groups)).options!.map((option) => ({ ...option, group: groups[option.name] as "todo" })),
});

export async function makeDatabase(title: string, columns: Column[], parentId: string | null = null, into = space) {
  const { database } = ok(await anna.post("/api/databases", { workspaceId: into, title, parentId }));
  for (const [name, type, config, twoWay] of columns) ok(await anna.post(`/api/databases/${database.id}/properties`, { name, type, config, twoWay }));
  return read(database.id);
}
export const read = async (id: string, client = anna) => ok(await client.get(`/api/databases/${id}`)).database as DatabaseData;
/** The id of a column by its name; of the title, by "Name". */
export const idOf = ({ properties }: DatabaseData, name: string) =>
  properties.find((property) => property.name === name || (name === "Name" && property.type === "title"))!.id;
export async function addRow(data: DatabaseData, title: string, cells: Record<string, unknown> = {}) {
  const values = Object.fromEntries(Object.entries({ Name: title, ...cells }).map(([name, value]) => [idOf(data, name), value]));
  return ok(await anna.post(`/api/databases/${data.id}/rows`, { values })).row.id as string;
}
async function addView(data: DatabaseData, name: string, type: string, config: ViewConfig) {
  const { view } = ok(await anna.post(`/api/databases/${data.id}/views`, { name, type }));
  ok(await anna.patch(`/api/databases/${data.id}/views/${view.id}`, { config }));
}
async function attach(pageId: string, name: string) {
  const boundary = "----nibloft";
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\nA file\r\n--${boundary}--\r\n`;
  ok(await anna.request("POST", `/api/pages/${pageId}/attachments`, Buffer.from(body), { "content-type": `multipart/form-data; boundary=${boundary}` }));
}
const text = (...lines: string[]) => ({ type: "doc", content: lines.map((line) => ({ type: "paragraph", content: [{ type: "text", text: line }] })) });

export async function makeHub() {
  const hub = await anna.createPage(space, "Workshop");
  const projects = await makeDatabase(
    "Projects",
    [
      ["State", "status", statuses({ Planned: "todo", Running: "in_progress", Closed: "done" })],
      ["Lead", "person"],
      ["Budget", "number"],
    ],
    hub,
  );
  const milestones = await makeDatabase(
    "Milestones",
    [
      ["Target date", "date"],
      ["Theme", "text"],
    ],
    hub,
  );
  const packages = await makeDatabase(
    "Packages",
    [
      ["Status", "status", statuses({ Idea: "todo", Ready: "todo", "In progress": "in_progress", "In review": "in_progress", Done: "done", Dropped: "done" })],
      [
        "Phase",
        "select",
        options("Discovery", "Concept", "Design", "Prototype", "Build", "Integration", "Test", "Pilot", "Launch", "Care", "Review", "Archive"),
      ],
      ["Size", "select", options("S", "M", "L", "XL")],
      ["Kind", "select", options("Feature", "Bug", "Chore", "Research")],
      ["Project", "relation", { databaseId: projects.id }, true],
      ["Milestone", "relation", { databaseId: milestones.id }],
      ["Responsible", "person"],
      ["Helpers", "person"],
      ["Deadline", "date"],
      ["Nr", "text"],
      ["Topics", "multi_select", options("Web", "Paper", "Sound", "Wood")],
      ["Effort", "number"],
      ["Link", "url"],
      ["Ordered", "checkbox"],
      ["Made", "created_time"],
    ],
    hub,
  );
  const add = async (name: string, type: PropertyType, config: PropertyConfig, twoWay = false) =>
    void ok(await anna.post(`/api/databases/${packages.id}/properties`, { name, type, config, twoWay }));
  await add("Depends on", "relation", { databaseId: packages.id }, true);
  await add("Weeks", "formula", { expression: 'prop("Effort") / 5' });
  await add("State of the project", "rollup", {
    relationPropertyId: idOf(packages, "Project"),
    targetPropertyId: idOf(projects, "State"),
    rollupFunction: "show_original",
  });
  const data = await read(packages.id);
  const back = (await read(projects.id)).properties.find(({ config }) => config.databaseId === packages.id)!;
  ok(
    await anna.post(`/api/databases/${projects.id}/properties`, {
      name: "Total effort",
      type: "rollup",
      config: { relationPropertyId: back.id, targetPropertyId: idOf(data, "Effort"), rollupFunction: "sum" },
    }),
  );
  const meetings = await makeDatabase(
    "Meetings",
    [
      ["Held on", "date"],
      ["About", "relation", { databaseId: packages.id }],
    ],
    hub,
  );

  const me = await anna.id();
  const [kiosk, garden] = [
    await addRow(projects, "Kiosk", { State: "running", Lead: [me], Budget: 1200 }),
    await addRow(projects, "Garden house", { State: "planned" }),
  ];
  const spring = await addRow(milestones, "Spring fair", { "Target date": { start: "2030-04-01" }, Theme: "Wood" });
  const rows: Record<string, string> = {};
  const row = async (title: string, cells: Record<string, unknown>) => (rows[title] = await addRow(data, title, cells));
  await row("Paint the door", {
    Status: "done",
    Phase: "build",
    Size: "s",
    Kind: "chore",
    Project: [kiosk],
    Nr: "3",
    Effort: 2,
    Ordered: true,
    Topics: ["wood", "paper"],
  });
  await row("Order the wood", {
    Status: "in-progress",
    Project: [kiosk],
    Milestone: [spring],
    Responsible: [me],
    Helpers: [me],
    Deadline: { start: "2030-02-01", end: "2030-02-03" },
    Nr: "4",
    Effort: 7.5,
    Link: "https://example.com/wood",
    "Depends on": [rows["Paint the door"]],
  });
  await row("Signs", { Status: "ready", Kind: "feature", Project: [garden], Nr: "3", Effort: 1, Size: "xl" });
  await row("Lamp flickers", { Status: "in-review", Kind: "bug", Project: [kiosk], Nr: "4", "Depends on": [rows["Order the wood"], rows.Signs] });
  await row("Roof plan", { Status: "idea", Phase: "concept", Project: [garden], Nr: "A7" });
  await row("Music box", { Status: "dropped", Kind: "research", Topics: ["sound"] });
  await row("Old sketch", { Status: "ready", Project: [kiosk], Nr: "9" });
  await row("Nothing set", {});
  ok(await anna.delete(`/api/pages/${rows["Old sketch"]}`));
  await addRow(meetings, "Kick-off", { "Held on": { start: "2030-01-05" }, About: [rows["Order the wood"], rows.Signs] });

  ok(await anna.put(`/api/pages/${rows["Order the wood"]}/content`, { content: text("Oak, 20 mm.", "Ask twice.") }));
  ok(await anna.put(`/api/pages/${kiosk}/content`, { content: text("Opens in spring.") }));
  ok(await anna.post(`/api/pages/${rows["Order the wood"]}/comments`, { body: "The sawmill is closed on Mondays" }));
  await attach(rows["Order the wood"]!, "offer.txt");
  for (const title of ["Package", "Bug"]) {
    const { template } = ok(await anna.post(`/api/databases/${packages.id}/templates`));
    ok(await anna.patch(`/api/databases/${packages.id}/rows/${template.id}`, { values: { [idOf(data, "Name")]: title, [idOf(data, "Status")]: "ready" } }));
    ok(await anna.put(`/api/pages/${template.id}/content`, { content: text(`What is the ${title.toLowerCase()}?`) }));
  }
  const open: ViewConfig["filters"] = [
    { propertyId: idOf(data, "Status"), operator: "is_not", value: "done" },
    { propertyId: idOf(data, "Effort"), operator: "gt", value: "0.5" },
  ];
  await addView(data, "Open by phase", "board", { groupBy: idOf(data, "Phase"), filters: open });
  await addView(data, "By date", "calendar", { dateProperty: idOf(data, "Deadline") });
  await addView(data, "Sizes", "table", {
    sorts: [{ propertyId: idOf(data, "Effort"), direction: "desc" }],
    columns: [{ propertyId: idOf(data, "Size"), width: 90 }, { propertyId: idOf(data, "Weeks") }, { propertyId: idOf(data, "Nr"), hidden: true }],
  });
  const document = {
    format: 1,
    layouts: [
      {
        id: "l",
        name: "Page",
        tabs: [
          {
            id: "t",
            name: "Tab",
            main: [
              {
                id: "s",
                kind: "properties",
                title: "Work",
                folded: false,
                items: ["Status", "Phase", "Nr"].map((name) => ({ propertyId: idOf(data, name), show: "always" })),
              },
            ],
            side: [],
          },
        ],
      },
    ],
    properties: {},
  };
  ok(await anna.put(`/api/databases/${packages.id}/presentation`, { baseVersion: 0, document }));
  return { hub, projects: await read(projects.id), milestones: await read(milestones.id), packages: data, meetings, rows, kiosk, garden };
}
export type Hub = Awaited<ReturnType<typeof makeHub>>;

/**
 * All that the databases hold, by what it is: each cell as it is stored and as it is calculated, and every column, option, view,
 * layout, template, text, comment and file. Nothing of it may be another one afterwards.
 */
export async function valuesOf(ids: readonly string[]) {
  const all = new Map<string, unknown>();
  const sql = (query: string, id: string) => app.db.$client.prepare(query).all(...Array(query.split("?").length - 1).fill(id)) as Record<string, any>[];
  for (const id of ids) {
    for (const { props, ...page } of sql(
      "SELECT id, title, icon, kind, template, position, deleted_at, default_template_id, parent_id, content_json, content_text, description, page_type, props, created_at, created_by FROM pages WHERE parent_id = ? OR id = ?",
      id,
    )) {
      for (const [name, value] of Object.entries(page)) all.set(`page ${page.id} ${name}`, value);
      for (const [column, value] of Object.entries(JSON.parse(props ?? "{}"))) all.set(`stored ${page.id} ${column}`, value);
    }
    for (const { config, sync_clock: _clock, ...column } of sql("SELECT * FROM database_properties WHERE database_id = ?", id)) {
      for (const [name, value] of Object.entries(column)) all.set(`column ${column.id} ${name}`, value);
      const { options = [], ...rest } = JSON.parse(config) as PropertyConfig;
      for (const [name, value] of Object.entries(rest)) all.set(`column ${column.id} config ${name}`, value);
      for (const { group, ...option } of options) {
        all.set(`option ${column.id} ${option.id}`, option);
        all.set(`category ${column.id} ${option.id}`, group);
      }
    }
    for (const view of sql("SELECT * FROM database_views WHERE database_id = ?", id)) all.set(`view ${view.id}`, view);
    for (const layout of sql("SELECT database_id, version, document FROM database_presentations WHERE database_id = ?", id)) all.set(`layout ${id}`, layout);
    const inRows = "page_id IN (SELECT id FROM pages WHERE parent_id = ?)";
    for (const one of sql(`SELECT * FROM attachments WHERE ${inRows}`, id)) all.set(`file ${one.id}`, one);
    for (const one of sql(`SELECT * FROM comments WHERE thread_id IN (SELECT id FROM comment_threads WHERE ${inRows})`, id)) all.set(`comment ${one.id}`, one);
    const data = await read(id);
    for (const row of data.rows)
      for (const { id: column } of data.properties)
        all.set(`shown ${row.id} ${column}`, (row as unknown as { values: Record<string, unknown> }).values[column] ?? null);
  }
  return all;
}

// --- Adopting ---

export const draftOf = ({ packages, projects, milestones }: Hub, more: Partial<AdoptDraftInput> = {}): AdoptDraftInput => ({
  databases: { items: packages.id, projects: projects.id, sprints: null, releases: milestones.id },
  ...more,
});
export const ask = (draft: AdoptDraftInput, { client = anna, into = space } = {}) => client.post(`${FEATURE}/spaces/${into}/comparison`, draft);
export const comparisonOf = async (...given: Parameters<typeof ask>) => ok(await ask(...given)).comparison as AdoptComparison;
export const start = ({ answers, basis }: Pick<AdoptComparison, "answers" | "basis">, { client = anna, into = space, id = randomUUID() as string } = {}) =>
  client.post(`${FEATURE}/spaces/${into}/setups`, { id, kind: "adopt", answers: { ...answers, basis } });
/** Compares and starts, as somebody does who agrees to what they see. */
export const adopt = async (draft: AdoptDraftInput, given: Parameters<typeof start>[1] = {}) => {
  const comparison = await comparisonOf(draft, given);
  return { comparison, setup: ok(await start(comparison, given)).setup as TrackerSetupInfo };
};
export const columnIn = ({ databases }: AdoptComparison, part: string, meaning: string) =>
  databases.find((database) => database.part === part)!.columns.find((column) => column.meaning === meaning)!;
export const meaningsIn = (data: DatabaseData) =>
  Object.fromEntries(data.properties.flatMap(({ name, config }: DatabaseProperty) => (config.meaning ?? []).map((meaning) => [meaning, name])));
