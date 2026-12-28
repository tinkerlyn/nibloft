import type { DatabaseProperty, PageRole, PropertyConfig, PropertyType } from "@nibloft/shared";
import type { Client } from "./helpers.js";

/**
 * Test data: a space with a tracker in it, that is databases of projects, sprints and work items linked to each other.
 * Made through the HTTP API alone, so that it stays right when the way rows are stored changes. The same options give
 * the same content (only ids and creation times differ). For server tests, the iPad's real-server tests and
 * bench/tracker.ts.
 */
export interface TrackerOptions {
  items?: number;
  projects?: number;
  sprints?: number;
  /**
   * Share of the items that have a parent and a blocker, 0 to 0.9. Every item has a project and a sprint besides. The
   * other sides count as links too, so there are 2 + 4 × `linked` links per item on average.
   */
  linked?: number;
  /** Characters of the text in each item's "Summary" column; 0 leaves the column out. */
  summaryLength?: number;
  /** Characters of the text on each item's page; 0 leaves the pages empty. One request per item. */
  textLength?: number;
  /** Comments per item, on average. One request per comment. */
  comments?: number;
  seed?: number;
  /** Who items are assigned to, besides the person making the tracker. They become editors of the space. */
  people?: Client[];
  /**
   * Accounts outside the space who get single projects: the first `projects` of them, each shared by itself. The items'
   * column "Project" then takes one entry only, as the column has to that lets access to the items follow their project.
   * No route sets that yet (C28.9): give it to `setAccessColumn`.
   */
  shared?: { client: Client; projects: number; role?: PageRole }[];
}

export interface TrackerDatabase {
  id: string;
  /** Column ids by the names below, and by role ("parent", "children", "blockedBy", "blocks"). */
  columns: Record<string, string>;
  /** Row ids, in the order they were made. */
  rows: string[];
}
export interface Tracker {
  workspaceId: string;
  projects: TrackerDatabase;
  sprints: TrackerDatabase;
  items: TrackerDatabase;
}

const TYPES = ["Epic", "Feature", "Bug", "Task", "Chore"];
const PRIORITIES = ["Urgent", "High", "Medium", "Low"];
const LABELS = ["Accessibility", "API", "Design", "Documentation", "iPad", "Performance", "Security", "Web"];
const STATUSES = [
  { id: "backlog", name: "Backlog", group: "todo" },
  { id: "todo", name: "To do", group: "todo" },
  { id: "doing", name: "In progress", group: "in_progress" },
  { id: "review", name: "In review", group: "in_progress" },
  { id: "done", name: "Done", group: "done" },
  { id: "cancelled", name: "Cancelled", group: "done" },
] as const;
const VERBS = ["Add", "Fix", "Improve", "Remove", "Rename", "Review", "Speed up", "Test"];
const THINGS = ["the sign-in page", "search results", "the export of a view", "comments on a phone", "the settings dialog", "file previews", "the sidebar"];
const WORDS =
  "a after again an and answer before button change column empty error every expected first happens is it list long nothing of on opens page people row same saved shows slow the then there twice value view when while with".split(
    " ",
  );

const options = (names: string[]): PropertyConfig => ({ options: names.map((name) => ({ id: name.toLowerCase(), name, color: "gray" })) });
const day = (offset: number) => new Date(Date.UTC(2030, 0, 1) + offset * 86_400_000).toISOString().slice(0, 10);

/** Numbers from 0 to 1 that depend on the seed only (mulberry32). */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

