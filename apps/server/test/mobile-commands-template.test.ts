// A row made on a device gets the default template its database has when the row arrives. What was written on the device since
// the row was made (`newRows` of the batch) wins over it.
import { randomUUID } from "node:crypto";
import { mobileCommandResultsSchema, ROW_TEXT, type CellValue } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { timeOrderedId } from "../src/audit.js";
import { readContent, writeInitialContent } from "../src/collab.js";
import { fileStore } from "../src/files.js";
import { HttpError } from "../src/http.js";
import { writeTemplateRow } from "../src/mobile/commands/row-template.js";
import { patchPolicy } from "../src/policy.js";
import { catalogMember } from "./fixtures/mobile-catalog.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const COMMANDS = "/api/mobile/v1/commands";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
type Command = { id: string; type: string; payload: Record<string, unknown>; base: Record<string, unknown>; dependsOn: string[] };
type Values = Record<string, CellValue>;

let app: FastifyInstance;
let browser: Client;
let anon: Client;
let auth: ReturnType<typeof bearer>;
let workspaceId: string;
let incarnation: string;
let items: string;

function ok(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}
const sql = (query: string, ...args: unknown[]) =>
  app.db.$client
    .prepare(query)
    .pluck()
    .get(...args);
const url = (rest: string, id = items) => `/api/databases/${id}${rest}`;
const database = async (title: string) => ok(await browser.post("/api/databases", { workspaceId, title })).database.id as string;
const column = async (name: string, type: string, config = {}, id = items) =>
  ok(await browser.post(url("/properties", id), { name, type, config })).property.id as string;
const row = (id: string) => {
  const { props, ...page } = app.db.$client.prepare("SELECT title, icon, cover, page_type, parent_id, template, props FROM pages WHERE id = ?").get(id) as {
    props: string;
  } & Record<string, unknown>;
  return { ...page, values: JSON.parse(props) as Values };
};
const text = (id: string) => JSON.stringify(readContent(app.collab, app.db, id));
const paragraph = (words: string) => ({ type: "paragraph", content: [{ type: "text", text: words }] });

/** The default template of a database, with its values, its text and what else its page has. */
async function template(
  values: Values,
  { title = "", words = "Steps to repeat", image, id = items }: { title?: string; words?: string; image?: string; id?: string } = {},
) {
  const made = ok(await browser.post(url("/templates", id))).template.id as string;
  ok(await browser.patch(url(`/rows/${made}`, id), { title, values }));
  writeInitialContent(app.db, made, { type: "doc", content: [paragraph(words), ...(image ? [{ type: "image", attrs: { src: image } }] : [])] });
  ok(await browser.put(url("/default-template", id), { templateId: made }));
  return made;
}

async function attach(pageId: string) {
  const id = randomUUID();
  await fileStore(app.config.dataDir).putBuffer(id, png, "image/png");
  app.db.$client
    .prepare("INSERT INTO attachments (id, page_id, filename, mime_type, size, created_by) VALUES (?, ?, 'plan.png', 'image/png', ?, ?)")
    .run(id, pageId, png.length, await browser.id());
  return id;
}
const attachments = (pageId: string) => app.db.$client.prepare("SELECT id FROM attachments WHERE page_id = ?").pluck().all(pageId) as string[];

const command = (type: string, payload: Command["payload"], base: Command["base"] = {}, dependsOn: string[] = []): Command => ({
  id: timeOrderedId(),
  type,
  payload,
  base,
  dependsOn,
});
/** As the iPad sends a new row: with an empty title, which nobody typed. */
const create = (payload: Record<string, unknown> = {}) =>
  command("row.create", { id: randomUUID(), databaseId: items, title: "", pageType: "document", values: {}, ...payload });
const after = (made: Command, type: string, fields: string[], payload: Record<string, unknown>) =>
  command(type, { id: made.payload.id, ...payload }, Object.fromEntries(fields.map((field) => [field, { commandId: made.id }])), [made.id]);
