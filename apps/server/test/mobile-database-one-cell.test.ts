import type { DatabaseProperty, MobileDatabaseCursor, MobileDatabaseFrame, PropertyConfig, PropertyType } from "@nibloft/shared";
import { mobileDatabaseRows } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as projection from "../src/mobile/database/projection.js";
import { beginHistoryRetentionReview } from "../src/history-retention.js";
import { expireCoverDrafts } from "../src/mobile/assets/covers.js";
import { patchPolicy, workspaceScope } from "../src/policy.js";
import { cleanRowChanges } from "../src/row-change-log.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { applyPage, collect, deviceDatabase, responsePage } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { makeTracker, type Tracker } from "./tracker.js";

/**
 * After an edit a device is sent what changed, and the server reads only those rows of the database and the people in them
 * (`delta.ts`). Here a tracker is changed through the browser's routes, in every way a row can change, and what a device then
 * has is compared with a copy made anew, value by value. Which way the server took is checked too, by the edit.
 */

// Longer limits: each step compares whole copies.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const ok = (response: LightMyRequestResponse) => {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
type Selector = Record<string, string>;
type Copy = { frames: Map<string, MobileDatabaseFrame>; cursor: MobileDatabaseCursor };
type Way = "slice" | "full" | "slice, full" | "";

let app: FastifyInstance;
let owner: Client;
let members: Client[];
let ids: string[];
let tracker: Tracker;
let column: Record<string, string>;
let projectColumn: Record<string, string>;
let host: string;
let clock: number;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clock = +new Date("2026-03-08T06:30:01Z");
  vi.setSystemTime(clock);
  app = await makeApp();
  owner = await setupAdmin(app);
  members = [];
  for (const name of ["Anna", "Ben"])
    members.push(await inviteUser(app, owner, { name, email: `${name}@example.test`.toLowerCase(), password: "member-password" }));
  tracker = await makeTracker(owner, { items: 40, projects: 3, sprints: 3, linked: 0.75, people: members });
  ids = await Promise.all([owner, ...members].map((client) => client.id()));
  const add = async (databaseId: string, name: string, type: PropertyType, config: PropertyConfig = {}) =>
    ok(await owner.post(`/api/databases/${databaseId}/properties`, { name, type, config })).property.id as string;
  const { items, projects } = tracker;
  column = { ...items.columns };
  for (const type of [
    "text",
    "currency",
    "percent",
    "checkbox",
    "url",
    "email",
    "phone",
    "created_by",
    "last_edited_by",
    "created_time",
    "last_edited_time",
  ] as const)
    column[type] = await add(items.id, type, type);
  column.reviewers = await add(items.id, "Reviewers", "person");
  column.names = await add(items.id, "Names", "formula", { expression: 'join(prop("Assignee"), ", ") + format(prop("Estimate"))' });
  const { children, Project, Assignee, Estimate } = column;
  column.effort = await add(items.id, "Effort of children", "rollup", { relationPropertyId: children, targetPropertyId: Estimate, rollupFunction: "sum" });
  column.theirs = await add(items.id, "People of children", "rollup", {
    relationPropertyId: children,
    targetPropertyId: Assignee,
    rollupFunction: "show_original",
  });
  column.lead = await add(items.id, "Lead of the project", "rollup", {
    relationPropertyId: Project,
    targetPropertyId: projects.columns.Lead,
    rollupFunction: "show_original",
  });
  column.title = (ok(await owner.get(`/api/databases/${items.id}/properties`)).properties as DatabaseProperty[]).find(({ type }) => type === "title")!.id;
  // Each project counts its items for itself, so an item that changes its project gets another key.
  ok(await owner.put(`/api/databases/${items.id}/properties/${Project}/meaning`, { single: true }));
  ok(
    await owner.put(`/api/databases/${items.id}/properties/${column.ID}/meaning`, {
      numberBy: { relationPropertyId: Project, keyPropertyId: projects.columns.Key },
    }),
  );
  projectColumn = { ...projects.columns };
  projectColumn.theirs = await add(projects.id, "People", "rollup", {
    relationPropertyId: projects.columns["Work items"],
    targetPropertyId: Assignee,
    rollupFunction: "show_original",
  });
  host = await owner.createPage(tracker.workspaceId, "Host");
  ok(await owner.post(`/api/databases/${items.id}/views?${new URLSearchParams({ pageId: host, blockId: "block" })}`, { name: "Linked", type: "table" }));
});
afterEach(async () => {
  usePartialDatabases(false);
  vi.restoreAllMocks();
  vi.useRealTimers();
  await app.close();
  app.db.$client.close();
});

