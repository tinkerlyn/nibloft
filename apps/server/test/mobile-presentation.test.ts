import { randomBytes, randomUUID } from "node:crypto";
import { mobileCommandResultsSchema, mobileCommandRevisionSchema, type DatabaseData, type MobileDatabaseFrame, type ViewConfig } from "@nibloft/shared";
import type { PresentationDocument, PresentationState } from "@nibloft/shared/presentation";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { databasePresentations, databaseViews } from "../src/db/schema.js";
import { MAX_ROWS } from "../src/mobile/database/limits.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { collect, deviceDatabase, responsePage } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const PATH = "/api/mobile/v1/commands";
let app: FastifyInstance;
let owner: Client;
let member: Client;
let anon: Client;
let headers: Record<string, string>;
let partial: Record<string, string>;
let incarnation: string;
let made: Awaited<ReturnType<typeof arrange>>;

const ok = (response: LightMyRequestResponse) => {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
const device = async (client: Client) => bearer((await signInDevice(anon, client)).access_token);
function commandId() {
  const clock = Date.now().toString(16).padStart(12, "0");
  const entropy = randomBytes(9).toString("hex");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7${entropy.slice(0, 3)}-8${entropy.slice(3, 6)}-${entropy.slice(6)}`;
}

/** Items of two projects, one of which `member` can read, as well as one item. */
async function arrange() {
  const workspaceId = (await owner.post("/api/workspaces", { name: "Team" })).json().workspace.id as string;
  const create = async (title: string) => ok(await owner.post("/api/databases", { workspaceId, parentId: null, title })).database as DatabaseData;
  const row = async (db: DatabaseData, title: string, values = {}) =>
    ok(await owner.post(`/api/databases/${db.id}/rows`, { values: { [db.properties[0]!.id]: title, ...values } })).row.id as string;
  const projects = await create("Projects");
  const db = await create("Items");
  const property = async (name: string, type: string, config = {}) =>
    ok(await owner.post(`/api/databases/${db.id}/properties`, { name, type, config })).property.id as string;
  const [open, secret] = [await row(projects, "Open"), await row(projects, "Secret")];
  const project = await property("Project", "relation", { databaseId: projects.id });
  const note = await property("Note", "text");
  const item = await row(db, "Item", { [project]: [open] });
  for (const id of [item, open]) ok(await owner.put(`/api/pages/${id}/shares`, { userId: await member.id(), role: "editor" }));
  return { workspaceId, db: db.id, view: db.views[0]!.id, open, secret, project, note, item };
}

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  anon = new Client(app);
  member = await inviteUser(app, owner, { name: "Member", email: "member@example.test", password: "member-password" });
  made = await arrange();
  [headers, partial] = [await device(owner), await device(member)];
  incarnation = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, headers)).watermark.incarnation;
});
afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

const shownFor = (...projects: string[]): PresentationDocument => ({
  format: 1,
  layouts: [],
  properties: { [made.note]: { propertyId: made.project, isAnyOf: projects } },
});
const named = (name: string): PresentationDocument => ({
  format: 1,
  layouts: [{ id: "l", name, tabs: [{ id: "t", name: "", main: [], side: [] }] }],
  properties: {},
});
const saved = async (): Promise<PresentationState> => ok(await owner.get(`/api/databases/${made.db}/presentation`));
const browser = (baseVersion: number, document: PresentationDocument | null) => owner.put(`/api/databases/${made.db}/presentation`, { baseVersion, document });
const frameOf = (frames: Map<string, MobileDatabaseFrame>) => frames.get("presentation");
const send = async (commands: unknown[], auth = headers) =>
  mobileCommandResultsSchema.parse(ok(await anon.post(PATH, { incarnation, commands }, auth))).outcomes;
const revision = (auth = headers, id = made.db) =>
  anon.request("GET", `${PATH}/revisions?${new URLSearchParams({ kind: "presentation", id })}`, undefined, auth);
const base = async () => mobileCommandRevisionSchema.parse(ok(await revision())).fields.presentation!;
const update = (document: PresentationDocument | null, presentation: string | { commandId: string }, databaseId = made.db) => ({
  id: commandId(),
  type: "presentation.update",
  payload: { databaseId, document },
  base: { presentation },
  dependsOn: typeof presentation === "string" ? [] : [presentation.commandId],
});

it("puts the document into every copy of the database, null when there is none, and sends it and the views it changes, and nothing else", async () => {
  const read = deviceDatabase(app, headers);
  const host = await owner.createPage(made.workspaceId, "Host");
  const placement = { databaseId: made.db, pageId: host, blockId: "block" };
  ok(await owner.post(`/api/databases/${made.db}/views?${new URLSearchParams({ pageId: host, blockId: "block" })}`, { name: "Linked", type: "table" }));
  for (const selector of [{ databaseId: made.db }, { databaseId: made.db, rowId: made.item }] as Record<string, string>[]) {
    expect(frameOf((await collect(read, selector)).frames)).toEqual({ type: "presentation", databaseId: made.db, version: 0, document: null });
  }
  const standard = { type: "presentation", databaseId: made.db, version: 0, document: null };
  expect(frameOf((await collect(read, placement)).frames)).toEqual(standard);
  const copy = await collect(read, { databaseId: made.db });
  const document = shownFor(made.open);
  ok(await browser(0, document));
  const { changes, cursor } = responsePage(await read("changes", { databaseId: made.db }, copy.page.cursor));
  /** The column with the condition stands in both views as hidden, and leaves them again. */
  const viewIn = (list: typeof changes) =>
    list.flatMap((change) => (change.op === "upsert" && change.frame.type === "view" ? [change.frame.view.config.columns] : []));
  const rest = (list: typeof changes) => list.filter((change) => change.op !== "upsert" || change.frame.type !== "view");
  expect(rest(changes)).toEqual([{ op: "upsert", key: "presentation", frame: { type: "presentation", databaseId: made.db, version: 1, document } }]);
  const hidden = { propertyId: made.note, hidden: true, auto: true };
  expect(viewIn(changes)).toEqual([[hidden], [hidden]]);
  ok(await browser(1, null));
  const back = responsePage(await read("changes", { databaseId: made.db }, cursor)).changes;
  expect(rest(back)).toEqual([{ op: "upsert", key: "presentation", frame: { type: "presentation", databaseId: made.db, version: 2, document: null } }]);
  expect(viewIn(back)).toEqual([[], []]);
});

it("sends the names of what conditions name: of the rows the person can read, and of the people they know", async () => {
  const stranger = await inviteUser(app, owner, { name: "Stranger", email: "stranger@example.test", password: "stranger-password" });
  const id = await stranger.id();
  const person = ok(await owner.post(`/api/databases/${made.db}/properties`, { name: "Lead", type: "person" })).property.id as string;
  ok(await owner.put(`/api/pages/${made.db}/shares`, { userId: id, role: "viewer" }));
  const document: PresentationDocument = {
    ...shownFor(made.open, made.secret),
    layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: [], side: [] }], when: { propertyId: person, isAnyOf: [id] } }],
  };
  ok(await browser(0, document));
  ok(await owner.delete(`/api/pages/${made.db}/shares/${id}`));
  ok(await owner.put(`/api/pages/${made.db}/shares`, { userId: await member.id(), role: "viewer" }));

  const titles = (frames: Map<string, MobileDatabaseFrame>) =>
    [...frames.values()].flatMap((frame) => (frame.type === "relatedRow" ? [frame.label.title] : [])).sort();
  const names = (frames: Map<string, MobileDatabaseFrame>) => [...frames.values()].flatMap((frame) => (frame.type === "person" ? [frame.name] : []));
  const read = deviceDatabase(app, headers);
  const whole = await collect(read, { databaseId: made.db });
  expect(titles(whole.frames)).toEqual(["Open", "Secret"]);
  expect(names(whole.frames)).toContain("Stranger");
  // The copy of one row evaluates its conditions by the ids.
  expect(titles((await collect(read, { databaseId: made.db, rowId: made.item })).frames)).toEqual(["Open"]);

  // They read all items, one of the projects, and don't know the person.
  const theirs = await collect(deviceDatabase(app, partial), { databaseId: made.db });
  expect(frameOf(theirs.frames)).toMatchObject({ document });
  expect(titles(theirs.frames)).not.toContain("Secret");
  expect(JSON.stringify([...theirs.frames.values()])).not.toContain("Stranger");

  // Only the condition names this project, no item is in it.
  ok(await owner.patch(`/api/pages/${made.secret}`, { title: "Renamed" }));
  const { changes } = responsePage(await read("changes", { databaseId: made.db }, whole.page.cursor));
  expect(changes.flatMap((change) => (change.op === "upsert" && change.frame.type === "relatedRow" ? [change.frame.label.title] : []))).toEqual(["Renamed"]);
});

it("goes without the names of what conditions name where they would make the copy too large, and has them when there is room", async () => {
  const { workspaceId } = made;
  const projects = ok(await owner.get(`/api/databases/${made.db}`)).database.properties.find((p: { id: string }) => p.id === made.project).config.databaseId;
  const insert = app.db.$client.prepare(
    "INSERT INTO pages (id, workspace_id, parent_id, kind, title, props, position, created_at, updated_at) VALUES (?, ?, ?, 'row', ?, '{}', ?, ?, ?)",
  );
  const date = Date.now();
  const linked = Array.from({ length: MAX_ROWS - 1 }, () => randomUUID());
  app.db.$client.transaction(() => linked.forEach((id, i) => insert.run(id, workspaceId, projects, `Project ${i}`, 100 + i, date, date)))();
  const link = (ids: string[]) => app.db.$client.prepare("UPDATE pages SET props = ? WHERE id = ?").run(JSON.stringify({ [made.project]: ids }), made.item);
  // As many linked rows as a copy may have, and a condition that names one more.
  link([made.open, ...linked]);
  const document = shownFor(made.secret);
  ok(await browser(0, document));
  const copy = async () => {
    const { frames } = await collect(deviceDatabase(app, headers), { databaseId: made.db });
    const related = [...frames.values()].flatMap((frame) => (frame.type === "relatedRow" ? [frame.raw.id] : []));
    return { document: (frameOf(frames) as { document: unknown }).document, count: related.length, named: related.includes(made.secret) };
  };
  expect(await copy()).toEqual({ document, count: MAX_ROWS, named: false });
  link(linked);
  expect(await copy()).toEqual({ document, count: MAX_ROWS, named: true });
});

it("gives somebody with one row their part, and nothing at all when a hidden part changes", async () => {
  const read = deviceDatabase(app, partial);
  const selector = { databaseId: made.db, rowId: made.item };
  expect((await read("projection", { databaseId: made.db })).statusCode).toBe(404);
  const first = await collect(read, selector);
  expect(frameOf(first.frames)).toEqual({ type: "presentation", databaseId: made.db, version: null, document: null });
  const forSecret = { ...named("Of the secret project").layouts[0]!, when: { propertyId: made.project, isAnyOf: [made.secret] } };
  ok(await browser(0, { ...shownFor(made.open), layouts: [forSecret] }));
  const seen = responsePage(await read("changes", selector, first.page.cursor));
  expect(seen.changes).toEqual([
    { op: "upsert", key: "presentation", frame: { type: "presentation", databaseId: made.db, version: null, document: shownFor(made.open) } },
  ]);
  ok(await browser(1, shownFor(made.open, made.secret)));
  const hidden = responsePage(await read("changes", selector, seen.cursor));
  expect(hidden.changes).toEqual([]);
  // A column that is only for a project they can't read leaves their copy. The row isn't sent: it never had the empty cell.
  ok(await browser(2, shownFor(made.secret)));
  const left = responsePage(await read("changes", selector, hidden.cursor));
  expect(left.changes.map(({ key }) => key).sort()).toEqual(["presentation", "schema"]);
  for (const id of [made.note, made.secret]) expect(JSON.stringify(left.changes)).not.toContain(id);
  ok(await browser(3, { ...shownFor(made.secret), layouts: [forSecret] }));
  expect(responsePage(await read("changes", selector, left.cursor)).changes).toEqual([]);
  ok(await browser(4, shownFor(made.open, made.secret)));
  // A project they get to read later is in their part from then on.
  ok(await owner.put(`/api/pages/${made.secret}/shares`, { userId: await member.id(), role: "viewer" }));
  const after = await collect(read, selector);
  expect(frameOf(after.frames)).toMatchObject({ version: null, document: shownFor(made.open, made.secret) });
});

it("saves a document from a device once, like the browser does", async () => {
  const { value, revision: signed } = await base();
  expect(value).toBe(0);
  const first = update(shownFor(made.open), signed);
  const [outcome] = await send([first]);
  expect(outcome).toMatchObject({ outcome: "applied", target: { id: made.db, fields: { presentation: { value: 1 } } } });
  expect(await send([first])).toEqual([outcome]);
  expect(await saved()).toEqual({ version: 1, document: shownFor(made.open) });
  expect(app.db.select().from(databasePresentations).get()).toMatchObject({ version: 1, changedBy: await owner.id() });
  // The receipt's revision is what the next one is based on.
  if (outcome?.outcome !== "applied") throw new Error();
  expect(await send([update(null, outcome.target.fields.presentation!.revision)])).toMatchObject([{ outcome: "applied" }]);
  expect(await saved()).toEqual({ version: 2, document: null });
});

it("leaves a column that a device showed or hid by hand as it is", async () => {
  const other = ok(await owner.post(`/api/databases/${made.db}/views`, { name: "Other", type: "table" })).view.id as string;
  ok(await browser(0, shownFor(made.open)));
  const columnsOf = (id: string) => (app.db.select().from(databaseViews).where(eq(databaseViews.id, id)).get()!.config as ViewConfig).columns;
  expect([made.view, other].map(columnsOf)).toEqual([
    [{ propertyId: made.note, hidden: true, auto: true }],
    [{ propertyId: made.note, hidden: true, auto: true }],
  ]);
  /** What the iPad's list of columns sends: all of them, with the one that was pressed. */
  const press = async (id: string, hidden: boolean) => {
    const query = new URLSearchParams({ kind: "view", id, databaseId: made.db });
    const { fields } = mobileCommandRevisionSchema.parse(ok(await anon.request("GET", `${PATH}/revisions?${query}`, undefined, headers)));
    const columns = [{ propertyId: made.project }, { propertyId: made.note, hidden, auto: true }];
    const base = { "config:columns": fields["config:columns"]!.revision };
    const command = { id: commandId(), type: "view.update", payload: { id, databaseId: made.db, config: { columns } }, base, dependsOn: [] };
    expect(await send([command])).toMatchObject([{ outcome: "applied" }]);
  };
  await press(made.view, false);
  await press(other, false);
  await press(other, true);
  const chosen = [
    [{ propertyId: made.project }, { propertyId: made.note, hidden: false }],
    [{ propertyId: made.project }, { propertyId: made.note, hidden: true }],
  ];
  expect([made.view, other].map(columnsOf)).toEqual(chosen);
  ok(await browser(1, shownFor(made.open, made.secret)));
  expect(await send([update(null, (await base()).revision)])).toMatchObject([{ outcome: "applied" }]);
  expect([made.view, other].map(columnsOf)).toEqual(chosen);
});

it("applies two changes made without a connection one after the other, in one batch or two", async () => {
  for (const separate of [false, true]) {
    const { version } = await saved();
    const first = update(named("first"), (await base()).revision);
    const second = update(named("second"), { commandId: first.id });
    const results = separate ? [...(await send([first])), ...(await send([second]))] : await send([first, second]);
    expect(results).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);
    expect(await saved()).toEqual({ version: version! + 2, document: named("second") });
  }
});

it("refuses a change based on another version, and what follows it, and keeps what is saved", async () => {
  const { revision: signed } = await base();
  ok(await browser(0, named("browser")));
  const first = update(named("device"), signed);
  expect(await send([first, update(named("device 2"), { commandId: first.id })])).toMatchObject([
    { outcome: "conflicted", current: { id: made.db, fields: { presentation: { value: 1 } } } },
    { outcome: "blocked", reason: "dependency_failed" },
  ]);
  expect(await saved()).toEqual({ version: 1, document: named("browser") });
  // Back to the same content is still another version.
  ok(await browser(1, null));
  expect(await send([update(named("device"), signed)])).toMatchObject([{ outcome: "conflicted" }]);
});

it("refuses what the browser's route refuses", async () => {
  const { revision: signed } = await base();
  const [unknown] = await send([update(shownFor(randomUUID()), signed)]);
  expect(unknown).toMatchObject({ outcome: "refused", reason: "validation" });
  const route = await browser(0, shownFor(randomUUID()));
  expect(unknown).toMatchObject({ message: route.json().message });
  const other = await arrange();
  expect(await send([update(null, signed, other.db)])).toMatchObject([{ outcome: "refused" }]);
  const malformed = { ...update(null, signed), payload: { databaseId: made.db, document: { ...named("x"), extra: 1 } } };
  expect((await anon.post(PATH, { incarnation, commands: [{ ...update(null, signed), base: {} }] }, headers)).statusCode).not.toBe(500);
  expect(await saved()).toEqual({ version: 0, document: null });
  // A section of properties without a list of them.
  const bare = { id: "bare", kind: "properties", title: "", folded: false };
  const listless = { format: 1, properties: {}, layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: [bare], side: [] }] }] };
  const without = { ...update(null, signed), payload: { databaseId: made.db, document: listless } };
  expect(await send([without])).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  // It is refused alone: what a device sends along with it is saved.
  expect(await send([malformed, update(named("x"), signed)])).toMatchObject([{ outcome: "refused", reason: "validation" }, { outcome: "applied" }]);

  ok(await owner.patch(`/api/pages/${made.db}`, { locked: true }));
  expect(await send([update(named("x"), signed)])).toMatchObject([{ outcome: "refused", reason: "locked" }]);
});

it("takes nothing from people who may not change the structure, and tells them nothing", async () => {
  const signed = (await base()).revision;
  ok(await browser(0, shownFor(made.secret)));
  const [real, invented] = [await revision(partial), await revision(partial, randomUUID())];
  expect([real.statusCode, real.body]).toEqual([404, invented.body]);
  const results = await send([update(null, signed), update(null, signed, randomUUID())], partial);
  expect(results.map(({ id: _, ...result }) => result)).toEqual([results[1], results[1]].map(({ id: _, ...result }: any) => result));
  expect(results[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(JSON.stringify(results)).not.toContain(made.secret);
  ok(await owner.put(`/api/pages/${made.db}/shares`, { userId: await member.id(), role: "viewer" }));
  expect((await revision(partial)).statusCode).toBeGreaterThanOrEqual(403);
  expect(await send([update(null, signed)], partial)).toMatchObject([{ outcome: "refused", reason: "no_permission" }]);
  expect((await saved()).version).toBe(1);
});
