import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { appendContent, readContent } from "../src/collab.js";
import { attachments, commentThreads, databaseProperties, pages, syncChanges, workspaceMembers, workspaces } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import { applyChanges, changesSince, type SyncChange, type SyncColumn, type SyncPage } from "../src/sync.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

// "server" is a Nibloft server; "local" the desktop app's own Nibloft, with the same space.
let server: FastifyInstance;
let local: FastifyInstance;
let onServer: Client;
let onLocal: Client;
let ws: string;
let pulled = 0;
let pushed = 0;
const PEER = "local-peer-0001";

async function sync(): Promise<{ pulled: number; pushed: number }> {
  let fromServer = 0;
  for (;;) {
    const res = await onServer.get(`/api/sync/${ws}/changes?since=${pulled}&peer=${PEER}`);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { seq: number; more: boolean; changes: SyncChange[] };
    fromServer += await applyChanges(local.db, local.collab, ws, "server", body.changes);
    pulled = body.seq;
    if (!body.more) break;
  }
  const mine = changesSince(local.db, ws, pushed, "server", 10_000);
  const res = await onServer.post(`/api/sync/${ws}/push`, { peer: PEER, changes: mine.changes });
  expect(res.statusCode, res.body).toBe(200);
  pushed = mine.seq;
  return { pulled: fromServer, pushed: res.json().applied };
}

const doc = (text: string) => [{ type: "paragraph", content: [{ type: "text", text }] }];
const textOf = (app: FastifyInstance, id: string) => JSON.stringify(readContent(app.collab, app.db, id));

beforeEach(async () => {
  pulled = pushed = 0;
  server = await makeApp();
  onServer = await setupAdmin(server);
  local = await makeApp();
  onLocal = await setupAdmin(local);
  // The space exists on both sides, with the same id (the desktop app creates it when linking).
  const shared = await onServer.post("/api/workspaces", { name: "Famille" });
  ws = shared.json().workspace.id;
  const me = await onLocal.id();
  local.db.insert(workspaces).values({ id: ws, name: "Famille", kind: "shared", createdBy: me }).run();
  local.db.insert(workspaceMembers).values({ workspaceId: ws, userId: me, role: "owner" }).run();
});