const plain = (frames: Map<string, MobileDatabaseFrame>) => Object.fromEntries([...frames].sort(([a], [b]) => (a < b ? -1 : 1)));
const namesIn = (frames: Map<string, MobileDatabaseFrame>) =>
  Object.fromEntries([...frames.values()].flatMap((frame) => (frame.type === "person" ? [[frame.id, frame.name]] : [])));

/** A device that follows a selection, and a second one of the same person that always takes a new copy. */
async function followed(client: Client, selector: Selector) {
  const device = async () => deviceDatabase(app, bearer((await signInDevice(new Client(app), client)).access_token));
  const [read, fresh] = [await device(), await device()];
  const start = await collect(read, selector);
  const copy: Copy = { frames: start.frames, cursor: start.page.cursor };
  const project = vi.spyOn(projection, "projectDatabase");
  return {
    copy,
    /** Brings the copy up to date, and says which way the server took. `twice`: the first answer is lost. */
    async update({ limit, twice }: { limit?: string; twice?: boolean } = {}): Promise<Way> {
      vi.setSystemTime((clock += 5_000));
      project.mockClear();
      const asked = { ...selector, ...(limit && { limit }) };
      if (twice) responsePage(await read("changes", asked, copy.cursor));
      let page = responsePage(await read("changes", asked, copy.cursor));
      const way = project.mock.calls.map((call) => (call[6] ? "slice" : "full")).join(", ") as Way;
      for (;;) {
        if (page.replace) copy.frames.clear();
        applyPage(copy.frames, page);
        copy.cursor = page.cursor;
        if (!page.more) break;
        page = responsePage(await read("changes", asked, copy.cursor));
      }
      return way;
    },
    async sameAsNew(what: string) {
      const { frames } = await collect(fresh, selector);
      expect(plain(copy.frames), what).toEqual(plain(frames));
      if (!selector.rowId) expect(mobileDatabaseRows(copy.frames.values()).length).toBe([...frames.values()].filter(({ type }) => type === "row").length);
    },
  };
}

const items = () => `/api/databases/${tracker.items.id}/rows`;
const edit = async (row: string, values: Record<string, unknown>, client = owner) => ok(await client.patch(`${items()}/${row}`, { values }));

const upload = async (row: string, name: string) => {
  const body = `--b\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n${name}\r\n--b--\r\n`;
  return ok(await owner.post(`/api/pages/${row}/attachments`, Buffer.from(body), { "content-type": "multipart/form-data; boundary=b" })).attachment
    .id as string;
};
/** Gives the items a layout with these sections, and columns that show under a condition. */
async function arrange(kinds: string[], properties: Record<string, { propertyId: string; isAnyOf: string[] }> = {}) {
  const main = kinds.map((kind) => ({ id: kind, kind, title: "", folded: false }));
  const layouts = [{ id: "l", name: "L", tabs: [{ id: "t", name: "", main, side: [] }] }];
  const baseVersion = ok(await owner.get(`/api/databases/${tracker.items.id}`)).presentation.version;
  ok(await owner.put(`/api/databases/${tracker.items.id}/presentation`, { baseVersion, document: { format: 1, layouts, properties } }));
}
const addColumn = async (databaseId: string, name: string, type: PropertyType, config: PropertyConfig = {}) =>
  ok(await owner.post(`/api/databases/${databaseId}/properties`, { name, type, config })).property.id as string;
/** An option of a new column that is offered only where this column has one of these. */
const offeredFor = (propertyId: string, isAnyOf: string[]) =>
  addColumn(tracker.items.id, "Area", "select", { options: [{ id: "x", name: "Only there", color: "gray", when: { propertyId, isAnyOf } }] });

