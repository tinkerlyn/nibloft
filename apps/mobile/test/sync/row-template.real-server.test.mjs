// A row made on the iPad without a connection gets its database's default template as it is sent, and nothing of it takes the
// place of what was typed meanwhile.
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { applyUpdate, Doc } from "yjs";
import { DocumentDrafts } from "../../src/document/drafts";
import { fixture, follow, ok } from "./cell-edit-fixture.mjs";

vi.setConfig({ testTimeout: 60_000 });

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function setup() {
  const f = await fixture(cleanup);
  const { browser } = f;
  const workspaceId = await browser.personalWorkspace();
  const database = async (title) => ok(await browser.post("/api/databases", { workspaceId, title })).database.id;
  const items = await database("Items");
  const url = (rest, id = items) => `/api/databases/${id}${rest}`;
  const column = async (name, type, config = {}, id = items) => ok(await browser.post(url("/properties", id), { name, type, config })).property.id;
  const [kind, note, place] = [await column("Kind", "text"), await column("Note", "text"), await column("Place", "text")];
  const template = ok(await browser.post(url("/templates"), {})).template.id;
  const preset = (title, values) => browser.patch(url(`/rows/${template}`), { title, values }).then(ok);
  await preset("New bug", { [kind]: "Bug", [note]: "From the template", [place]: "Anywhere" });
  ok(await browser.put(`/api/pages/${template}/content`, { markdown: "## Steps\n\nOpen the page" }));
  ok(await browser.put(url("/default-template"), { templateId: template }));
  const credentials = await f.connect();
  const selection = { databaseId: items };
  async function ipad(account) {
    expect(await account.engine.sync()).toEqual({ phase: "idle" });
    await follow(account.model, selection);
    const drafts = new DocumentDrafts(
      account.replica,
      () => true,
      () => randomUUID(),
    );
    return {
      ...account,
      drafts,
      async create(values) {
        const id = randomUUID();
        await account.model.createRow(selection, { id, title: "", pageType: "document", ...(values && { values }) });
        return id;
      },
      /** What the row shows here. */
      async shown(id) {
        const view = account.model.openView(selection);
        try {
          const row = (await view.readRowWindow(id)).rows[0]?.row;
          return row && { title: row.title, values: row.values, keys: row.keys };
        } finally {
          view.close();
        }
      },
      set: (id, values) => account.model.setCells(selection, id, values),
      type: async (id, text) => void (await drafts.save(id, text, (await drafts.read(id)).base)),
      async sync() {
        expect(await account.engine.sync()).toEqual({ phase: "idle" });
        expect(await account.model.refresh(selection)).toBe("current");
      },
    };
  }
  const me = await ipad(await f.open(credentials));
  return { f, browser, url, items, kind, note, place, template, preset, column, database, me, ipad, selection, credentials };
}
/** A row as the server has it, with its text. */
async function served({ f, browser, url }, id) {
  const { title, values: cells } = ok(await browser.get(url(`/rows/${id}`))).row;
  const values = Object.fromEntries(Object.entries(cells).filter(([, value]) => value !== null && value !== title));
  const state = f.instance.app.db.$client.prepare("SELECT content_state FROM pages WHERE id = ?").pluck().get(id);
  const doc = new Doc();
  if (state?.length) applyUpdate(doc, state);
  return {
    title,
    values,
    text: doc
      .getXmlFragment("default")
      .toArray()
      .map((block) => block.get(0)?.toString() ?? "")
      .join("\n"),
  };
}
const rowBatches = ({ f }) => f.calls.filter(({ request }) => request.commands.some(({ type }) => type === "row.create")).map(({ request }) => request);

it("gives a row made offline the template's values, title and text", async () => {
  const s = await setup();
  s.f.instance.setOffline(true);
  const id = await s.me.create();
  expect(await s.me.shown(id)).toMatchObject({ title: "", values: {} });
  s.f.instance.setOffline(false);
  await s.me.sync();
  const all = { title: "New bug", values: { [s.kind]: "Bug", [s.note]: "From the template", [s.place]: "Anywhere" } };
  expect(await served(s, id)).toEqual({ ...all, text: "Steps\nOpen the page" });
  expect(await s.me.shown(id)).toMatchObject(all);
  expect(rowBatches(s).at(-1).newRows).toEqual([{ id, written: [] }]);
});

