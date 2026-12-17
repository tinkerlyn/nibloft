import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { eq } from "drizzle-orm";
import { BUILTIN_TEMPLATES, LOCALES, localDay, propertyConfigSchema, viewConfigSchema, type GalleryList, type ProseMirrorNode } from "@nibloft/shared";
import { hasLinkLine, readContent, setProsemirrorJSON, unlinkChildPage, writeInitialContent } from "../src/collab.js";
import { attachments, databaseProperties, databaseViews, pageCreationKeys, pages, sessions, users, workspaces } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import { builtinTemplate } from "../src/gallery-builtins.js";
import { BUILTIN_TEXT } from "../src/gallery-builtins-text.js";
import { checkContent } from "../src/markdown-in.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
let space: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  space = await admin.personalWorkspace();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
});

const gallery = "/api/gallery";
const use = gallery + "/use";
const destination = (pageId: string) => gallery + "/destination/" + pageId;
const key = () => ({ "idempotency-key": randomUUID() });
const member = () => inviteUser(app, admin, { name: "Alice", email: "alice@example.com", password: "alice-password" });
const page = (id: string) => app.db.select().from(pages).where(eq(pages.id, id)).get()!;
const children = (id: string) => app.db.select().from(pages).where(eq(pages.parentId, id)).orderBy(pages.position).all();
const props = (id: string) => app.db.select().from(databaseProperties).where(eq(databaseProperties.databaseId, id)).all();
const views = (id: string) => app.db.select().from(databaseViews).where(eq(databaseViews.databaseId, id)).orderBy(databaseViews.position).all();
const list = async (c: Client) => (await c.get(gallery)).json<GalleryList>();
const result = (res: LightMyRequestResponse) => {
  expect(res.statusCode, res.body).toBe(200);
  return res.json<{ pageId: string }>().pageId;
};
const document = (text: string): ProseMirrorNode => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