it("sends every kind of edit so that the copy is what a new one is, the short way for a cell of any kind", async () => {
  const { rows } = tracker.items;
  const [anna, ben] = [ids[1]!, ids[2]!];
  // The last ones have a parent, a project and a sprint; the first four are parents.
  const [item, other] = [rows[30]!, rows[33]!];
  const cell = (name: string, value: unknown): [string, Way, () => Promise<unknown>] => [
    `${name}: ${JSON.stringify(value)}`,
    "slice",
    () => edit(item, { [column[name]!]: value }),
  ];
  let added = "";
  const steps: [string, Way, () => Promise<unknown>][] = [
    cell("title", "Another title"),
    cell("text", "A text"),
    cell("text", null),
    cell("Estimate", 99),
    cell("Estimate", null),
    cell("currency", 12.5),
    cell("percent", 40),
    cell("checkbox", true),
    cell("url", "https://example.test/"),
    cell("email", "a@example.test"),
    cell("phone", "+36 1 234"),
    cell("Status", "review"),
    cell("Type", "bug"),
    cell("Priority", null),
    cell("Labels", ["api", "web"]),
    cell("Labels", []),
    cell("Due", { start: "2030-02-01", end: "2030-02-03" }),
    cell("Assignee", [anna]),
    cell("Assignee", [ben]),
    cell("reviewers", [anna, ben]),
    cell("reviewers", null),
    cell("Assignee", null),
    ["an edit by another person", "slice", () => edit(item, { [column.Estimate!]: 3 }, members[0])],
    ["a cell of a parent, which its children link to", "slice", () => edit(rows[1]!, { [column.Assignee!]: [ben] })],
    [
      "two edits in one step",
      "slice",
      async () => {
        await edit(item, { [column.Assignee!]: [ben] });
        await edit(other, { [column.Assignee!]: [anna], [column.Estimate!]: 5 }, members[1]);
      },
    ],
    ["another project, and with it another key", "slice", () => edit(item, { [column.Project!]: [tracker.projects.rows[2]] })],
    ["another sprint, from the side of the sprint", "slice", () => patchOf(tracker.sprints, 0, { "Work items": [rows[8], item] })],
    ["the lead of a project, whom rollups show", "slice", () => patchOf(tracker.projects, 2, { Lead: [anna] })],
    ["no lead", "slice", () => patchOf(tracker.projects, 2, { Lead: [] })],
    ["blocked by one row that others link to already", "slice", () => edit(item, { [column.blockedBy!]: [rows[1]] })],
    ["a new item", "slice", async () => (added = ok(await owner.post(items(), { title: "New", values: { [column.Assignee!]: [ben] } })).row.id)],
    ["its first link", "slice", () => edit(added, { [column.Project!]: [tracker.projects.rows[0]] })],
    ["a place of its own in the order", "slice", async () => ok(await owner.post(`${items()}/${added}/move`, { before: rows[2] }))],
    ["to the trash", "slice", async () => ok(await owner.post(`${items()}/delete`, { ids: [added] }))],
    ["back from the trash", "slice", async () => ok(await owner.post(`/api/pages/${added}/restore`, {}))],
    ["a row template, which no device has", "full", async () => ok(await owner.post(`/api/databases/${tracker.items.id}/templates`, {}))],
    // As an older version of the app let a row become one, and one a row.
    ["the item becomes a template", "slice", async () => app.db.$client.prepare("UPDATE pages SET template = 1 WHERE id = ?").run(added)],
    ["and a row again", "slice", async () => app.db.$client.prepare("UPDATE pages SET template = 0 WHERE id = ?").run(added)],
    // The related row comes with the first link to it, or goes with the last.
    ["a link to a row that no other links to", "slice, full", () => edit(added, { [column.blockedBy!]: [other] })],
    ["to the trash for a parent of others", "slice, full", async () => ok(await owner.post(`${items()}/delete`, { ids: [rows[1]] }))],
    ["a new name for a person", "full", async () => ok(await members[1]!.patch("/api/auth/me", { name: "Benedikt" }))],
    ["a new column", "full", async () => ok(await owner.post(`/api/databases/${tracker.items.id}/properties`, { name: "More", type: "text" }))],
  ];
  async function patchOf(database: Tracker["projects"], at: number, values: Record<string, unknown>) {
    const byId = Object.fromEntries(Object.entries(values).map(([name, value]) => [database.columns[name]!, value]));
    ok(await owner.patch(`/api/databases/${database.id}/rows/${database.rows[at]}`, { values: byId }));
  }
  const device = await followed(owner, { databaseId: tracker.items.id });
  const taken: string[] = [];
  const expected: string[] = [];
  for (const [what, way, change] of steps) {
    await change();
    taken.push(`${what}: ${await device.update()}`);
    expected.push(`${what}: ${way}`);
    await device.sameAsNew(what);
  }
  expect(taken).toEqual(expected);
  expect(Object.values(namesIn(device.copy.frames))).toContain("Benedikt");
});