const cells = (made: Command, values: Record<string, unknown>) =>
  after(
    made,
    "row.setCells",
    Object.keys(values).map((id) => "p:" + id),
    { databaseId: made.payload.databaseId, values },
  );

const submit = (commands: Command[], newRows?: { id: unknown; written: string[] }[], headers = auth) =>
  anon.post(COMMANDS, { incarnation, commands, ...(newRows && { newRows }) }, headers);
const send = async (commands: Command[], newRows?: { id: unknown; written: string[] }[], headers = auth) =>
  mobileCommandResultsSchema.parse(ok(await submit(commands, newRows, headers))).outcomes;
/** Sends a new row with what was written on it since, as the iPad does, and gives the row's id. */
async function arrive(made: Command, later: Command[] = [], written: string[] = []) {
  const outcomes = await send([made, ...later], [{ id: made.payload.id, written }]);
  expect(outcomes, JSON.stringify(outcomes)).toMatchObject([made, ...later].map(({ id }) => ({ id, outcome: "applied" })));
  return made.payload.id as string;
}

beforeEach(async () => {
  app = await makeApp();
  browser = await setupAdmin(app);
  anon = new Client(app);
  workspaceId = await browser.personalWorkspace();
  auth = bearer((await signInDevice(anon, browser)).access_token);
  incarnation = sql("SELECT incarnation FROM sync_instance") as string;
  items = await database("Items");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

it("says so in discovery, and the contract version stays", async () => {
  const discovery = ok(await anon.get("/api/mobile/discovery"));
  expect(discovery.operations.commands.rowTemplates).toBe(true);
});

it("gives a new row the values, title and text of the default template, under the id it has", async () => {
  const [kind, note] = [await column("Kind", "text"), await column("Note", "text")];
  await template({ [kind]: "Bug", [note]: "From the template" }, { title: "New bug" });
  const made = create();
  const id = await arrive(made);
  expect(id).toBe(made.payload.id);
  expect(row(id)).toMatchObject({ title: "New bug", parent_id: items, template: 0, values: { [kind]: "Bug", [note]: "From the template" } });
  expect(text(id)).toContain("Steps to repeat");
});

it("takes the template the database has when the row arrives", async () => {
  const kind = await column("Kind", "text");
  await template({ [kind]: "Old" }, { words: "Old text" });
  const made = create();
  await template({ [kind]: "New" }, { words: "New text" });
  const id = await arrive(made);
  expect(row(id).values).toEqual({ [kind]: "New" });
  expect(text(id)).toContain("New text");
  ok(await browser.put(url("/default-template"), { templateId: null }));
  const blank = await arrive(create());
  expect(row(blank)).toMatchObject({ title: "", values: {} });
});

it("leaves every cell alone that was typed, emptied or preset on the device", async () => {
  const [typed, emptied, preset, untouched] = [
    await column("Typed", "text"),
    await column("Emptied", "text"),
    await column("Preset", "text"),
    await column("Untouched", "text"),
  ];
  await template({ [typed]: "T", [emptied]: "T", [preset]: "T", [untouched]: "T" });
  const made = create({ values: { [preset]: "From the view" } });
  const id = await arrive(made, [cells(made, { [typed]: "Mine" }), cells(made, { [emptied]: null })], ["p:" + typed, "p:" + emptied]);
  expect(row(id).values).toEqual({ [typed]: "Mine", [preset]: "From the view", [untouched]: "T" });
});

it("keeps a cell empty that the view left out on purpose", async () => {
  const kind = await column("Kind", "text");
  await template({ [kind]: "Bug" });
  expect(row(await arrive(create({ values: { [kind]: null } }))).values).toEqual({});
});

it("keeps what was written even when the edits that wrote it aren't in the batch", async () => {
  const kind = await column("Kind", "text");
  await template({ [kind]: "Bug" }, { title: "New bug" });
  const made = create();
  const id = await arrive(made, [], ["title", "p:" + kind, ROW_TEXT]);
  // The row waits for them: nothing of the template shows in their place.
  expect(row(id)).toMatchObject({ title: "", values: {} });
  expect(text(id)).not.toContain("Steps to repeat");
  const later = [cells(made, { [kind]: "Mine" }), after(made, "page.rename", ["title"], { title: "My title" })];
  expect(await send(later)).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);
  expect(row(id)).toMatchObject({ title: "My title", values: { [kind]: "Mine" } });
});

it("keeps a title, also one that was emptied, an icon and links from the device", async () => {
  const other = await database("Other");
  const [mine, theirs] = await Promise.all(["Mine", "Theirs"].map(async (title) => ok(await browser.post(url("/rows", other), { title })).row.id as string));
  const related = await column("Related", "relation", { databaseId: other });
  const made = await template({ [related]: [theirs!] }, { title: "New bug" });
  app.db.$client.prepare("UPDATE pages SET icon = '🐞' WHERE id = ?").run(made);
  expect(row(await arrive(create({ title: "Typed" })))).toMatchObject({ title: "Typed", icon: "🐞" });
  const emptied = create();
  expect(row(await arrive(emptied, [after(emptied, "page.rename", ["title"], { title: "" })], ["title"]))).toMatchObject({ title: "" });
  const linked = create();
  const id = await arrive(
    linked,
    [
      command("row.setCells", { id: linked.payload.id, databaseId: items, values: { [related]: { add: [mine] } } }, {}, [linked.id]),
      after(linked, "page.setIcon", ["icon"], { icon: "⭐" }),
    ],
    ["p:" + related],
  );
  expect(row(id)).toMatchObject({ icon: "⭐", values: { [related]: [mine] } });
});

it("keeps a title that was written as the cell it also is, as the iPad does, and an emptied one empty", async () => {
  await template({}, { title: "New bug" });
  const name = sql("SELECT id FROM database_properties WHERE database_id = ? AND type = 'title'", items) as string;
  const typed = create();
  expect(row(await arrive(typed, [cells(typed, { [name]: "Mine" })], ["p:" + name]))).toMatchObject({ title: "Mine" });
  // With no edit in the batch to put it right: the title of the template must not show meanwhile.
  expect(row(await arrive(create(), [], ["p:" + name]))).toMatchObject({ title: "" });
  const emptied = create();
  expect(row(await arrive(emptied, [cells(emptied, { [name]: "" })], ["p:" + name]))).toMatchObject({ title: "" });
});

it("adds the template's text only to a page that is still empty", async () => {
  const kind = await column("Kind", "text");
  await template({ [kind]: "Bug" });
  const made = ok(await browser.get(url(""))).database.defaultTemplateId as string;
  await browser.createPage(workspaceId, "Below the template", made);
  const written = await arrive(create(), [], [ROW_TEXT]);
  expect(row(written).values).toEqual({ [kind]: "Bug" });
  expect(text(written)).not.toContain("Steps to repeat");
  expect(sql("SELECT count(*) FROM pages WHERE parent_id = ?", written)).toBe(0);
  const empty = await arrive(create());
  expect(text(empty)).toContain("Steps to repeat");
  expect(sql("SELECT title FROM pages WHERE parent_id = ?", empty)).toBe("Below the template");
});

it("copies the pictures of the template, and those of its cover and cells alone when the page has text", async () => {
  const files = await column("Files", "file");
  const made = await template({});
  const [inText, inCell, cover] = [await attach(made), await attach(made), await attach(made)];
  writeInitialContent(app.db, made, { type: "doc", content: [{ type: "image", attrs: { src: `/api/attachments/${inText}` } }] });
  ok(await browser.patch(url(`/rows/${made}`), { values: { [files]: [{ id: inCell, name: "plan.png" }] } }));
  app.db.$client.prepare("UPDATE pages SET cover = ? WHERE id = ?").run(`/api/attachments/${cover}`, made);

  const id = await arrive(create());
  const copies = attachments(id);
  expect(copies).toHaveLength(3);
  for (const original of [inText, inCell, cover]) expect(copies).not.toContain(original);
  const shown = copies.find((file) => text(id).includes(file))!;
  expect(shown).toBeDefined();
  expect((await browser.get(`/api/attachments/${shown}`)).rawPayload).toEqual(png);

  const written = await arrive(create(), [], [ROW_TEXT]);
  const kept = attachments(written);
  expect(kept).toHaveLength(2);
  expect(kept).toContain((row(written).values[files] as { id: string }[])[0]!.id);
  expect(kept.some((file) => (row(written) as { cover?: string }).cover === `/api/attachments/${file}`)).toBe(true);
});

it.each(["file", "notebook", "whiteboard"])("takes only the values of a template that is a %s", async (pageType) => {
  const kind = await column("Kind", "text");
  const made = await template({ [kind]: "Bug" }, { title: "New bug" });
  await attach(made);
  // No way of making such a template exists yet, and the database refuses one.
  for (const trigger of ["page_type_immutable", "typed_page_content"]) app.db.$client.exec("DROP TRIGGER " + trigger);
  app.db.$client.prepare("UPDATE pages SET page_type = ?, icon = '🐞', content_json = NULL, content_state = NULL WHERE id = ?").run(pageType, made);
  const id = await arrive(create());
  expect(row(id)).toMatchObject({ page_type: null, icon: null, title: "New bug", values: { [kind]: "Bug" } });
  expect(attachments(id)).toEqual([]);
  expect(text(id)).not.toContain("Steps to repeat");
});

it("leaves a Notebook made on the device as it is", async () => {
  ok(await browser.put("/api/admin/settings", { pageTypes: { notebook: true } }));
  const kind = await column("Kind", "text");
  await template({ [kind]: "Bug" });
  expect(row(await arrive(create({ pageType: "notebook" })))).toMatchObject({ page_type: "notebook", values: {} });
});

it("gives an item the key of the project its template sets", async () => {
  const projects = await database("Projects");
  const code = await column("Key", "text", {}, projects);
  const number = await column("ID", "unique_id");
  const project = await column("Project", "relation", { databaseId: projects });
  const web = ok(await browser.post(url("/rows", projects), { title: "Website", values: { [code]: "WEB" } })).row.id as string;
  ok(await browser.put(url(`/properties/${number}/meaning`), { numberBy: { relationPropertyId: project, keyPropertyId: code } }));
  await template({ [project]: [web] });
  const id = await arrive(create());
  expect(row(id).values).toEqual({ [project]: [web], [number]: 1 });
  expect(sql("SELECT key FROM item_keys WHERE page_id = ? AND current = 1", id)).toBe("WEB-1");
  const next = await arrive(create());
  expect(sql("SELECT key FROM item_keys WHERE page_id = ? AND current = 1", next)).toBe("WEB-2");
});

it("applies the template once for a repeated batch, a second device and two requests at once", async () => {
  const kind = await column("Kind", "text");
  const made = await template({ [kind]: "Bug" });
  await attach(made);
  const command = create();
  const rows = [{ id: command.payload.id, written: [] as string[] }];
  const [first, second] = await Promise.all([submit([command], rows), submit([command], rows)]);
  expect(ok(first).outcomes).toMatchObject([{ outcome: "applied" }]);
  expect(second.body).toBe(first.body);
  const id = command.payload.id as string;
  ok(await browser.patch(url(`/rows/${id}`), { values: { [kind]: "Changed since" } }));
  // What was written meanwhile isn't part of the command: its receipt still answers.
  expect((await submit([command], [{ id, written: ["p:" + kind, ROW_TEXT] }])).body).toBe(first.body);
  const other = bearer((await signInDevice(anon, browser)).access_token);
  await submit([command], rows, other);
  expect(row(id).values).toEqual({ [kind]: "Changed since" });
  expect(attachments(id)).toHaveLength(1);
  expect(text(id).match(/Steps to repeat/g)).toHaveLength(1);
  expect(sql("SELECT count(*) FROM pages WHERE parent_id = ? AND template = 0", items)).toBe(1);
});

it("takes the other template when it changes while the files of the first are copied", async () => {
  const kind = await column("Kind", "text");
  await attach(await template({ [kind]: "First" }, { words: "First text" }));
  const store = fileStore(app.config.dataDir);
  const copy = store.copy.bind(store);
  let staged: string | undefined;
  vi.spyOn(store, "copy").mockImplementationOnce(async (from, to) => {
    const copied = await copy(from, to);
    staged = to;
    await template({ [kind]: "Second" }, { words: "Second text" });
    return copied;
  });
  const id = await arrive(create());
  expect(row(id).values).toEqual({ [kind]: "Second" });
  expect(text(id)).toContain("Second text");
  expect(attachments(id)).toEqual([]);
  expect(await store.size(staged!)).toBeNull();
});

it("lets the row arrive with the template's values when its files don't fit, and retries after an outage", async () => {
  const kind = await column("Kind", "text");
  await attach(await template({ [kind]: "Bug" }, { title: "New bug" }));
  const copy = vi.spyOn(fileStore(app.config.dataDir), "copy").mockRejectedValueOnce(new HttpError(503, "storage_unavailable", "Outage"));
  const made = create();
  ok(await submit([made], [{ id: made.payload.id, written: [] }]), 503);
  expect(sql("SELECT count(*) FROM pages WHERE id = ?", made.payload.id)).toBe(0);
  const retried = await arrive(made);
  expect(attachments(retried)).toHaveLength(1);
  copy.mockRestore();

  patchPolicy(app.db, { kind: "instance" }, 0, { limits: { storageBytes: png.length } });
  const id = await arrive(create());
  expect(row(id)).toMatchObject({ title: "New bug", values: { [kind]: "Bug" } });
  expect(attachments(id)).toEqual([]);
});

it("gives a row whose template can't be copied none of its files, and leaves its written title alone", async () => {
  const [kind, files] = [await column("Kind", "text"), await column("Files", "file")];
  const made = await template({ [kind]: "Bug" }, { title: "New bug" });
  const name = sql("SELECT id FROM database_properties WHERE database_id = ? AND type = 'title'", items) as string;
  ok(await browser.patch(url(`/rows/${made}`), { values: { [files]: [{ id: await attach(made), name: "plan.png" }] } }));
  patchPolicy(app.db, { kind: "instance" }, 0, { limits: { storageBytes: png.length } });
  // The file is the template's own, and would go with it.
  const id = await arrive(create());
  expect(row(id)).toMatchObject({ title: "New bug", values: { [kind]: "Bug" } });
  expect(row(id).values).not.toHaveProperty(files);
  for (const field of ["title", "p:" + name]) expect(row(await arrive(create(), [], [field]))).toMatchObject({ title: "", values: { [kind]: "Bug" } });
});

it("makes a row blank as the last resort, when the cells of the template can't be written either", async () => {
  const [kind, mine] = [await column("Kind", "text"), await column("Mine", "text")];
  ok(await browser.put(url("/structure"), { subItems: true }));
  const parent = sql("SELECT id FROM database_properties WHERE database_id = ? AND json_extract(config, '$.role') = 'parent'", items) as string;
  const made = await template({ [kind]: "Bug" }, { title: "New bug" });
  const command = create({ values: { [mine]: "Mine" } });
  app.db.$client.prepare("UPDATE pages SET props = json_set(props, ?, json(?)) WHERE id = ?").run(`$."${parent}"`, JSON.stringify([command.payload.id]), made);
  expect(row(await arrive(command))).toMatchObject({ title: "", values: { [mine]: "Mine" } });
  expect(row(command.payload.id as string).values).not.toHaveProperty(kind);
});

it("passes on an outage while a row is written, to be tried again", async () => {
  const outage = {
    row: { userId: await browser.id(), databaseId: items, title: "", values: {}, templateId: await template({}), written: [] },
    discardPresets: false,
    write: (): string => {
      throw new HttpError(503, "storage_unavailable", "Outage");
    },
    again: () => new Error() as never,
  };
  const id = randomUUID();
  expect(() => writeTemplateRow(app.db, outage, id)).toThrow("Outage");
  expect(sql("SELECT count(*) FROM pages WHERE id = ?", id)).toBe(0);
});

it("takes at most a thousand written fields for a row", async () => {
  const made = create();
  const written = Array.from({ length: 1001 }, (_, index) => "p:" + index);
  ok(await submit([made], [{ id: made.payload.id, written }]), 400);
  await arrive(made, [], written.slice(1));
});

it("still refuses a value of the row itself", async () => {
  const kind = await column("Kind", "text");
  const count = await column("Count", "number");
  await template({ [kind]: "Bug" });
  const made = create({ values: { [count]: "not a number" } });
  expect(await send([made], [{ id: made.payload.id, written: [] }])).toMatchObject([{ outcome: "refused", reason: "validation", cell: { propertyId: count } }]);
  expect(sql("SELECT count(*) FROM pages WHERE id = ?", made.payload.id)).toBe(0);
});

it("starts a row blank that the device doesn't list", async () => {
  const kind = await column("Kind", "text");
  await template({ [kind]: "Bug" });
  const [listed, unlisted] = [create(), create()];
  expect(await send([unlisted, listed], [{ id: listed.payload.id, written: [] }])).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);
  expect(row(unlisted.payload.id as string).values).toEqual({});
  expect(row(listed.payload.id as string).values).toEqual({ [kind]: "Bug" });
});