describe("built-in gallery", () => {
  it("lists and creates all seven editable trees in each language, including valid blank paragraphs and relative dates", async () => {
    expect((await list(admin)).locale).toBe("fr");
    expect((await list(admin)).templates[0]).toMatchObject({ name: "Suivi de projet", category: "work" });
    expect((await admin.request("HEAD", gallery)).statusCode).toBe(200);
    for (const locale of LOCALES) {
      expect(Object.keys(BUILTIN_TEXT[locale]).sort()).toEqual(Object.keys(BUILTIN_TEXT.en).sort());
      const cards = (await admin.get(gallery + "?locale=" + locale)).json<GalleryList>();
      expect(cards.locale).toBe(locale);
      expect(cards.templates.map((t) => t.id)).toEqual(BUILTIN_TEMPLATES.map((k) => "builtin:" + k));
      for (const builtin of BUILTIN_TEMPLATES) {
        const tree = builtinTemplate(builtin, locale);
        for (const p of tree.pages) if (p.content) expect(checkContent(p.content, "test")).toEqual(p.content);
        for (const p of tree.properties) expect(propertyConfigSchema.parse(p.config)).toEqual(p.config);
        for (const v of tree.views) expect(viewConfigSchema.parse(v.config)).toEqual(v.config);
        const id = "builtin:" + builtin;
        const card = cards.templates.find((t) => t.id === id)!;
        expect(card).toMatchObject({ source: "builtin", name: BUILTIN_TEXT[locale][`${builtin}.name`], description: tree.description });
        const root = result(await admin.post(use, { id, locale, workspaceId: space }, key()));
        expect(page(root)).toMatchObject({ title: card.name, icon: card.icon, parentId: null, template: false, locked: false, workspaceId: space });
        const body = JSON.stringify(page(root).contentJson);
        const nested = children(root);
        expect(nested.map((p) => p.title)).toEqual(card.contents.map((c) => c.title));
        if (builtin === "wiki") expect(nested.filter((p) => p.kind === "page")).toHaveLength(2);
        for (const child of nested) {
          expect(body).toContain(child.id);
          if (child.kind !== "database") continue;
          const rows = children(child.id);
          const columns = props(child.id);
          const samples = rows.filter((r) => !r.template);
          expect(samples.length).toBe(card.contents.find((c) => c.title === child.title)?.rows);
          expect(views(child.id).map((v) => v.type)).toEqual(
            tree.views.filter((v) => v.databaseId === tree.pages.find((p) => p.title === child.title)!.id).map((v) => v.type),
          );
          for (const row of rows) for (const col of Object.keys(row.props!)) expect(columns.some((p) => p.id === col)).toBe(true);
          if (builtin === "crm" || builtin === "budget") {
            for (const column of columns.filter((p) => p.type === "currency")) expect(column.config.currency).toBe(locale === "en" ? "USD" : "EUR");
          } else {
            expect(rows.find((r) => r.template)?.id).toBe(child.defaultTemplateId);
            expect(page(child.defaultTemplateId!).contentState).toBeTruthy();
          }
          if (builtin === "journal") expect(samples[0]!.props![columns.find((p) => p.type === "date")!.id]).toEqual({ start: localDay(new Date()) });
        }
      }
    }
  });

  it("links deals to the copied contacts and keeps independent views and calculations", async () => {
    const input = { id: "builtin:crm", workspaceId: space };
    const headers = key();
    const root = result(await admin.post(use, input, headers));
    expect(result(await admin.post(use, input, headers))).toBe(root);
    expect(page(root)).toMatchObject({ title: "CRM", icon: "🤝" });
    const [contacts, deals] = children(root);
    expect([contacts.title, deals.title]).toEqual(["Contacts", "Affaires"]);
    const relation = props(deals.id).find((p) => p.type === "relation")!;
    expect(relation.config.databaseId).toBe(contacts.id);
    expect(children(deals.id).map((r) => r.props![relation.id])).toEqual(children(contacts.id).map((c) => [c.id]));
    expect(views(deals.id).map((v) => v.type)).toEqual(["board", "table", "calendar"]);
    expect(views(deals.id)[0].config.calculations).toEqual({ [props(deals.id).find((p) => p.type === "currency")!.id]: "sum" });
    expect((await admin.get(`/api/databases/${deals.id}`)).json().database.rows).toHaveLength(2);
    const second = result(await admin.post(use, input, key()));
    expect(JSON.stringify(page(second).contentJson)).not.toContain(contacts.id);
    const project = result(await admin.post(use, { ...input, id: "builtin:project" }));
    const db = children(project)[0];
    const row = (await admin.post(`/api/databases/${db.id}/rows`, { values: {} })).json().row;
    expect(page(row.id).contentJson).toEqual(page(db.defaultTemplateId!).contentJson);
    expect(page(row.id).props).toMatchObject(page(db.defaultTemplateId!).props!);
  });

  it("fills a live blank page once, keeping the page identity and both Budget charts", async () => {
    const pageId = await admin.createPage(space, "Mon budget");
    const frame = { title: "Mon budget", icon: "✨", cover: "https://example.org/cover.jpg", coverPosition: 23 };
    await admin.patch("/api/pages/" + pageId, frame);
    const editor = await app.collab.openDirectConnection(pageId);
    try {
      await editor.transact((doc) => setProsemirrorJSON(doc, document("Unsaved typing")));
      expect((await admin.get(destination(pageId))).json()).toEqual({ eligible: false });
      await editor.transact((doc) => setProsemirrorJSON(doc, { type: "doc", content: [{ type: "paragraph" }] }));
      expect((await admin.get(destination(pageId))).json()).toEqual({ eligible: true });
      const headers = key();
      const input = { id: "builtin:budget", pageId, locale: "en" };
      const submit = () => admin.post(use, input, headers);
      expect((await Promise.all([submit(), submit()])).map(result)).toEqual([pageId, pageId]);
      expect(page(pageId)).toMatchObject(frame);
      const [db] = children(pageId);
      expect(children(pageId)).toHaveLength(1);
      const [table, expenses] = views(db.id);
      const amount = props(db.id).find((p) => p.type === "currency")!;
      const [filter] = expenses.config.filters as { propertyId: string; value: string }[];
      expect(children(db.id).filter((r) => r.props![filter.propertyId] === filter.value)).toHaveLength(4);
      expect(table.config.calculations).toEqual({ [amount.id]: "sum" });
      const live = readContent(app.collab, app.db, pageId);
      expect(live).toEqual(page(pageId).contentJson);
      const charts = live.content!.find((block) => block.type === "columns")!.content!.map((col) => col.content![0].attrs);
      expect(charts).toMatchObject([
        { databaseId: db.id, viewId: expenses.id, groupBy: expenses.config.groupBy, measure: amount.id, kind: "donut" },
        { databaseId: db.id, groupBy: filter.propertyId, measure: amount.id, kind: "column" },
      ]);
      await editor.transact((doc) => setProsemirrorJSON(doc, document("Later edit")));
      expect(result(await submit())).toBe(pageId);
      expect(readContent(app.collab, app.db, pageId)).toEqual(document("Later edit"));
      expect((await admin.post(use, { ...input, locale: "de" }, headers)).json().error).toBe("idempotency_key_reused");
      expect((await admin.post(use, input, key())).json().error).toBe("page_not_empty");
    } finally {
      await editor.disconnect();
    }
  });
});