it("tells of a row's files the short way, also of one that was kept for a cover, and of those that a layout brings by comparing the whole copy", async () => {
  const [row, other] = tracker.items.rows as [string, string];
  const show = (...kinds: string[]) => arrange(kinds);
  const device = await followed(owner, { databaseId: tracker.items.id });
  const stamp = () => (device.copy.frames.get(JSON.stringify(["row", row])) as { files?: string }).files;
  const seen = [stamp()];
  async function step(what: string, way: Way, change: () => unknown, differs = true) {
    await change();
    expect(await device.update(), what).toBe(way);
    await device.sameAsNew(what);
    if (differs) expect(seen.at(-1), what).not.toBe(stamp());
    else expect(seen.at(-1), what).toBe(stamp());
    seen.push(stamp());
  }
  let file = "";
  await step("a file that no layout shows", "slice", async () => (file = await upload(row, "one.txt")), false);
  await step("a layout with files", "full", () => show("text", "files"));
  await step("a new name", "slice", async () => ok(await owner.patch(`/api/pages/${row}/attachments/${file}`, { filename: "two.txt" })));
  await step("locked", "slice", async () => ok(await owner.patch(`/api/pages/${row}`, { locked: true })));
  await step("unlocked", "slice", async () => ok(await owner.patch(`/api/pages/${row}`, { locked: false })));
  // Chosen as a cover on an iPad and forgotten there, but the text of the row has it.
  await step(
    "a draft of a cover",
    "slice",
    async () => {
      const draft = await upload(row, "cover.png");
      app.db.$client.prepare("INSERT INTO mobile_cover_drafts (attachment_id, session_id, expires_at) VALUES (?, 'gone', 1)").run(draft);
      ok(await owner.put(`/api/pages/${row}/content`, { markdown: `![](/api/attachments/${draft})` }));
    },
    false,
  );
  await step("no draft any more", "slice", async () => {
    await expireCoverDrafts(app);
    expect(app.db.$client.prepare("SELECT count(*) FROM mobile_cover_drafts").pluck().get()).toBe(0);
    await edit(other, { [column.Estimate!]: 41 });
  });
  await step("deleted", "slice", async () => ok(await owner.delete(`/api/pages/${row}/attachments/${file}`)));
  await step("a layout without files", "full", () => show("text"));
  expect(stamp()).toBeUndefined();
});

it("tells of all files that come back while old history is deleted, also when a device asks between two parts", async () => {
  const [row, other] = tracker.items.rows as [string, string];
  const sqlite = app.db.$client;
  const contract = await addColumn(tracker.items.id, "Contract", "file");
  await arrange(["text", "files"]);
  // More lines than one part has, then those that name the file.
  const line = sqlite.prepare(
    `INSERT INTO row_changes (at, operation, kind, source, depth, database_id, row_id, cells) VALUES (?, randomblob(16), 1, 1, 0, ?, ?, '{}')`,
  );
  for (let i = 0; i < 1_000; i++) line.run(clock, tracker.items.id, other);
  const file = await upload(row, "former.txt");
  await edit(row, { [contract]: [{ id: file, name: "former.txt" }] });
  await edit(row, { [contract]: null });
  sqlite.prepare("UPDATE row_changes SET at = at - 40 * 86400000").run();
  patchPolicy(app.db, workspaceScope(app.db, tracker.workspaceId), 0, { limits: { historyDays: 30 } });
  const review = beginHistoryRetentionReview(app.db, tracker.workspaceId, ids[0]!, { graceDays: 7 });
  if (review.status !== "configured") throw new Error(review.status);

  const device = await followed(owner, { databaseId: tracker.items.id });
  const stamp = () => (device.copy.frames.get(JSON.stringify(["row", row])) as { files?: string }).files;
  expect(stamp()).toBeUndefined();
  const cleaning = cleanRowChanges(app.db, 7, review.eligibleAt);
  // The first part is deleted at once, and what follows here is before the second.
  const left = sqlite.prepare("SELECT count(*) FROM row_changes WHERE instr(cells, ?)").pluck();
  expect(left.get(file)).toBe(2);
  sqlite.prepare("UPDATE pages SET props = json_set(props, ?, 7) WHERE id = ?").run(`$."${column.Estimate}"`, other);
  const between = device.update();
  await Promise.all([between, cleaning]);
  expect(await between).toBe("full");
  expect(left.get(file)).toBe(0);
  await edit(other, { [column.Estimate!]: 41 });
  expect(await device.update()).toBe("full");
  await device.sameAsNew("all old lines are deleted");
  expect(stamp()).toBeDefined();
  await edit(other, { [column.Estimate!]: 42 });
  expect(await device.update()).toBe("slice");
});