describe("sync between a server and the desktop app", () => {
  it("brings pages, content, databases, columns, views and rows from the server", async () => {
    const page = (await onServer.post("/api/pages", { workspaceId: ws, title: "Courses", parentId: null })).json().page.id;
    await onServer.put(`/api/pages/${page}/content`, { markdown: "Lait, œufs" });
    const d = (await onServer.post("/api/databases", { workspaceId: ws, parentId: null, title: "Factures" })).json().database;
    const amount = (await onServer.post(`/api/databases/${d.id}/properties`, { name: "Montant", type: "number" })).json().property;
    await onServer.post(`/api/databases/${d.id}/rows`, { values: { [d.properties[0].id]: "EDF", [amount.id]: 120 } });

    await sync();

    expect((await onLocal.get(`/api/pages/${page}`)).json().page.title).toBe("Courses");
    expect(textOf(local, page)).toContain("Lait, œufs");
    const there = (await onLocal.get(`/api/databases/${d.id}`)).json().database;
    expect(there.properties.map((p: { name: string }) => p.name)).toContain("Montant");
    expect(there.views).toHaveLength(1);
    expect(there.rows).toEqual([expect.objectContaining({ title: "EDF", values: expect.objectContaining({ [amount.id]: 120 }) })]);
  });

  it("merges changes made on both sides while apart", async () => {
    const d = (await onServer.post("/api/databases", { workspaceId: ws, parentId: null, title: "Tâches" })).json().database;
    const a = (await onServer.post(`/api/databases/${d.id}/properties`, { name: "A", type: "text" })).json().property;
    const b = (await onServer.post(`/api/databases/${d.id}/properties`, { name: "B", type: "text" })).json().property;
    const row = (await onServer.post(`/api/databases/${d.id}/rows`, { values: { [d.properties[0].id]: "Ligne" } })).json().row;
    const page = (await onServer.post("/api/pages", { workspaceId: ws, title: "Notes", parentId: null })).json().page.id;
    await sync();

    // Apart: each side changes something different, and both write in the same page.
    await onLocal.patch(`/api/pages/${page}`, { title: "Notes de la maison" });
    await onLocal.patch(`/api/databases/${d.id}/rows/${row.id}`, { values: { [b.id]: "écrit sur l'ordinateur" } });
    await appendContent(local.collab, local.db, page, doc("Paragraphe de l'ordinateur"));
    await onServer.patch(`/api/databases/${d.id}/rows/${row.id}`, { values: { [a.id]: "écrit sur le serveur" } });
    await appendContent(server.collab, server.db, page, doc("Paragraphe du serveur"));

    await sync();
    await sync();

    for (const [client, app] of [
      [onServer, server],
      [onLocal, local],
    ] as const) {
      expect((await client.get(`/api/pages/${page}`)).json().page.title).toBe("Notes de la maison");
      const values = (await client.get(`/api/databases/${d.id}`)).json().database.rows[0].values;
      expect(values[a.id]).toBe("écrit sur le serveur");
      expect(values[b.id]).toBe("écrit sur l'ordinateur");
      expect(textOf(app, page)).toContain("Paragraphe de l'ordinateur");
      expect(textOf(app, page)).toContain("Paragraphe du serveur");
    }
  });

  it("keeps the latest change of a cell edited on both sides", async () => {
    const d = (await onServer.post("/api/databases", { workspaceId: ws, parentId: null, title: "Budget" })).json().database;
    const row = (await onServer.post(`/api/databases/${d.id}/rows`, { values: { [d.properties[0].id]: "Avant" } })).json().row;
    await sync();
    await onServer.patch(`/api/databases/${d.id}/rows/${row.id}`, { values: { [d.properties[0].id]: "Serveur" } });
    await new Promise((r) => setTimeout(r, 5));
    await onLocal.patch(`/api/databases/${d.id}/rows/${row.id}`, { values: { [d.properties[0].id]: "Ordinateur, plus tard" } });
    await sync();
    await sync();
    for (const client of [onServer, onLocal]) {
      expect((await client.get(`/api/databases/${d.id}`)).json().database.rows[0].title).toBe("Ordinateur, plus tard");
    }
  });

  it("sends pages made on the computer, and deletions both ways", async () => {
    const mine = (await onLocal.post("/api/pages", { workspaceId: ws, title: "Écrit hors ligne", parentId: null })).json().page.id;
    const theirs = (await onServer.post("/api/pages", { workspaceId: ws, title: "À jeter", parentId: null })).json().page.id;
    await sync();
    expect((await onServer.get(`/api/pages/${mine}`)).json().page.title).toBe("Écrit hors ligne");

    // To the trash, then deleted for good on the server.
    await onServer.delete(`/api/pages/${theirs}`);
    await sync();
    expect((await onLocal.get(`/api/pages/${theirs}`)).statusCode).toBe(404);
    expect((await onServer.delete(`/api/pages/${theirs}/permanent`)).statusCode).toBe(200);
    await sync();
    expect(
      local.db
        .select()
        .from(syncChanges)
        .where(eq(syncChanges.entityId, theirs))
        .all()
        .some((c) => c.deleted),
    ).toBe(true);
  });

  it("doesn't send changes back where they came from", async () => {
    const page = (await onServer.post("/api/pages", { workspaceId: ws, title: "Une page", parentId: null })).json().page.id;
    await onServer.put(`/api/pages/${page}/content`, { markdown: "Texte" });
    await onLocal.post("/api/pages", { workspaceId: ws, title: "Une autre", parentId: null });
    await sync();
    await sync();
    expect(await sync()).toEqual({ pulled: 0, pushed: 0 });
  });

  it("only takes a pusher's own comments on a server", async () => {
    const alice = await inviteUser(server, onServer, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    const aliceId = await alice.id();
    await onServer.put(`/api/workspaces/${ws}/members`, { userId: aliceId, role: "editor" });
    const page = (await onServer.post("/api/pages", { workspaceId: ws, title: "Notes", parentId: null })).json().page.id;
    const thread = (await alice.post(`/api/pages/${page}/comments`, { body: "De Alice" })).json().thread;
    const now = Date.now() + 1000;
    const forged: SyncChange[] = [
      {
        entity: "comment",
        id: thread.comments[0].id,
        data: { id: thread.comments[0].id, threadId: thread.id, authorId: aliceId, body: "Changé", editedAt: now, createdAt: now, syncClock: now },
      },
      {
        entity: "comment",
        id: "c-forged-1",
        data: { id: "c-forged-1", threadId: thread.id, authorId: aliceId, body: "Pas Alice", editedAt: null, createdAt: now, syncClock: now },
      },
    ];
    const res = await onServer.post(`/api/sync/${ws}/push`, { peer: PEER, changes: forged });
    expect(res.json().applied).toBe(0);
    const del = await onServer.post(`/api/sync/${ws}/push`, { peer: PEER, changes: [{ entity: "comment", id: thread.comments[0].id, deleted: true }] });
    expect(del.json().applied).toBe(0);
    const after = (await onServer.get(`/api/pages/${page}/comments`)).json().threads[0].comments;
    expect(after.map((c: { body: string }) => c.body)).toEqual(["De Alice"]);
  });

  it("takes a file only under an attachment id", async () => {
    const put = (id: string) => onServer.request("PUT", `/api/sync/${ws}/attachments/${id}`, Buffer.from("x"), { "content-type": "application/octet-stream" });
    expect((await put("..%2F..%2Fnibloft.db")).statusCode).toBe(400);
    expect((await put("6f1c1f5e-1d2b-4c3a-9e8f-0123456789ab")).statusCode).toBe(200);
  });

  it("is closed to people outside the space", async () => {
    const alice = await inviteUser(server, onServer, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    expect((await alice.get(`/api/sync/${ws}/changes`)).statusCode).toBe(404);
    expect((await alice.post(`/api/sync/${ws}/push`, { peer: "alice-peer-1", changes: [] })).statusCode).toBe(404);
    const put = await alice.request("PUT", `/api/sync/${ws}/attachments/6f1c1f5e-1d2b-4c3a-9e8f-0123456789ab`, Buffer.from("x"), {
      "content-type": "application/octet-stream",
    });
    expect(put.statusCode).toBe(404);
  });
});

describe("a push only reaches the space it is for", () => {
  // Mallory can read the shared space "Famille" (viewer) and owns her personal space, where she can push.
  let mallory: Client;
  let mine: string;
  let victim: { id: string; properties: { id: string; name: string }[]; views: { id: string }[] };
  let victimPage: string;
  const later = () => Date.now() + 60_000;

  const pageData = (over: Partial<SyncPage> & { id: string }): SyncPage => ({
    workspaceId: mine,
    parentId: null,
    kind: "page",
    title: "Sans titre",
    icon: null,
    fullWidth: false,
    cover: null,
    coverPosition: 50,
    position: 0,
    createdBy: null,
    createdAt: Date.now(),
    deletedAt: null,
    deletedBy: null,
    props: null,
    template: false,
    defaultTemplateId: null,
    fieldClock: { title: Date.now() },
    content: null,
    ...over,
  });
  const columnData = (over: Partial<SyncColumn> & { id: string; databaseId: string }): SyncColumn => ({
    name: "Colonne",
    type: "text",
    config: {},
    position: 0,
    createdAt: Date.now(),
    syncClock: later(),
    ...over,
  });
  const push = async (changes: SyncChange[]) => {
    const res = await mallory.post(`/api/sync/${mine}/push`, { peer: "mallory-peer-1", changes });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().applied as number;
  };
  const victimNow = async () => (await onServer.get(`/api/databases/${victim.id}`)).json().database;

  beforeEach(async () => {
    mallory = await inviteUser(server, onServer, { name: "Mallory", email: "mallory@example.com", password: "mallory-password" });
    await onServer.put(`/api/workspaces/${ws}/members`, { userId: await mallory.id(), role: "viewer" });
    mine = await mallory.personalWorkspace();
    victim = (await onServer.post("/api/databases", { workspaceId: ws, parentId: null, title: "Comptes" })).json().database;
    await onServer.post(`/api/databases/${victim.id}/properties`, { name: "Montant", type: "number" });
    await onServer.post(`/api/databases/${victim.id}/rows`, { values: { [victim.properties[0].id]: "Loyer" } });
    victim = await victimNow();
    victimPage = await onServer.createPage(ws, "Notes de la famille");
  });

  it("doesn't move a column or a view of another space's database", async () => {
    const own = (await mallory.post("/api/databases", { workspaceId: mine, parentId: null, title: "À moi" })).json().database.id;
    const [col] = victim.properties;
    const [view] = victim.views;
    const applied = await push([
      { entity: "property", id: col.id, data: columnData({ id: col.id, databaseId: own, name: "Volée" }) },
      { entity: "view", id: view.id, data: columnData({ id: view.id, databaseId: own, name: "Volée", type: "table" }) },
    ]);
    expect(applied).toBe(0);
    const after = await victimNow();
    expect(after.properties.map((p: { name: string }) => p.name)).toEqual(victim.properties.map((p) => p.name));
    expect(after.views.map((v: { id: string }) => v.id)).toEqual([view.id]);
    expect((await mallory.get(`/api/databases/${own}`)).json().database.properties.map((p: { id: string }) => p.id)).not.toContain(col.id);
  });

  it("doesn't delete anything of another space", async () => {
    const applied = await push([
      { entity: "page", id: victimPage, deleted: true },
      { entity: "page", id: victim.id, deleted: true },
      { entity: "property", id: victim.properties[1].id, deleted: true },
      { entity: "view", id: victim.views[0].id, deleted: true },
    ]);
    expect(applied).toBe(0);
    expect((await onServer.get(`/api/pages/${victimPage}`)).statusCode).toBe(200);
    const after = await victimNow();
    expect(after.properties).toHaveLength(victim.properties.length);
    expect(after.views).toHaveLength(1);
    expect(after.rows).toHaveLength(1);
  });

  it("doesn't put a row, a template or a page under another space's page", async () => {
    const applied = await push([
      { entity: "page", id: "planted-row-1", data: pageData({ id: "planted-row-1", parentId: victim.id, kind: "row", title: "Fausse ligne" }) },
      { entity: "page", id: "planted-tpl-1", data: pageData({ id: "planted-tpl-1", parentId: victim.id, kind: "row", template: true, title: "Faux modèle" }) },
      { entity: "page", id: "planted-page-1", data: pageData({ id: "planted-page-1", parentId: victimPage, title: "Sous-page" }) },
    ]);
    expect(applied).toBe(0);
    const after = await victimNow();
    expect(after.rows.map((r: { title: string }) => r.title)).toEqual(["Loyer"]);
    expect(after.templates).toEqual([]);
    for (const id of ["planted-row-1", "planted-tpl-1", "planted-page-1"]) expect((await onServer.get(`/api/pages/${id}`)).statusCode).toBe(404);
  });

  it("keeps a page of its own space in it, and rows under databases", async () => {
    const own = await mallory.createPage(mine, "Brouillon");
    const plain = await mallory.createPage(mine, "Page simple");
    const current = changesSince(server.db, mine, 0, null, 1000).changes.find((c) => c.id === own && !c.deleted);
    if (!current || current.deleted || current.entity !== "page") throw new Error("no page");
    const t = later();
    const moved = { ...current.data, parentId: victimPage, title: "Renommé", fieldClock: { ...current.data.fieldClock, parentId: t, title: t } };
    expect(await push([{ entity: "page", id: own, data: moved }])).toBe(1);
    const page = (await mallory.get(`/api/pages/${own}`)).json().page;
    // The rename is kept, the move left out.
    expect(page.title).toBe("Renommé");
    expect(page.parentId).toBeNull();
    // A row only under a database.
    const rows = [
      { entity: "page" as const, id: "row-at-root", data: pageData({ id: "row-at-root", kind: "row" }) },
      { entity: "page" as const, id: "row-in-page", data: pageData({ id: "row-in-page", parentId: plain, kind: "row" }) },
    ];
    expect(await push(rows)).toBe(0);
    // Nor under itself.
    const child = await mallory.createPage(mine, "Enfant", own);
    const loop = { ...current.data, parentId: child, title: "Renommé", fieldClock: { ...current.data.fieldClock, parentId: later() + 1, title: t } };
    await push([{ entity: "page", id: own, data: loop }]);
    expect((await mallory.get(`/api/pages/${own}`)).json().page.parentId).toBeNull();
  });

  it("only links a relation to a database the pusher could link to", async () => {
    const own = (await mallory.post("/api/databases", { workspaceId: mine, parentId: null, title: "À moi" })).json().database.id;
    const secret = (await onServer.post("/api/databases", { workspaceId: await onServer.personalWorkspace(), parentId: null, title: "Secret" })).json()
      .database;
    const changes: SyncChange[] = [
      // A database she can't see.
      { entity: "property", id: "rel-secret", data: columnData({ id: "rel-secret", databaseId: own, type: "relation", config: { databaseId: secret.id } }) },
      // Two-way with a database she can only read.
      {
        entity: "property",
        id: "rel-twin",
        data: columnData({ id: "rel-twin", databaseId: own, type: "relation", config: { databaseId: victim.id, twinPropertyId: victim.properties[0].id } }),
      },
    ];
    expect(await push(changes)).toBe(0);
    // One-way to a database she can read is what the API allows too.
    const ok = columnData({ id: "rel-read", databaseId: own, type: "relation", config: { databaseId: victim.id } });
    expect(await push([{ entity: "property", id: "rel-read", data: ok }])).toBe(1);
  });

  it("puts what a push adds under the pusher's name, whoever it names", async () => {
    const boris = await onServer.id();
    const me = await mallory.id();
    const own = await mallory.createPage(mine, "Brouillon");
    const t = Date.now();
    const file = "0b8a4c1e-5d6f-4a7b-8c9d-0123456789ab";
    const upload = await mallory.request("PUT", `/api/sync/${mine}/attachments/${file}`, Buffer.from("x"), { "content-type": "application/octet-stream" });
    expect(upload.statusCode).toBe(200);
    const changes: SyncChange[] = [
      {
        entity: "page",
        id: "named-page-1",
        data: pageData({ id: "named-page-1", title: "Par Boris ?", createdBy: boris, deletedAt: t, deletedBy: boris, fieldClock: { title: t, deletedAt: t } }),
      },
      { entity: "attachment", id: file, data: { id: file, pageId: own, filename: "a.txt", mimeType: "text/plain", size: 1, createdBy: boris, createdAt: t } },
      {
        entity: "thread",
        id: "named-thread-1",
        data: {
          id: "named-thread-1",
          pageId: own,
          anchorStart: null,
          anchorEnd: null,
          quote: "",
          resolvedAt: t,
          resolvedBy: boris,
          createdAt: t,
          syncClock: t,
        },
      },
    ];
    expect(await push(changes)).toBe(3);
    const page = server.db.select().from(pages).where(eq(pages.id, "named-page-1")).get()!;
    expect([page.createdBy, page.deletedBy, page.updatedBy]).toEqual([me, me, me]);
    expect(server.db.select().from(attachments).where(eq(attachments.id, file)).get()!.createdBy).toBe(me);
    expect(server.db.select().from(commentThreads).where(eq(commentThreads.id, "named-thread-1")).get()!.resolvedBy).toBe(me);

    // A change of an existing page doesn't rename who trashed it either.
    const current = changesSince(server.db, mine, 0, null, 1000).changes.find((c) => c.id === own && !c.deleted);
    if (!current || current.deleted || current.entity !== "page") throw new Error("no page");
    const later_ = later();
    const trashed = { ...current.data, deletedAt: later_, deletedBy: boris, fieldClock: { ...current.data.fieldClock, deletedAt: later_, deletedBy: later_ } };
    expect(await push([{ entity: "page", id: own, data: trashed }])).toBe(1);
    expect(server.db.select().from(pages).where(eq(pages.id, own)).get()!.deletedBy).toBe(me);
  });

  it("checks a column turned into a relation like a new relation", async () => {
    const own = (await mallory.post("/api/databases", { workspaceId: mine, parentId: null, title: "À moi" })).json().database.id;
    const config = { databaseId: victim.id, twinPropertyId: victim.properties[0].id };
    expect(await push([{ entity: "property", id: "flip", data: columnData({ id: "flip", databaseId: own, type: "text", config }) }])).toBe(1);
    // A text column keeps no relation settings.
    expect(server.db.select().from(databaseProperties).where(eq(databaseProperties.id, "flip")).get()!.config).toEqual({});
    const relation = columnData({ id: "flip", databaseId: own, type: "relation", config, syncClock: later() + 1000 });
    expect(await push([{ entity: "property", id: "flip", data: relation }])).toBe(0);
    expect(server.db.select().from(databaseProperties).where(eq(databaseProperties.id, "flip")).get()!.type).toBe("text");
  });

  it("doesn't send the columns and views of a database moved to another space", async () => {
    const d = (await onServer.post("/api/databases", { workspaceId: ws, parentId: null, title: "Salaires" })).json().database;
    const col = (await onServer.post(`/api/databases/${d.id}/properties`, { name: "Montant", type: "number" })).json().property;
    expect((await onServer.post(`/api/pages/${d.id}/move`, { workspaceId: await onServer.personalWorkspace(), parentId: null })).statusCode).toBe(200);
    await onServer.patch(`/api/databases/${d.id}/properties/${col.id}`, { name: "Salaire (secret)" });
    const pulled = (await mallory.get(`/api/sync/${ws}/changes?since=0`)).json().changes as SyncChange[];
    const ofIt = pulled.filter((c) => (c.entity === "property" || c.entity === "view") && [col.id, ...d.views.map((v: { id: string }) => v.id)].includes(c.id));
    expect(ofIt.length).toBeGreaterThan(0);
    expect(ofIt.every((c) => c.deleted)).toBe(true);
  });

  it("only deletes for good pages in the trash, even with a token", async () => {
    const page = await mallory.createPage(mine, "Important");
    const child = await mallory.createPage(mine, "Dessous", page);
    const res = await mallory.post("/api/tokens", { name: "rw", workspaceIds: [mine], readOnly: false, expiresInDays: null });
    expect(res.statusCode, res.body).toBe(200);
    const token = res.json().token as string;
    const pushWithToken = (changes: SyncChange[]) =>
      mallory.request("POST", `/api/sync/${mine}/push`, { peer: "mallory-peer-1", changes }, { authorization: `Bearer ${token}` });
    // Still in use: to the trash, not away.
    expect((await pushWithToken([{ entity: "page", id: page, deleted: true }])).json().applied).toBe(1);
    const row = server.db.select().from(pages).where(eq(pages.id, page)).get()!;
    expect(row.deletedAt).not.toBeNull();
    expect(row.deletedBy).toBe(await mallory.id());
    // From the trash (and its subpage, through it), for good.
    expect(
      (
        await pushWithToken([
          { entity: "page", id: child, deleted: true },
          { entity: "page", id: page, deleted: true },
        ])
      ).json().applied,
    ).toBe(2);
    expect(server.db.select().from(pages).where(eq(pages.id, page)).get()).toBeUndefined();
    expect(server.db.select().from(pages).where(eq(pages.id, child)).get()).toBeUndefined();
  });

  it("only attaches a file its pusher uploaded for the space, and removes the files of pages deleted for good", async () => {
    const t = Date.now();
    const attach = (id: string, pageId: string): SyncChange => ({
      entity: "attachment",
      id,
      data: { id, pageId, filename: "c.txt", mimeType: "text/plain", size: 6, createdBy: null, createdAt: t },
    });
    const upload = (client: Client, space: string, id: string) =>
      client.request("PUT", `/api/sync/${space}/attachments/${id}`, Buffer.from("SECRET"), { "content-type": "application/octet-stream" });
    const own = await mallory.createPage(mine, "Butin");
    // Boris's file, uploaded for his space and not attached yet: not Mallory's to attach.
    const pending = "2b8a4c1e-5d6f-4a7b-8c9d-0123456789ab";
    expect((await upload(onServer, ws, pending)).statusCode).toBe(200);
    expect(await push([attach(pending, own)])).toBe(0);

    // Boris attaches a file to a page, then deletes the page for good from his computer: the file goes too.
    const contract = await onServer.createPage(ws, "Contrat");
    const file = "1b8a4c1e-5d6f-4a7b-8c9d-0123456789ab";
    expect((await upload(onServer, ws, file)).statusCode).toBe(200);
    const boris = (changes: SyncChange[]) => onServer.post(`/api/sync/${ws}/push`, { peer: PEER, changes });
    expect((await boris([attach(file, contract)])).json().applied).toBe(1);
    await onServer.delete(`/api/pages/${contract}`);
    expect((await boris([{ entity: "page", id: contract, deleted: true }])).json().applied).toBe(1);
    expect(await fileStore(server.config.dataDir).size(file)).toBeNull();
    // Nor can it be attached again by its id.
    expect(await push([attach(file, own)])).toBe(0);
    expect((await mallory.get(`/api/attachments/${file}`)).statusCode).toBe(404);
  });

  it("takes a database made offline in one push, rows before their database included", async () => {
    const d = "offline-db-1";
    const t = Date.now();
    const changes: SyncChange[] = [
      { entity: "page", id: "offline-sub-1", data: pageData({ id: "offline-sub-1", parentId: "offline-row-1", title: "Sous-page" }) },
      { entity: "page", id: "offline-row-1", data: pageData({ id: "offline-row-1", parentId: d, kind: "row", title: "Ligne", fieldClock: { title: t } }) },
      { entity: "page", id: d, data: pageData({ id: d, kind: "database", title: "Hors ligne" }) },
      { entity: "property", id: "offline-title-1", data: columnData({ id: "offline-title-1", databaseId: d, name: "Nom", type: "title" }) },
      { entity: "view", id: "offline-view-1", data: columnData({ id: "offline-view-1", databaseId: d, name: "Tableau", type: "table" }) },
    ];
    expect(await push(changes)).toBe(5);
    const there = (await mallory.get(`/api/databases/${d}`)).json().database;
    expect(there.properties.map((p: { name: string }) => p.name)).toEqual(["Nom"]);
    expect(there.views).toHaveLength(1);
    expect(there.rows.map((r: { title: string }) => r.title)).toEqual(["Ligne"]);
    expect((await mallory.get(`/api/pages/offline-sub-1`)).json().page.parentId).toBe("offline-row-1");
  });
});

describe("offline work in a space still syncs", () => {
  it("deletes for good on the server a page emptied from the computer's trash", async () => {
    const page = await onLocal.createPage(ws, "À jeter");
    await sync();
    await onLocal.delete(`/api/pages/${page}`);
    await sync();
    expect((await onServer.get(`/api/pages/${page}`)).statusCode).toBe(404);
    expect(server.db.select().from(pages).where(eq(pages.id, page)).get()!.deletedAt).not.toBeNull();
    expect((await onLocal.delete(`/api/pages/${page}/permanent`)).statusCode).toBe(200);
    await sync();
    expect(server.db.select().from(pages).where(eq(pages.id, page)).get()).toBeUndefined();
  });

  it("shows what was made on the computer as made by its person", async () => {
    const page = await onLocal.createPage(ws, "Écrit hors ligne");
    await sync();
    const boris = await onServer.id();
    const row = server.db.select().from(pages).where(eq(pages.id, page)).get()!;
    expect([row.createdBy, row.updatedBy]).toEqual([boris, boris]);
  });

  it("creates, changes and deletes a database, its columns and rows made on the computer", async () => {
    const d = (await onLocal.post("/api/databases", { workspaceId: ws, parentId: null, title: "Hors ligne" })).json().database;
    const amount = (await onLocal.post(`/api/databases/${d.id}/properties`, { name: "Montant", type: "number" })).json().property;
    const kept = (await onLocal.post(`/api/databases/${d.id}/rows`, { values: { [d.properties[0].id]: "Gardée", [amount.id]: 3 } })).json().row;
    const gone = (await onLocal.post(`/api/databases/${d.id}/rows`, { values: { [d.properties[0].id]: "Jetée" } })).json().row;
    const sub = await onLocal.createPage(ws, "Note de ligne", kept.id);
    await sync();
    let there = (await onServer.get(`/api/databases/${d.id}`)).json().database;
    const names = (db: { properties: { name: string }[] }) => db.properties.map((p) => p.name);
    expect(names(there)).toEqual(names((await onLocal.get(`/api/databases/${d.id}`)).json().database));
    expect(names(there)).toContain("Montant");
    expect(there.rows.map((r: { title: string }) => r.title).sort()).toEqual(["Gardée", "Jetée"]);
    expect((await onServer.get(`/api/pages/${sub}`)).json().page.parentId).toBe(kept.id);

    await onLocal.patch(`/api/databases/${d.id}/properties/${amount.id}`, { name: "Somme" });
    await onLocal.delete(`/api/pages/${gone.id}`);
    expect((await onLocal.delete(`/api/pages/${gone.id}/permanent`)).statusCode).toBe(200);
    await sync();
    there = (await onServer.get(`/api/databases/${d.id}`)).json().database;
    expect(names(there)).toContain("Somme");
    expect(names(there)).not.toContain("Montant");
    expect(there.rows.map((r: { title: string }) => r.title)).toEqual(["Gardée"]);

    expect((await onLocal.delete(`/api/databases/${d.id}/properties/${amount.id}`)).statusCode).toBe(200);
    await sync();
    there = (await onServer.get(`/api/databases/${d.id}`)).json().database;
    expect(names(there)).not.toContain("Somme");
    expect(names(there)).toEqual(names((await onLocal.get(`/api/databases/${d.id}`)).json().database));
  });
});