it("runs an automation for new rows once, with the template's values in place", async () => {
  const [kind, marker] = [await column("Kind", "text"), await column("Marker", "text")];
  await template({ [kind]: "Bug" });
  ok(
    await browser.post(url("/automations"), {
      name: "Mark bugs",
      trigger: { type: "row_added" },
      steps: [{ type: "update_row", values: { [marker]: "Seen" } }],
    }),
  );
  const made = create();
  const id = await arrive(made);
  await submit([made], [{ id, written: [] }]);
  await vi.waitFor(() => expect(row(id).values).toEqual({ [kind]: "Bug", [marker]: "Seen" }), { timeout: 10_000 });
  expect(sql("SELECT count(*) FROM automation_runs")).toBe(1);
});

it("gives a member with access to the whole database the same template, without preset links they can't read", async () => {
  const space = ok(await browser.post("/api/workspaces", { name: "Team" })).workspace.id as string;
  items = ok(await browser.post("/api/databases", { workspaceId: space, title: "Items" })).database.id;
  const kind = await column("Kind", "text");
  const secret = await database("Private");
  const hidden = ok(await browser.post(url("/rows", secret), { title: "Hidden" })).row.id as string;
  const related = await column("Related", "relation", { databaseId: secret });
  await template({ [kind]: "Bug", [related]: [hidden] });
  const member = await catalogMember(app, browser, "Mara");
  ok(await browser.put(`/api/pages/${items}/shares`, { userId: await member.id(), role: "editor" }));
  const theirs = bearer((await signInDevice(anon, member)).access_token);
  const made = create();
  const response = await submit([made], [{ id: made.payload.id, written: [] }], theirs);
  expect(ok(response).outcomes).toMatchObject([{ outcome: "applied" }]);
  expect(response.body).not.toContain(hidden);
  expect(row(made.payload.id as string).values[kind]).toBe("Bug");
});