it("tells of files that come back when nobody edits the database: after a clean-up of old history, and after a draft of a cover", async () => {
  const [row, other] = tracker.items.rows as [string, string];
  const contract = await addColumn(tracker.items.id, "Contract", "file");
  await arrange(["text", "files"]);
  const file = await upload(row, "former.txt");
  await edit(row, { [contract]: [{ id: file, name: "former.txt" }] });
  await edit(row, { [contract]: null });
  const draft = await upload(other, "cover.png");
  app.db.$client.prepare("INSERT INTO mobile_cover_drafts (attachment_id, session_id, expires_at) VALUES (?, 'gone', 1)").run(draft);
  ok(await owner.put(`/api/pages/${other}/content`, { markdown: `![](/api/attachments/${draft})` }));
  app.db.$client.prepare("UPDATE row_changes SET at = at - 40 * 86400000").run();
  patchPolicy(app.db, workspaceScope(app.db, tracker.workspaceId), 0, { limits: { historyDays: 30 } });
  const review = beginHistoryRetentionReview(app.db, tracker.workspaceId, ids[0]!, { graceDays: 7 });
  if (review.status !== "configured") throw new Error(review.status);

  const device = await followed(owner, { databaseId: tracker.items.id });
  const stamp = (id: string) => (device.copy.frames.get(JSON.stringify(["row", id])) as { files?: string }).files;
  expect([stamp(row), stamp(other)]).toEqual([undefined, undefined]);
  expect(await cleanRowChanges(app.db, 7, review.eligibleAt)).toBeGreaterThan(0);
  expect([await device.update(), await device.update()]).toEqual(["full", ""]);
  await device.sameAsNew("after the clean-up");
  expect(stamp(row)).toBeDefined();
  await expireCoverDrafts(app);
  expect([await device.update(), await device.update()]).toEqual(["slice", ""]);
  await device.sameAsNew("after the draft");
  expect(stamp(other)).toBeDefined();
  // Once for each draft.
  await expireCoverDrafts(app);
  expect(await device.update()).toBe("");
});

it("takes back what only a roll-up read when an item is taken out of one of two columns that link it to the same project", async () => {
  const { items, projects } = tracker;
  const [item, project] = [items.rows[0]!, projects.rows[0]!];
  const second = await addColumn(items.id, "Second project", "relation", { databaseId: projects.id });
  const budget = await addColumn(projects.id, "Budget", "number");
  await addColumn(items.id, "Second budget", "rollup", { relationPropertyId: second, targetPropertyId: budget, rollupFunction: "sum" });
  ok(await owner.patch(`/api/databases/${projects.id}/rows/${project}`, { values: { [budget]: 50 } }));
  await edit(item, { [column.Project!]: [project], [second]: [project] });
  const device = await followed(owner, { databaseId: items.id });
  await edit(item, { [second]: null });
  expect(await device.update()).toBe("slice, full");
  await device.sameAsNew("out of the second column");
});

it.each(["a condition of a layout", "an option", "a filter"])("sends a row again that only %s names, when it comes back from the trash", async (what) => {
  const { projects, sprints } = tracker;
  const [databaseId, link] = what === "a filter" ? [sprints.id, column.Sprint!] : [projects.id, column.Project!];
  const named = ok(await owner.post(`/api/databases/${databaseId}/rows`, { title: "Of no item" })).row.id as string;
  let selector: Selector = { databaseId: tracker.items.id };
  if (what === "a condition of a layout") await arrange(["text"], { [column.Start!]: { propertyId: link, isAnyOf: [named] } });
  else if (what === "an option") await offeredFor(link, [named]);
  else {
    // A placement without views of its own shows the first one of the database.
    const [view] = ok(await owner.get(`/api/databases/${tracker.items.id}`)).database.views;
    const config = { filters: [{ propertyId: link, operator: "contains", rowIds: [named] }] };
    ok(await owner.patch(`/api/databases/${tracker.items.id}/views/${view.id}`, { config }));
    selector = { ...selector, pageId: host, blockId: "another" };
  }
  const device = await followed(owner, selector);
  const has = () => device.copy.frames.has(JSON.stringify(["relatedRow", databaseId, named]));
  expect(has()).toBe(true);
  ok(await owner.post(`/api/databases/${databaseId}/rows/delete`, { ids: [named] }));
  await device.update();
  await device.sameAsNew("in the trash");
  ok(await owner.post(`/api/pages/${named}/restore`, {}));
  await device.update();
  await device.sameAsNew("back");
  expect(has()).toBe(true);
});

it("keeps the name of a person whom a condition names when no cell does any more", async () => {
  const newcomer = await inviteUser(app, owner, { name: "Rare Person", email: "rare@example.test", password: "member-password" });
  const id = await newcomer.id();
  ok(await owner.put(`/api/workspaces/${tracker.workspaceId}/members`, { userId: id, role: "editor" }));
  await offeredFor(column.Assignee!, [id]);
  const device = await followed(owner, { databaseId: tracker.items.id });
  for (const people of [[id], []]) {
    await edit(tracker.items.rows[5]!, { [column.reviewers!]: people });
    expect(await device.update()).toBe("slice");
    await device.sameAsNew(`${people.length} cells`);
    expect(namesIn(device.copy.frames)[id]).toBe("Rare Person");
  }
});