async function template(workspaceId = space, parentId: string | null = null) {
  const id = await admin.createPage(workspaceId, "Template", parentId);
  expect((await admin.patch("/api/pages/" + id, { template: true, icon: "🚀", propertiesView: "hidden" })).statusCode).toBe(200);
  writeInitialContent(app.db, id, document("Template body"));
  return id;
}

async function attach(id: string) {
  const file = randomUUID();
  await fileStore(app.config.dataDir).putBuffer(file, Buffer.from("body"), "text/plain");
  app.db.insert(attachments).values({ id: file, pageId: id, filename: "note.txt", size: 4, mimeType: "text/plain" }).run();
  return file;
}

function whileStaging(change: () => void | Promise<void>) {
  const store = fileStore(app.config.dataDir);
  const copy = store.copy.bind(store);
  const staged: string[] = [];
  vi.spyOn(store, "copy").mockImplementation(async (from, to) => {
    const ok = await copy(from, to);
    staged.push(to);
    await change();
    return ok;
  });
  return async () => Promise.all(staged.map((id) => store.size(id)));
}

describe("gallery access", () => {
  it("only accepts a member's browser session with a valid locale and exactly one explicit destination", async () => {
    const input = { id: "builtin:wiki", workspaceId: space };
    expect((await new Client(app).get(gallery)).statusCode).toBe(401);
    expect((await new Client(app).get(destination("missing"))).statusCode).toBe(401);
    expect((await new Client(app).post(use, input)).statusCode).toBe(401);
    for (const body of [{ id: input.id }, { ...input, pageId: "also" }, { ...input, locale: "xx" }, { ...input, content: {} }])
      expect((await admin.post(use, body)).statusCode).toBe(400);
    expect((await admin.get(gallery + "?locale=xx")).statusCode).toBe(400);
    expect((await admin.post(use, input, { "idempotency-key": "invalid key" })).statusCode).toBe(400);
    expect((await admin.post(use, { ...input, id: "builtin:unknown" })).statusCode).toBe(404);
    const token = (await admin.post("/api/tokens", { name: "script", workspaceIds: [space], readOnly: false, expiresInDays: null })).json().token;
    for (const method of ["GET", "HEAD", "POST"]) {
      const writing = method === "POST";
      const res = await admin.request(method, writing ? use : gallery, writing ? input : undefined, { authorization: "Bearer " + token });
      expect(res.statusCode).toBe(403);
      if (!writing) expect((await admin.request(method, destination("missing"), undefined, { authorization: "Bearer " + token })).statusCode).toBe(403);
    }
    const guest = await member();
    app.db
      .update(users)
      .set({ role: "guest" })
      .where(eq(users.id, await guest.id()))
      .run();
    expect((await guest.get(gallery)).statusCode).toBe(403);
    expect((await guest.get(destination("missing"))).statusCode).toBe(403);
    expect((await guest.post(use, input)).statusCode).toBe(403);
  });

  it.each(["home", "inbox"])("denies a directly shared editor below another user's %s without exposing the ancestor", async (root) => {
    const alice = await member();
    const parent = (await admin.get("/api/" + root)).json().pageId;
    const target = await admin.createPage(page(parent).workspaceId, "", parent);
    expect((await admin.put(`/api/pages/${target}/shares`, { userId: await alice.id(), role: "editor" })).statusCode).toBe(200);
    expect((await alice.get("/api/pages/" + target)).json().page).toMatchObject({ role: "editor", breadcrumb: [] });
    expect((await alice.get("/api/pages/shared")).json().pages).toContainEqual(expect.objectContaining({ id: target }));
    expect((await alice.post(use, { id: "builtin:wiki", pageId: target })).statusCode).toBe(404);
    const denied = await alice.get(destination(target));
    expect(denied.json()).toEqual({ eligible: false });
    expect(denied.body).toBe((await alice.get(destination("missing"))).body);
  });

  it("accepts a blank row subpage absent from the sidebar and rejects its row or a filled document", async () => {
    const database = (await admin.post("/api/databases", { workspaceId: space, title: "Test" })).json().database.id;
    const row = (await admin.post(`/api/databases/${database}/rows`, {})).json().row.id;
    const pageId = await admin.createPage(space, "", row);
    expect((await admin.get(`/api/workspaces/${space}/pages`)).json().pages).not.toContainEqual(expect.objectContaining({ id: pageId }));
    const before = await admin.get(destination(pageId));
    expect(result(await admin.post(use, { id: "builtin:meeting", pageId }))).toBe(pageId);
    expect(before.json()).toEqual({ eligible: true });
    expect(before.headers["cache-control"]).toContain("no-store");
    for (const id of [pageId, database, row]) expect((await admin.get(destination(id))).json()).toEqual({ eligible: false });
  });

  it("rechecks direct grants, hidden live children and legacy private ancestors", async () => {
    const alice = await member();
    const userId = await alice.id();
    const parent = await admin.createPage(space, "Private parent");
    const pageId = await admin.createPage(space, "", parent);
    const check = async (eligible: boolean) => expect((await alice.get(destination(pageId))).json()).toEqual({ eligible });
    await check(false);
    await admin.put(`/api/pages/${pageId}/shares`, { userId, role: "editor" });
    await check(true);
    await admin.put(`/api/pages/${pageId}/shares`, { userId, role: "viewer" });
    await check(false);
    await admin.put(`/api/pages/${pageId}/shares`, { userId, role: "editor" });
    const child = (await admin.post("/api/pages", { workspaceId: space, parentId: pageId, linkInParent: false })).json().page.id;
    await check(false);
    await admin.delete("/api/pages/" + child);
    await check(true);
    app.db
      .update(users)
      .set({ inboxPageId: parent })
      .where(eq(users.id, await admin.id()))
      .run();
    await check(false);
    expect((await alice.post(use, { id: "builtin:wiki", pageId })).statusCode).toBe(404);
  });

  it("never redirects a missing, read-only or account destination and honors direct editor grants", async () => {
    const alice = await member();
    const userId = await alice.id();
    const id = "builtin:wiki";
    const own = await alice.personalWorkspace();
    const account = (await alice.get("/api/account-space")).json().id;
    const home = (await alice.get("/api/home")).json().pageId;
    const inbox = (await alice.get("/api/inbox")).json().pageId;
    const target = await admin.createPage(space, "Shared");
    for (const destination of [
      { workspaceId: account },
      { workspaceId: space },
      { workspaceId: "missing" },
      { pageId: home },
      { pageId: inbox },
      { pageId: target },
    ]) {
      expect((await alice.post(use, { id, ...destination })).statusCode).toBe(404);
    }
    expect(app.db.select().from(pages).where(eq(pages.workspaceId, own)).all()).toEqual([]);
    await admin.put("/api/workspaces/" + space + "/members", { userId, role: "viewer" });
    expect((await alice.post(use, { id, workspaceId: space })).statusCode).toBe(404);
    expect((await alice.post(use, { id, pageId: target })).statusCode).toBe(404);
    await admin.put(`/api/pages/${target}/shares`, { userId, role: "editor" });
    const headers = key();
    const submit = () => alice.post(use, { id, pageId: target }, headers);
    expect(result(await submit())).toBe(target);
    await admin.delete(`/api/pages/${target}/shares/${userId}`);
    expect((await submit()).statusCode).toBe(404);
    await admin.put("/api/workspaces/" + space + "/members", { userId, role: "editor" });
    expect(page(result(await alice.post(use, { id, workspaceId: space }))).workspaceId).toBe(space);
  });

  it("refuses templates, source descendants, locks, non-document bodies, children and non-text content", async () => {
    const id = await template();
    const child = await admin.createPage(space, "Inside", id);
    expect((await admin.post(use, { id, pageId: child })).json().error).toBe("bad_template");
    const apply = (pageId: string) => admin.post(use, { id: "builtin:meeting", pageId });
    expect((await apply(id)).json().error).toBe("bad_template");
    const target = await admin.createPage(space, "");
    await admin.patch("/api/pages/" + target, { locked: true });
    expect((await apply(target)).statusCode).toBe(423);
    await admin.patch("/api/pages/" + target, { locked: false });
    writeInitialContent(app.db, target, { type: "doc", content: [{ type: "horizontalRule" }] });
    expect((await apply(target)).json().error).toBe("page_not_empty");
    // A missing projection must not allow replacing non-empty persisted Yjs content.
    app.db.update(pages).set({ contentJson: null }).where(eq(pages.id, target)).run();
    expect((await apply(target)).json().error).toBe("page_not_empty");
    const parent = await admin.createPage(space, "Has children");
    await admin.createPage(space, "", parent);
    writeInitialContent(app.db, parent, { type: "doc" });
    expect((await apply(parent)).json().error).toBe("page_not_empty");
    const database = (await admin.post("/api/databases", { workspaceId: space, title: "Test" })).json().database.id;
    const row = (await admin.post(`/api/databases/${database}/rows`, {})).json().row.id;
    for (const pageId of [row, database]) expect((await apply(pageId)).json().error).toBe("bad_template");
    await admin.put("/api/admin/settings", { pageTypes: { notebook: true } });
    const notebook = (await admin.post("/api/pages", { workspaceId: space, pageType: "notebook" })).json().page.id;
    expect((await apply(notebook)).json().error).toBe("unsupported_page_type");
  });
});