export async function makeTracker(client: Client, given: TrackerOptions = {}): Promise<Tracker> {
  const { items = 500, projects = 10, sprints = 12, linked = 0.6, summaryLength = 0, textLength = 0, comments = 0, seed = 1, people = [], shared = [] } = given;
  if (linked < 0 || linked > 0.9) throw new RangeError("linked is a share from 0 to 0.9: the first items have nothing before them to link to");
  if (projects < 1 || sprints < 1) throw new RangeError("Every item has a project and a sprint");
  const next = random(seed);
  const below = (count: number) => Math.floor(next() * count);
  const pick = <T>(list: readonly T[]) => list[below(list.length)]!;
  const text = (length: number) => {
    let made = "";
    while (made.length < length) {
      const sentence = Array.from({ length: 6 + below(10) }, () => pick(WORDS)).join(" ");
      made += `${sentence[0]!.toUpperCase()}${sentence.slice(1)}. `;
    }
    return made.slice(0, length).trimEnd();
  };

  async function call(method: string, url: string, body?: unknown) {
    const response = await client.request(method, url, body);
    if (response.statusCode !== 200) throw new Error(`${method} ${url}: ${response.statusCode} ${response.body.slice(0, 500)}`);
    return response.json();
  }

  const workspaceId = (await call("POST", "/api/workspaces", { name: "Development" })).workspace.id as string;
  const emails: string[] = [];
  for (const person of [client, ...people]) {
    const { user } = (await person.get("/api/auth/me")).json();
    emails.push(user.email);
    if (person !== client) await call("PUT", `/api/workspaces/${workspaceId}/members`, { userId: user.id, role: "editor" });
  }

  type Column = [name: string, type: PropertyType, config?: PropertyConfig, twoWay?: boolean];
  async function database(title: string, columns: Column[]) {
    const { id } = (await call("POST", "/api/databases", { workspaceId, title })).database;
    for (const [name, type, config, twoWay] of columns) await call("POST", `/api/databases/${id}/properties`, { name, type, config, twoWay });
    return id as string;
  }
  const columnsOf = async (id: string) => (await call("GET", `/api/databases/${id}/properties`)).properties as DatabaseProperty[];
  /** Adds rows as an imported CSV file: thousands at once, with people and related rows found by name. */
  async function addRows(id: string, columns: DatabaseProperty[], rows: Record<string, string>[]) {
    if (!rows.length) return;
    const keys = Object.keys(rows[0]!);
    const names = keys.map((key) => columns.find((column) => (key === "title" ? column.type === "title" : (column.config.role ?? column.name) === key))!.name);
    const line = (cells: string[]) => cells.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(",");
    const csv = [line(names), ...rows.map((row) => line(keys.map((key) => row[key]!)))].join("\n");
    const { imported, ignoredColumns } = await call("POST", `/api/databases/${id}/import`, { csv, createColumns: false });
    if (imported !== rows.length || ignoredColumns.length) throw new Error(`Imported ${imported} of ${rows.length} rows, without ${ignoredColumns}`);
  }
  async function finished(id: string): Promise<TrackerDatabase> {
    const { properties, rows } = (await call("GET", `/api/databases/${id}`)).database as { properties: DatabaseProperty[]; rows: { id: string }[] };
    return { id, columns: Object.fromEntries(properties.map((column) => [column.config.role ?? column.name, column.id])), rows: rows.map((row) => row.id) };
  }

  const status: PropertyConfig = { options: STATUSES.map((option) => ({ ...option, color: "gray" })) };
  const projectList = await database("Projects", [
    ["Key", "text"],
    ["Lead", "person"],
    ["Status", "status", status],
    ["Dates", "date"],
  ]);
  const projectNames = Array.from({ length: projects }, (_, i) => `Project ${i + 1}`);
  await addRows(
    projectList,
    await columnsOf(projectList),
    projectNames.map((title, i) => ({
      title,
      Key: `P${i + 1}`,
      Lead: pick(emails),
      Status: pick(STATUSES).name,
      Dates: `${day(i * 7)} -> ${day(i * 7 + 90 + below(90))}`,
    })),
  );
  const sprintList = await database("Sprints", [
    ["Dates", "date"],
    ["Goal", "text"],
  ]);
  const sprintNames = Array.from({ length: sprints }, (_, i) => `Sprint ${i + 1}`);
  await addRows(
    sprintList,
    await columnsOf(sprintList),
    sprintNames.map((title, i) => ({ title, Dates: `${day(i * 14)} -> ${day(i * 14 + 13)}`, Goal: text(60) })),
  );

  const itemList = await database("Work items", [
    ["ID", "unique_id", { prefix: "ITEM" }],
    ["Status", "status", status],
    ["Type", "select", options(TYPES)],
    ["Priority", "select", options(PRIORITIES)],
    ["Assignee", "person"],
    ["Estimate", "number"],
    ["Labels", "multi_select", options(LABELS)],
    ["Start", "date"],
    ["Due", "date"],
    ["Project", "relation", { databaseId: projectList }, true],
    ["Sprint", "relation", { databaseId: sprintList }, true],
    ...(summaryLength ? [["Summary", "text"] satisfies Column] : []),
  ]);
  await call("PUT", `/api/databases/${itemList}/structure`, { subItems: true, dependencies: true });

  // The first tenth are parents and link to nothing themselves. Later items link to earlier ones only, so no loop closes,
  // and are added in parts: an import finds the rows that were there before it.
  const parents = Math.max(1, Math.ceil(items / 10));
  const withLinks = Math.min(Math.round(items * linked), Math.max(0, items - parents));
  const part = Math.max(1, Math.min(Math.ceil(items / 5), Math.floor(3_000_000 / (500 + summaryLength))));
  const titles: string[] = [];
  const columns = await columnsOf(itemList);
  while (titles.length < items) {
    const first = titles.length;
    const count = Math.min(first ? part : Math.min(parents, part), items - first);
    const rows = Array.from({ length: count }, (_, i) => {
      const at = first + i;
      // Spreads exactly `withLinks` items evenly over those after the parents.
      const share = withLinks / Math.max(1, items - parents);
      const links = at >= parents && Math.floor((at - parents + 1) * share) > Math.floor((at - parents) * share);
      const start = below(sprints * 14);
      return {
        title: `${pick(VERBS)} ${pick(THINGS)} ${at + 1}`,
        Status: pick(STATUSES).name,
        Type: at < parents ? "Epic" : pick(TYPES.slice(1)),
        Priority: pick(PRIORITIES),
        Assignee: pick(emails),
        Estimate: String(1 + below(13)),
        Labels: [...new Set([pick(LABELS), pick(LABELS)])].join(","),
        Start: day(start),
        Due: day(start + 1 + below(20)),
        Project: pick(projectNames),
        Sprint: pick(sprintNames),
        ...(summaryLength ? { Summary: text(summaryLength) } : {}),
        parent: links ? titles[below(Math.min(parents, first))]! : "",
        blockedBy: links ? titles[below(first)]! : "",
      };
    });
    await addRows(itemList, columns, rows);
    titles.push(...rows.map(({ title }) => title));
  }

  const tracker = { workspaceId, projects: await finished(projectList), sprints: await finished(sprintList), items: await finished(itemList) };
  if (textLength) for (const id of tracker.items.rows) await call("PUT", `/api/pages/${id}/content`, { markdown: `## What happens\n\n${text(textLength)}` });
  for (let i = 0; i < Math.round(items * comments); i++)
    await call("POST", `/api/pages/${tracker.items.rows[i % items]}/comments`, { body: text(40 + below(160)) });
  if (shared.length) await call("PUT", `/api/databases/${itemList}/properties/${tracker.items.columns.Project}/meaning`, { single: true });
  for (const { client: person, projects: count, role = "editor" } of shared) {
    const userId = await person.id();
    for (const id of tracker.projects.rows.slice(0, count)) await call("PUT", `/api/pages/${id}/shares`, { userId, role });
  }
  return tracker;
}