it("reads nothing when nothing changed, also after a short answer that needed less than all databases", async () => {
  // Items link to projects, projects to portfolios.
  const portfolios = ok(await owner.post("/api/databases", { workspaceId: tracker.workspaceId, title: "Portfolios" })).database.id as string;
  const budget = await addColumn(portfolios, "Budget", "number");
  const portfolio = ok(await owner.post(`/api/databases/${portfolios}/rows`, { title: "One" })).row.id as string;
  const link = await addColumn(tracker.projects.id, "Portfolio", "relation", { databaseId: portfolios });
  ok(await owner.patch(`/api/databases/${tracker.projects.id}/rows/${tracker.projects.rows[0]}`, { values: { [link]: [portfolio] } }));
  await addColumn(tracker.projects.id, "Budgets", "rollup", { relationPropertyId: link, targetPropertyId: budget, rollupFunction: "sum" });
  await addColumn(tracker.items.id, "Budget", "formula", { expression: 'sum(map(prop("Project"), current.prop("Budgets")))' });
  const device = await followed(owner, { databaseId: tracker.items.id });
  const watched = () => {
    const saved = app.db.$client.prepare("SELECT payload FROM mobile_database_checkpoints ORDER BY rowid").pluck().all() as string[];
    return new Set(saved.map((payload) => Object.keys(JSON.parse(payload).revisions.dependencies).length));
  };
  const all = watched();
  let alone = "";
  const steps: [string, () => Promise<unknown>][] = [
    ["a portfolio", async () => ok(await owner.patch(`/api/databases/${portfolios}/rows/${portfolio}`, { values: { [budget]: 9 } }))],
    ["an item without links", async () => (alone = ok(await owner.post(items(), { title: "Alone" })).row.id)],
    ["its cell", () => edit(alone, { [column.Estimate!]: 4 })],
  ];
  for (const [what, change] of steps) {
    await change();
    await device.update();
    expect(await device.update(), `nothing after ${what}`).toBe("");
    expect(watched(), what).toEqual(all);
    await device.sameAsNew(what);
  }
});

it("moves an item with blockers and children to another project the short way", async () => {
  const { rows } = tracker.items;
  // Of some items only, and of the blockers that others have too.
  const { properties } = ok(await owner.get(`/api/databases/${tracker.items.id}/properties`)) as { properties: DatabaseProperty[] };
  const blockedBy = properties.find(({ id }) => id === column.blockedBy)!.name;
  column.waits = await addColumn(tracker.items.id, "Waits for", "formula", {
    expression: `if(prop("Estimate") > 5, join(map(prop("${blockedBy}"), format(current.prop("Estimate"))), ","), "")`,
  });
  await edit(rows[1]!, { [column.blockedBy!]: [rows[4], rows[5]], [column.Estimate!]: 9 });
  await edit(rows[20]!, { [column.blockedBy!]: [rows[4]], [column.Estimate!]: 9 });
  const device = await followed(owner, { databaseId: tracker.items.id });
  const ways: Way[] = [];
  for (const project of [0, 1, 2]) {
    await edit(rows[1]!, { [column.Project!]: [tracker.projects.rows[project]] });
    ways.push(await device.update());
    await device.sameAsNew(`project ${project}`);
  }
  // One of them is where it was.
  expect(ways.filter((way) => way !== "slice" && way !== "")).toEqual([]);
  // It no longer reads its blockers, and then the other one doesn't either.
  for (const row of [rows[1]!, rows[20]!]) {
    await edit(row, { [column.Estimate!]: 1 });
    await device.update();
    await device.sameAsNew("reads less");
  }
});

it("sends somebody who has one row of the database its buttons without what they do, and no more after an edit or a changed button", async () => {
  const address = "https://example.test/address";
  const button = (label: string, steps = [{ type: "open", url: address }]) => ({ button: { label, color: "blue", steps, form: null } }) as PropertyConfig;
  const go = await addColumn(tracker.items.id, "Go", "button", button("Go"));
  const row = tracker.items.rows[7]!;
  const guest = await inviteUser(app, owner, { name: "Guest", email: "guest@example.test", password: "member-password" });
  app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(await guest.id());
  ok(await owner.put(`/api/pages/${row}/shares`, { userId: await guest.id(), role: "editor" }));
  const [theirs, whole] = [await followed(guest, { databaseId: tracker.items.id, rowId: row }), await followed(owner, { databaseId: tracker.items.id })];
  const sent = (copy: Copy) => {
    const schema = [...copy.frames.values()].find((frame) => frame.type === "schema");
    return schema?.properties.find(({ id }) => id === go)?.config.button;
  };
  const steps: [string, () => Promise<unknown>][] = [
    ["a cell", () => edit(row, { [column.Estimate!]: 4 })],
    ["another row", () => edit(tracker.items.rows[8]!, { [column.Estimate!]: 4 })],
    ["another name", async () => ok(await owner.patch(`/api/databases/${tracker.items.id}/properties/${go}`, { config: button("Start") }))],
    ["no steps", async () => ok(await owner.patch(`/api/databases/${tracker.items.id}/properties/${go}`, { config: button("Start", []) }))],
  ];
  for (const [what, change] of steps) {
    await change();
    await theirs.update();
    await theirs.sameAsNew(what);
    expect(JSON.stringify([...theirs.copy.frames.values()]), what).not.toContain(address);
    expect(sent(theirs.copy), what).toMatchObject({ steps: [], runs: what !== "no steps" });
    await whole.update();
    await whole.sameAsNew(what);
    expect(sent(whole.copy)?.steps, what).toHaveLength(what === "no steps" ? 0 : 1);
  }
});