it("keeps what was typed, emptied and preset by the view, and the text", async () => {
  const s = await setup();
  s.f.instance.setOffline(true);
  const id = await s.me.create({ [s.place]: "From the view" });
  await s.me.set(id, { [s.kind]: "Typed" });
  await s.me.set(id, { [s.note]: "Typed" });
  await s.me.set(id, { [s.note]: null });
  await s.me.type(id, "My text");
  s.f.instance.setOffline(false);
  await s.me.sync();
  expect(await served(s, id)).toEqual({ title: "New bug", values: { [s.kind]: "Typed", [s.place]: "From the view" }, text: "" });
  expect(await s.me.shown(id)).toMatchObject({ title: "New bug", values: { [s.kind]: "Typed", [s.place]: "From the view" } });
  expect(await s.me.drafts.read(id)).toMatchObject({ text: "My text" });
  expect(rowBatches(s).at(-1).newRows[0].written.sort()).toEqual(["p:" + s.kind, "p:" + s.note, "text"].sort());
  expect(await s.me.engine.readNotSent()).toEqual([]);
});

it("counts a page with empty lines, or whose text was deleted again, as empty", async () => {
  const s = await setup();
  s.f.instance.setOffline(true);
  const [lines, deleted] = [await s.me.create(), await s.me.create()];
  await s.me.type(lines, "\n");
  await s.me.type(deleted, "Never mind");
  await s.me.type(deleted, "");
  s.f.instance.setOffline(false);
  await s.me.sync();
  for (const id of [lines, deleted]) expect((await served(s, id)).text).toBe("Steps\nOpen the page");
});

it("protects what was typed after a request that never arrived", async () => {
  const s = await setup();
  s.f.instance.setOffline(true);
  const id = await s.me.create();
  s.f.instance.setOffline(false);
  s.f.dropRequest();
  expect(await s.me.engine.sync()).toMatchObject({ phase: "retry" });
  s.f.skew(60_000);
  await s.me.set(id, { [s.kind]: "Typed since" });
  await s.me.type(id, "My text");
  await s.me.sync();
  await s.me.sync();
  expect(await served(s, id)).toMatchObject({ values: { [s.kind]: "Typed since", [s.note]: "From the template" }, text: "" });
  expect(rowBatches(s).at(-1).newRows[0].written.sort()).toEqual(["p:" + s.kind, "text"].sort());
});

it("applies the template once when the answer is lost, and a second iPad shows the same", async () => {
  const s = await setup();
  s.f.instance.setOffline(true);
  const id = await s.me.create();
  s.f.instance.setOffline(false);
  s.f.dropReply();
  expect(await s.me.engine.sync()).toMatchObject({ phase: "retry" });
  const first = await served(s, id);
  await s.me.set(id, { [s.kind]: "Typed since" });
  s.f.skew(60_000);
  await s.me.sync();
  await s.me.sync();
  expect(await served(s, id)).toEqual({ ...first, values: { ...first.values, [s.kind]: "Typed since" } });
  expect(s.f.instance.app.db.$client.prepare("SELECT count(*) FROM pages WHERE parent_id = ? AND template = 0").pluck().get(s.items)).toBe(1);
  const other = await s.ipad(await s.f.secondDevice());
  expect(await other.shown(id)).toMatchObject({ title: "New bug", values: { [s.kind]: "Typed since", [s.note]: "From the template" } });
});

it("takes the template the database has as the row is sent, not the one it had as the row was made", async () => {
  const s = await setup();
  s.f.instance.setOffline(true);
  const id = await s.me.create();
  s.f.instance.setOffline(false);
  await s.preset("Later", { [s.kind]: "Changed" });
  await s.me.sync();
  expect(await served(s, id)).toMatchObject({ title: "Later", values: { [s.kind]: "Changed" } });
});

it("shows no key until the row is sent, and then that of the project its template sets", async () => {
  const s = await setup();
  const projects = await s.database("Projects");
  const code = await s.column("Key", "text", {}, projects);
  const number = await s.column("ID", "unique_id");
  const project = await s.column("Project", "relation", { databaseId: projects });
  const web = ok(await s.browser.post(s.url("/rows", projects), { title: "Website", values: { [code]: "WEB" } })).row.id;
  ok(await s.browser.put(s.url(`/properties/${number}/meaning`), { numberBy: { relationPropertyId: project, keyPropertyId: code } }));
  await s.preset("", { [project]: [web] });
  await s.me.sync();
  s.f.instance.setOffline(true);
  const id = await s.me.create();
  expect((await s.me.shown(id)).keys?.[number]).toBeUndefined();
  s.f.instance.setOffline(false);
  await s.me.sync();
  expect((await s.me.shown(id)).keys?.[number]).toBe("WEB-1");
});

it("sends nothing of its own to a server that makes new rows blank", async () => {
  const s = await setup();
  s.me.transport.supportsRowTemplates = () => false;
  const id = await s.me.create();
  await s.me.sync();
  expect(rowBatches(s).at(-1)).not.toHaveProperty("newRows");
  expect(await served(s, id)).toEqual({ title: "", values: {}, text: "" });
});