describe("subpage destination", () => {
  it("creates a built-in or space template below a page of the space, links it there and replays once", async () => {
    const parent = await admin.createPage(space, "Parent");
    await admin.createPage(space, "Existing", parent);
    const headers = key();
    const input = { id: "builtin:wiki", workspaceId: space, parentId: parent };
    const created = result(await admin.post(use, input, headers));
    expect(result(await admin.post(use, input, headers))).toBe(created);
    expect(page(created)).toMatchObject({ parentId: parent, workspaceId: space });
    expect(children(parent).map((p) => p.id)).toContain(created);
    expect(children(parent).at(-1)!.id).toBe(created);
    // One link line in the parent, none for the replay.
    expect(JSON.stringify(readContent(app.collab, app.db, parent)).split(created).length - 1).toBe(1);
    const source = await template();
    const copy = result(await admin.post(use, { id: source, workspaceId: space, parentId: parent }, key()));
    expect(page(copy)).toMatchObject({ parentId: parent, title: "Template" });
    expect(page(copy).template).toBe(false);
  });

  it("applies the rules of any new subpage and never nests a template below itself", async () => {
    const parent = await admin.createPage(space, "Parent");
    const other = (await admin.post("/api/workspaces", { name: "Other" })).json().workspace.id;
    const database = (await admin.post("/api/databases", { workspaceId: space, title: "Test" })).json().database.id;
    const source = await template(space, parent);
    const into = (parentId: string, workspaceId = space, id = "builtin:wiki") => admin.post(use, { id, workspaceId, parentId });
    expect((await into(database)).statusCode).toBe(400);
    expect((await into(parent, other)).statusCode).toBe(404);
    expect((await into("missing")).statusCode).toBe(404);
    expect((await into(source, space, source)).json().error).toBe("bad_template");
    const descendant = await admin.createPage(space, "Descendant", source);
    expect((await into(descendant, space, source)).json().error).toBe("bad_template");
    const reader = await member();
    expect((await admin.put(`/api/pages/${parent}/shares`, { userId: await reader.id(), role: "viewer" })).statusCode).toBe(200);
    expect((await reader.get(`/api/pages/${parent}`)).statusCode).toBe(200);
    expect((await reader.post(use, { id: "builtin:wiki", workspaceId: space, parentId: parent })).statusCode).toBe(404);
    const home = (await admin.get("/api/home")).json().pageId;
    expect((await into(home, page(home).workspaceId)).statusCode).toBe(404);
    expect(children(parent).filter((p) => p.title !== "Template")).toEqual([]);
    expect((await admin.delete(`/api/pages/${parent}`)).statusCode).toBe(200);
    expect(page(descendant).deletedAt).toBeNull();
    expect((await into(descendant)).statusCode).toBe(404);
  });

  it("allows document rows but rejects typed rows and synced-block storage as parents", async () => {
    const host = await admin.createPage(space, "Host");
    const storage = (await admin.post(`/api/pages/${host}/synced-blocks`, {})).json().id;
    const database = (await admin.post("/api/databases", { workspaceId: space, title: "Test" })).json().database.id;
    const addRow = async () => (await admin.post(`/api/databases/${database}/rows`, {})).json().row.id;
    const into = (parentId: string) => admin.post(use, { id: "builtin:meeting", workspaceId: space, parentId });
    expect(page(storage).kind).toBe("block");
    expect((await into(storage)).statusCode).toBe(404);
    expect(children(storage)).toEqual([]);
    const userId = await admin.id();
    for (const pageType of ["file", "notebook", "whiteboard"] as const) {
      const row = randomUUID();
      app.db.insert(pages).values({ id: row, workspaceId: space, parentId: database, kind: "row", pageType, createdBy: userId }).run();
      const response = await into(row);
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toBe("page_type_leaf");
      expect(children(row)).toEqual([]);
    }
    const row = await addRow();
    const child = result(await into(row));
    expect(page(child).parentId).toBe(row);
    expect(hasLinkLine(app.collab, app.db, row, child)).toBe(true);
  });

  it.each(["built-in", "space"])("repairs a %s copy whose receipt was saved before its parent link", async (source) => {
    const parentId = await admin.createPage(space, "Parent");
    const headers = key();
    const input = { id: source === "built-in" ? "builtin:wiki" : await template(), workspaceId: space, parentId };
    const created = result(await admin.post(use, input, headers));
    await unlinkChildPage(app.collab, app.db, parentId, created);
    expect(hasLinkLine(app.collab, app.db, parentId, created)).toBe(false);
    const responses = await Promise.all([admin.post(use, input, headers), admin.post(use, input, headers)]);
    expect(responses.map(result)).toEqual([created, created]);
    expect(children(parentId).map((child) => child.id)).toEqual([created]);
    expect(hasLinkLine(app.collab, app.db, parentId, created)).toBe(true);
    expect(JSON.stringify(readContent(app.collab, app.db, parentId)).split(created)).toHaveLength(2);
  });
});