it("shows a renamed person in rows that didn't change, also to a device that was away for many changes", async () => {
  const [, anna, ben] = ids as [string, string, string];
  const { rows } = tracker.items;
  await edit(rows[5]!, { [column.Assignee!]: [anna] });
  const [device, away] = [await followed(owner, { databaseId: tracker.items.id }), await followed(members[1]!, { databaseId: tracker.items.id })];
  ok(await members[0]!.patch("/api/auth/me", { name: "Anne" }));
  expect(await device.update()).toBe("full");
  await device.sameAsNew("renamed");
  const cellOf = (row: string, name: string) => {
    const frame = device.copy.frames.get(JSON.stringify(["row", row]));
    return frame?.type === "row" ? frame.computed[column[name]!]?.value : undefined;
  };
  expect(namesIn(device.copy.frames)[anna]).toBe("Anne");
  expect(cellOf(rows[5]!, "names")).toMatchObject({ kind: "text", value: expect.stringMatching(/^Anne/) });
  // Another person's name changes along with a row, and then an edit alone.
  ok(await members[1]!.patch("/api/auth/me", { name: "Benedikt" }));
  await edit(rows[6]!, { [column.Assignee!]: [ben] });
  expect(await device.update()).toBe("full");
  await edit(rows[6]!, { [column.Assignee!]: [anna] });
  expect(await device.update()).toBe("slice");
  await device.sameAsNew("edited after a new name");
  // The one that was away gets all of it at once, in small pages, and its first answer is lost.
  await away.update({ limit: "2", twice: true });
  await away.sameAsNew("away");
  expect(Object.values(namesIn(away.copy.frames))).toEqual(expect.arrayContaining(["Anne", "Benedikt"]));
});

it("takes a person out of the copy with the last cell that names them, and tells nobody else of them", async () => {
  const outsider = await inviteUser(app, owner, { name: "Outsider", email: "outsider@example.test", password: "member-password" });
  const id = await outsider.id();
  const [device, theirs, projects] = [
    await followed(owner, { databaseId: tracker.items.id }),
    await followed(members[0]!, { databaseId: tracker.items.id }),
    await followed(members[0]!, { databaseId: tracker.projects.id }),
  ];
  for (const { copy } of [device, theirs, projects]) expect(namesIn(copy.frames)[id]).toBeUndefined();
  const { rows } = tracker.items;
  ok(await owner.put(`/api/workspaces/${tracker.workspaceId}/members`, { userId: id, role: "editor" }));
  const everywhere = async (what: string, way: Way) => {
    for (const { update, sameAsNew } of [device, theirs, projects]) {
      expect(await update(), what).toBe(way);
      await sameAsNew(what);
    }
  };
  await edit(rows[20]!, { [column.reviewers!]: [id] });
  expect(await device.update()).toBe("slice");
  expect(namesIn(device.copy.frames)[id]).toBe("Outsider");
  // In a column that the projects' rollup doesn't show: their copy doesn't name the person.
  expect(await projects.update()).toBe("slice");
  expect(namesIn(projects.copy.frames)[id]).toBeUndefined();
  await edit(rows[21]!, { [column.Assignee!]: [id] });
  for (const { update, copy } of [theirs, projects]) {
    await update();
    expect(namesIn(copy.frames)[id]).toBe("Outsider");
  }
  await device.update();
  // Somebody who left the space stays in the cells that name them, as in the browser, and goes with the last of these.
  ok(await owner.delete(`/api/workspaces/${tracker.workspaceId}/members/${id}`));
  await edit(rows[21]!, { [column.Assignee!]: [] });
  await everywhere("one of two cells", "slice");
  expect(namesIn(device.copy.frames)[id]).toBe("Outsider");
  expect(namesIn(projects.copy.frames)[id]).toBeUndefined();
  await edit(rows[20]!, { [column.reviewers!]: null });
  await everywhere("the last cell", "slice");
  for (const { copy } of [device, theirs, projects]) expect(JSON.stringify([...copy.frames.values()])).not.toContain(id);
});