describe("space templates", () => {
  it("keeps account templates out of GET and HEAD without changing the legacy listing", async () => {
    await template();
    const before = await admin.get(gallery);
    const account = (await admin.get("/api/account-space")).json().id;
    const home = (await admin.get("/api/home")).json().pageId;
    const inbox = (await admin.get("/api/inbox")).json().pageId;
    const hidden = [await template(account, home), await template(account, inbox), await template(account)];
    const legacy = (await admin.get("/api/pages/templates")).json().pages;
    expect(legacy.map((p: { id: string }) => p.id)).toEqual(expect.arrayContaining(hidden));
    expect((await admin.get(gallery)).json()).toEqual(before.json());
    const head = await admin.request("HEAD", gallery);
    expect(head.statusCode).toBe(200);
    expect(head.headers["content-length"]).toBe(String(Buffer.byteLength(before.body)));
  });

  it.each(["home", "inbox"])("rejects direct IDs under %s for both destinations before staging", async (root) => {
    const parentId = (await admin.get("/api/" + root)).json().pageId;
    const id = await template(page(parentId).workspaceId, parentId);
    await attach(id);
    const pageId = await admin.createPage(space, "Target");
    const sizes = whileStaging(() => {});
    for (const dest of [{ workspaceId: space }, { pageId }]) {
      const response = await admin.post(use, { id, ...dest }, key());
      expect(response.statusCode, response.body).toBe(404);
      expect(response.json().error).toBe("not_found");
    }
    expect(await sizes()).toEqual([]);
    expect(page(pageId).contentJson).toBeNull();
    expect(app.db.select().from(pageCreationKeys).all()).toEqual([]);
  });

  it.each(["root", "apply"])("rolls back the %s operation when the source becomes account-only during staging", async (mode) => {
    const source = (await admin.post("/api/workspaces", { name: "Source" })).json().workspace.id;
    const parent = await admin.createPage(source, "Parent");
    const id = await template(source, parent);
    await attach(id);
    const userId = await admin.id();
    const pageId = await admin.createPage(space, "Target");
    const sizes = whileStaging(() => {
      // Keep grants and page IDs intact. Legacy Inbox trees can still be in a shared space.
      if (mode === "root") app.db.update(workspaces).set({ kind: "account" }).where(eq(workspaces.id, source)).run();
      else app.db.update(users).set({ inboxPageId: parent }).where(eq(users.id, userId)).run();
    });
    const input = mode === "root" ? { id, workspaceId: space } : { id, pageId };
    expect((await admin.post(use, input, key())).statusCode).toBe(404);
    expect(await sizes()).toEqual([null]);
    expect((await list(admin)).templates.some((t) => t.id === id)).toBe(false);
    expect(app.db.select({ id: pages.id }).from(pages).where(eq(pages.workspaceId, space)).all()).toEqual([{ id: pageId }]);
    expect(page(pageId).contentJson).toBeNull();
    expect(app.db.select().from(pageCreationKeys).all()).toEqual([]);
  });

  it("replays an authorized copy after the source moves under Home but refuses a fresh copy", async () => {
    const id = await template();
    const input = { id, workspaceId: space };
    const headers = key();
    const copy = result(await admin.post(use, input, headers));
    const parentId = (await admin.get("/api/home")).json().pageId;
    expect((await admin.post(`/api/pages/${id}/move`, { workspaceId: page(parentId).workspaceId, parentId })).statusCode).toBe(200);
    expect(result(await admin.post(use, input, headers))).toBe(copy);
    expect((await admin.post(use, input, key())).statusCode).toBe(404);
  });

  it("lists readable templates and copies typed descendants, properties, and files while excluding unused drafts", async () => {
    const alice = await member();
    const workspaceId = await alice.personalWorkspace();
    const id = await template();
    const userId = await alice.id();
    await admin.put("/api/admin/settings", { pageTypes: { notebook: true } });
    const child = (await admin.post("/api/pages", { workspaceId: space, parentId: id, pageType: "notebook", title: "Notes" })).json().page.id;
    const original = await attach(id);
    const draft = await attach(id);
    app.db.$client.prepare("INSERT INTO mobile_cover_drafts(attachment_id, session_id, expires_at) VALUES (?, 'session', ?)").run(draft, Date.now() + 60000);
    expect((await list(alice)).templates.some((t) => t.id === id)).toBe(false);
    expect((await alice.post(use, { id, workspaceId })).statusCode).toBe(404);
    await admin.put(`/api/pages/${id}/shares`, { userId, role: "viewer" });
    expect((await list(alice)).templates).toContainEqual({ id, source: "space", name: "Template", icon: "🚀", category: null, description: "", contents: [] });
    const headers = key();
    const submit = () => alice.post(use, { id, workspaceId }, headers);
    const root = result(await submit());
    expect(result(await submit())).toBe(root);
    expect(page(root)).toMatchObject({ title: "Template", propertiesView: "hidden", template: false, workspaceId, createdBy: userId });
    expect(children(root)).toHaveLength(1);
    const [notebook] = children(root);
    expect(notebook.id).not.toBe(child);
    expect(notebook.pageType).toBe("notebook");
    expect((await alice.get(`/api/pages/${notebook.id}/body`)).statusCode).toBe(200);
    expect(JSON.stringify(page(root).contentJson)).toContain(notebook.id);
    const files = app.db.select().from(attachments).where(eq(attachments.pageId, root)).all();
    expect(files).toHaveLength(1);
    expect(files[0].id).not.toBe(original);
    expect(await fileStore(app.config.dataDir).read(files[0].id)).toEqual(Buffer.from("body"));
    await admin.delete(`/api/pages/${id}/shares/${userId}`);
    expect((await list(alice)).templates.some((t) => t.id === id)).toBe(false);
    expect((await alice.post(use, { id, workspaceId }, key())).statusCode).toBe(404);
  });

  it("rechecks external synced content even when the template itself is still shared", async () => {
    const alice = await member();
    const userId = await alice.id();
    const pageId = await alice.createPage(await alice.personalWorkspace(), "Target");
    const id = await template();
    const host = await admin.createPage(space, "Private source");
    const sourceId = (await admin.post(`/api/pages/${host}/synced-blocks`, {})).json().id;
    writeInitialContent(app.db, id, { type: "doc", content: [{ type: "syncedBlock", attrs: { sourceId } }] });
    await admin.put(`/api/pages/${id}/shares`, { userId, role: "viewer" });
    const headers = key();
    const submit = () => alice.post(use, { id, pageId }, headers);
    expect((await submit()).statusCode).toBe(404);
    await admin.put(`/api/pages/${host}/shares`, { userId, role: "viewer" });
    await attach(id);
    const sizes = whileStaging(async () => {
      await admin.delete(`/api/pages/${host}/shares/${userId}`);
    });
    expect((await submit()).statusCode).toBe(404);
    expect(await sizes()).toEqual([null]);
    expect(page(pageId).contentJson).toBeNull();
    vi.restoreAllMocks();
    await admin.put(`/api/pages/${host}/shares`, { userId, role: "viewer" });
    expect(result(await submit())).toBe(pageId);
    expect(page(pageId).contentJson).toEqual(page(id).contentJson);
  });

  it.each(["root", "apply"])("commits one %s and removes duplicate files when retries overlap", async (mode) => {
    const id = await template();
    await admin.createPage(space, "Child", id);
    await attach(id);
    const target = await admin.createPage(space, "");
    let release!: () => void;
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    let count = 0;
    const sizes = whileStaging(() => {
      if (++count === 2) release();
      return both;
    });
    const headers = key();
    const input = mode === "root" ? { id, workspaceId: space } : { id, pageId: target };
    const submit = () => admin.post(use, input, headers);
    const [first, second] = (await Promise.all([submit(), submit()])).map(result);
    expect(second).toBe(first);
    expect(children(first)).toHaveLength(1);
    if (mode === "apply") expect(page(first)).toMatchObject({ id: target, title: "", icon: null, cover: null, propertiesView: "hidden" });
    expect(await sizes()).toEqual(expect.arrayContaining([4, null]));
    expect(app.db.select().from(pageCreationKeys).all()).toHaveLength(1);
    expect((await admin.post(use, { ...input, id: "builtin:wiki" }, headers)).json().error).toBe("idempotency_key_reused");
  });

  it.each(["session", "source", "destination", "type", "lock", "edit"])("rechecks %s after file staging, with no partial changes", async (reason) => {
    const id = await template();
    const alice = await member();
    const userId = await alice.id();
    const pageId = await admin.createPage(space, "Target");
    await admin.put(`/api/pages/${id}/shares`, { userId, role: "viewer" });
    await admin.put(`/api/pages/${pageId}/shares`, { userId, role: "editor" });
    if (reason === "type") {
      await admin.put("/api/admin/settings", { pageTypes: { whiteboard: true } });
      await admin.post("/api/pages", { workspaceId: space, parentId: id, pageType: "whiteboard" });
    }
    await attach(id);
    const editor = await app.collab.openDirectConnection(pageId);
    try {
      const sizes = whileStaging(async () => {
        if (reason === "session") app.db.delete(sessions).where(eq(sessions.userId, userId)).run();
        if (reason === "source" || reason === "destination") await admin.delete(`/api/pages/${reason === "source" ? id : pageId}/shares/${userId}`);
        if (reason === "type") await admin.put("/api/admin/settings", { pageTypes: { whiteboard: false } });
        if (reason === "lock") await admin.patch("/api/pages/" + pageId, { locked: true });
        if (reason === "edit") await editor.transact((doc) => setProsemirrorJSON(doc, document("Live typing")));
      });
      const res = await alice.post(use, { id, pageId }, key());
      expect(res.statusCode, res.body).toBe({ session: 401, source: 404, destination: 404, type: 409, lock: 423, edit: 409 }[reason]);
      expect(readContent(app.collab, app.db, pageId)).toEqual(reason === "edit" ? document("Live typing") : { type: "doc", content: [] });
      expect(await sizes()).toEqual([null]);
      expect(children(pageId)).toEqual([]);
      expect(app.db.select().from(pageCreationKeys).all()).toEqual([]);
    } finally {
      await editor.disconnect();
    }
  });

  it.each(["space", "builtin"])("rolls back the %s tree, live replacement, files and receipt on a late failure", async (source) => {
    const id = source === "space" ? await template() : "builtin:wiki";
    if (source === "space") {
      await attach(id);
      await admin.createPage(space, "Child", id);
    }
    const pageId = await admin.createPage(space, "Target");
    const editor = await app.collab.openDirectConnection(pageId);
    const sizes = whileStaging(() => {});
    const stored = vi.spyOn(app.collab.storeHooks, "onStored");
    const headers = key();
    const submit = () => admin.post(use, { id, pageId }, headers);
    try {
      app.db.$client.exec("CREATE TEMP TRIGGER fail_gallery AFTER INSERT ON page_creation_keys BEGIN SELECT RAISE(ABORT, 'rollback'); END");
      expect((await submit()).statusCode).toBe(500);
      expect(readContent(app.collab, app.db, pageId).content).toEqual([]);
      expect(page(pageId).contentState).toBeNull();
      expect(children(pageId)).toEqual([]);
      expect(stored).not.toHaveBeenCalled();
      expect(await sizes()).toEqual(source === "space" ? [null] : []);
      expect(app.db.select().from(pageCreationKeys).all()).toEqual([]);
      app.db.$client.exec("DROP TRIGGER fail_gallery");
      expect(result(await submit())).toBe(pageId);
      expect(readContent(app.collab, app.db, pageId)).toEqual(page(pageId).contentJson);
      expect(stored).toHaveBeenCalledWith(pageId, page(pageId).contentJson);
    } finally {
      await editor.disconnect();
    }
  });
});