it.each([
  { partial: false, seed: 3 },
  { partial: false, seed: 58 },
  { partial: true, seed: 11 },
])("matches a new copy after random edits, by whoever makes them and whoever reads them: %j", async ({ partial, seed }) => {
  let state = seed;
  const next = (max: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return (state >>> 8) % max;
  };
  const pick = <T>(from: readonly T[]) => from[next(from.length)]!;
  const some = <T>(from: readonly T[], most: number) => [...new Set(Array.from({ length: next(most + 1) }, () => pick(from)))];
  const { rows } = tracker.items;
  const guest = await inviteUser(app, owner, { name: "Guest", email: "guest@example.test", password: "member-password" });
  if (partial) await edit(rows[30]!, { [column.Project!]: [tracker.projects.rows[0]] });
  // Two projects of three, and with the switch on their items: whoever has them reads a part of the database.
  if (partial) {
    const { setAccessColumn } = await import("../src/access-columns.js");
    usePartialDatabases();
    const by = ids[0]!;
    app.db.transaction((tx) => setAccessColumn(tx, by, tracker.items.id, column.Project!));
    for (const id of tracker.projects.rows.slice(0, 2)) ok(await owner.put(`/api/pages/${id}/shares`, { userId: await guest.id(), role: "editor" }));
    ok(await owner.put(`/api/pages/${tracker.sprints.id}/shares`, { userId: await guest.id(), role: "viewer" }));
  }
  const list = { databaseId: tracker.items.id };
  const devices = [
    await followed(owner, list),
    await followed(owner, { ...list, pageId: host, blockId: "block" }),
    await followed(members[0]!, { databaseId: tracker.projects.id }),
    ...(partial ? [await followed(guest, { databaseId: tracker.sprints.id }), await followed(guest, { ...list, rowId: rows[30]! })] : []),
  ];
  const values: (() => Record<string, unknown>)[] = [
    () => ({ [column.Assignee!]: some(ids, 2) }),
    () => ({ [column.reviewers!]: some(ids, 2) }),
    () => ({ [column.Estimate!]: next(20) }),
    () => ({ [column.title!]: `Title ${next(9)}` }),
    () => ({ [column.Status!]: pick(["todo", "doing", "done"]) }),
    () => ({ [column.Sprint!]: some(tracker.sprints.rows, 1) }),
    () => ({ [column.Project!]: some(tracker.projects.rows, 1) }),
    () => ({ [column.blockedBy!]: some(rows.slice(0, 6), 2) }),
    () => ({ [column.Assignee!]: null, [column.reviewers!]: null }),
  ];
  const trash: string[] = [];
  let names = 0;
  const changes: (() => Promise<unknown>)[] = [
    async () => {
      const row = pick(rows);
      if (!trash.includes(row)) await edit(row, pick(values)(), pick([owner, ...members]));
    },
    async () => {
      const row = pick(rows.slice(10, 29));
      if (trash.includes(row)) return;
      trash.push(row);
      ok(await owner.post(`${items()}/delete`, { ids: [row] }));
    },
    async () => {
      const row = trash.shift();
      if (row) ok(await owner.post(`/api/pages/${row}/restore`, {}));
    },
    async () => ok(await owner.post(items(), { title: "Added", values: pick(values)() })),
    async () =>
      ok(await owner.patch(`/api/databases/${tracker.projects.id}/rows/${pick(tracker.projects.rows)}`, { values: { [projectColumn.Lead!]: some(ids, 1) } })),
    async () => ok(await members[1]!.patch("/api/auth/me", { name: `Ben ${names++}` })),
  ];
  const ways: Record<string, number> = {};
  for (let step = 0; step < 36; step++) {
    // Cells most of the time, and one to three changes between two answers.
    for (let i = 0; i <= next(3); i++) await pick([changes[0]!, changes[0]!, changes[0]!, ...changes])();
    for (const [at, device] of devices.entries()) {
      // Each is away at times.
      if (next(3) === 0) continue;
      const way = await device.update({ limit: pick(["3", "500"]), twice: next(5) === 0 });
      ways[way] = (ways[way] ?? 0) + 1;
      if (step % 4 === 3) await device.sameAsNew(`step ${step}, device ${at}`);
    }
  }
  for (const [at, device] of devices.entries()) {
    await device.update();
    await device.sameAsNew(`the end, device ${at}`);
  }
  expect(ways.slice).toBeGreaterThan(10);
});
