import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { SyncedBlockInfo, SyncedBlockSummary } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import { favorites, pagePermissions, pages } from "../src/db/schema.js";
import { writeContent, type ProseMirrorNode } from "../src/collab.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let ws: string;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  ws = await boris.personalWorkspace();
});

const doc = (...content: ProseMirrorNode[]): ProseMirrorNode => ({ type: "doc", content });
const para = (text: string): ProseMirrorNode => ({ type: "paragraph", content: [{ type: "text", text }] });
const synced = (sourceId: string): ProseMirrorNode => ({ type: "syncedBlock", attrs: { sourceId } });

/** A synced block made in `host` from the given blocks, and shown there. */
async function makeSynced(c: Client, host: string, ...content: ProseMirrorNode[]) {
  const res = await c.post(`/api/pages/${host}/synced-blocks`, { content });
  expect(res.statusCode, res.body).toBe(200);
  const id = res.json().id as string;
  await writeContent(app.collab, app.db, host, doc(para("Avant"), synced(id)));
  return id;
}
const info = async (c: Client, id: string) => {
  const res = await c.get(`/api/synced-blocks/${id}`);
  return res.statusCode === 200 ? (res.json().block as SyncedBlockInfo) : null;
};

describe("synced blocks", () => {
  it("keep their content in a hidden page under the page where they were made", async () => {
    const office = await boris.createPage(ws, "Bureau");
    const id = await makeSynced(boris, office, para("Wi-Fi : nibloft-invites"));
    const row = app.db.select().from(pages).where(eq(pages.id, id)).get()!;
    expect(row).toMatchObject({ kind: "block", parentId: office, workspaceId: ws });
    expect(row.contentText).toBe("Wi-Fi : nibloft-invites");
    // Not a page of the tree, nor of the library.
    const tree = (await boris.get(`/api/workspaces/${ws}/pages`)).json().pages as { id: string }[];
    expect(tree.map((p) => p.id)).toEqual([office]);

    // Shown in a second page: both are listed.
    const kitchen = await boris.createPage(ws, "Cuisine");
    await writeContent(app.collab, app.db, kitchen, doc(synced(id)));
    const block = (await info(boris, id))!;
    expect(block.host).toMatchObject({ id: office, title: "Bureau" });
    expect(block.role).toBe("full");
    expect(JSON.stringify(block.content)).toContain("nibloft-invites");
    expect(block.pages.map((p) => p.title).sort()).toEqual(["Bureau", "Cuisine"]);

    // Removed from one page: the other still shows it.
    await writeContent(app.collab, app.db, office, doc(para("Avant")));
    expect((await info(boris, id))!.pages.map((p) => p.title)).toEqual(["Cuisine"]);
  });

  it("can be made of link chips and cards, and what a page returns can be written back", async () => {
    const page = await boris.createPage(ws, "Links");
    const links = [
      { type: "paragraph", content: [{ type: "linkChip", attrs: { href: "https://example.com", title: "Example", icon: "📘" } }] },
      { type: "linkCards", attrs: { cards: [{ href: "https://a.example", title: "Alpha", description: "", image: null, icon: null }] } },
    ];
    const id = await makeSynced(boris, page, ...links);
    expect((await info(boris, id))!.content).toEqual(doc(...links));

    await writeContent(app.collab, app.db, page, doc(...links));
    const { content } = (await boris.get(`/api/pages/${page}/content?format=json`)).json();
    expect(content).toEqual(doc(...links));
    const back = await boris.put(`/api/pages/${page}/content`, { content });
    expect(back.statusCode, back.body).toBe(200);
    expect((await boris.get(`/api/pages/${page}/content?format=json`)).json().content).toEqual(content);
  });

  it("start with an empty line, and only in pages one can edit", async () => {
    const page = await boris.createPage(ws, "Notes");
    const empty = (await boris.post(`/api/pages/${page}/synced-blocks`, {})).json().id as string;
    expect((await info(boris, empty))!.content).toEqual(doc({ type: "paragraph" }));
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    await boris.put(`/api/pages/${page}/shares`, { userId: await alice.id(), role: "viewer" });
    expect((await alice.post(`/api/pages/${page}/synced-blocks`, {})).statusCode).toBe(404);
    // Locked pages don't get new ones either.
    await boris.patch(`/api/pages/${page}`, { locked: true });
    expect((await boris.post(`/api/pages/${page}/synced-blocks`, {})).statusCode).toBe(423);
  });

  it("can't be read without access to the page where they live", async () => {
    const secret = await boris.createPage(ws, "Privé");
    const id = await makeSynced(boris, secret, para("Code de la porte : 1234"));
    const shared = await boris.createPage(ws, "Partagé");
    await writeContent(app.collab, app.db, shared, doc(para("Bonjour"), synced(id)));
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    await boris.put(`/api/pages/${shared}/shares`, { userId: await alice.id(), role: "editor" });

    expect(await info(alice, id)).toBeNull();
    // The Markdown of the page says so instead of showing it; Boris's has it.
    const markdown = (await alice.get(`/api/pages/${shared}/content`)).json().markdown as string;
    expect(markdown).toContain("Pas d'accès à ce contenu");
    expect(markdown).not.toContain("1234");
    expect((await boris.get(`/api/pages/${shared}/content`)).json().markdown).toContain("Code de la porte : 1234");
    // Nor offered by "/synced", nor found by the search.
    expect((await alice.get("/api/synced-blocks")).json().blocks).toEqual([]);
    expect((await alice.get("/api/search?q=porte")).json().results).toEqual([]);

    // Once the page is shared with her, she can.
    await boris.put(`/api/pages/${secret}/shares`, { userId: await alice.id(), role: "viewer" });
    expect((await info(alice, id))!.role).toBe("viewer");
  });

  it("are listed by /synced, and found by the search under the page where they live", async () => {
    const office = await boris.createPage(ws, "Bureau");
    const id = await makeSynced(boris, office, para("Horaires d'ouverture : 9h-18h"));
    const other = await boris.createPage(ws, "Accueil");
    await makeSynced(boris, other, para("Numéros utiles"));

    const all = (await boris.get("/api/synced-blocks")).json().blocks as SyncedBlockSummary[];
    expect(all.map((b) => b.preview).sort()).toEqual(["Horaires d'ouverture : 9h-18h", "Numéros utiles"]);
    const found = (await boris.get("/api/synced-blocks?q=horaires")).json().blocks as SyncedBlockSummary[];
    expect(found).toEqual([expect.objectContaining({ id, host: expect.objectContaining({ id: office, title: "Bureau" }) })]);
    // By the title of its page too.
    expect(((await boris.get("/api/synced-blocks?q=accueil")).json().blocks as SyncedBlockSummary[]).map((b) => b.preview)).toEqual(["Numéros utiles"]);

    const results = (await boris.get("/api/search?q=ouverture")).json().results as { id: string; title: string; snippet: string }[];
    expect(results).toEqual([expect.objectContaining({ id: office, title: "Bureau" })]);
    expect(results[0]!.snippet).toContain("ouverture");
  });

  it("list a link they hold under the page where they live", async () => {
    const target = await boris.createPage(ws, "Contacts");
    const office = await boris.createPage(ws, "Bureau");
    const id = await makeSynced(boris, office, { type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: target, title: "Contacts" } }] });
    expect(id).toBeTruthy();
    const backlinks = (await boris.get(`/api/pages/${target}/backlinks`)).json().pages as { id: string }[];
    expect(backlinks.map((p) => p.id)).toEqual([office]);
  });

  it("checks the host before showing a readable synced block in backlinks or search", async () => {
    const target = await boris.createPage(ws, "Contacts");
    const office = await boris.createPage(ws, "Private office");
    const block = await makeSynced(boris, office, {
      type: "paragraph",
      content: [{ type: "text", text: "Planning stationery " }, { type: "pageLink", attrs: { pageId: target, title: "Contacts" } }],
    });
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    const userId = await alice.id();
    await boris.put(`/api/pages/${target}/shares`, { userId, role: "viewer" });
    // The block can have a direct grant even when its host is private.
    app.db.insert(pagePermissions).values({ pageId: block, userId, role: "viewer" }).run();
    const backlinks = async () => (await alice.get(`/api/pages/${target}/backlinks`)).json().pages;
    const search = async () => (await alice.get("/api/search?q=stationery")).json().results;
    expect(await backlinks()).toEqual([]);
    expect(await search()).toEqual([]);
    await boris.put(`/api/pages/${office}/shares`, { userId, role: "viewer" });
    expect(await backlinks()).toEqual([expect.objectContaining({ id: office, excerpt: "Planning stationery Contacts" })]);
    expect(await search()).toEqual([expect.objectContaining({ id: office, title: "Private office" })]);
  });

  it("omits inaccessible page links from the preview and its search", async () => {
    const office = await boris.createPage(ws, "Bureau");
    const secret = await boris.createPage(ws, "Field notes");
    const id = await makeSynced(boris, office, {
      type: "paragraph",
      content: [
        { type: "text", text: "See " },
        { type: "pageLink", attrs: { pageId: secret, title: "Field notes" } },
      ],
    });
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    const userId = await alice.id();
    expect((await boris.put(`/api/pages/${office}/shares`, { userId, role: "viewer" })).statusCode).toBe(200);

    expect((await alice.get("/api/synced-blocks")).json().blocks).toEqual([expect.objectContaining({ id, preview: "See" })]);
    expect((await alice.get("/api/synced-blocks?q=field")).json().blocks).toEqual([]);
    expect((await alice.get("/api/search?q=field")).json().results).toEqual([]);
    expect((await boris.get("/api/synced-blocks?q=field")).json().blocks).toEqual([expect.objectContaining({ id, preview: "See Field notes" })]);
  });

  it("are written out in exports and public pages", async () => {
    const office = await boris.createPage(ws, "Bureau");
    const id = await makeSynced(boris, office, para("Adresse : 1 rue des Lilas"));
    const page = await boris.createPage(ws, "Infos");
    await writeContent(app.collab, app.db, page, doc(synced(id), para("Fin")));

    const link = (await boris.put(`/api/pages/${page}/public-link`, { includeSubpages: false })).json().link;
    const pub = new Client(app);
    const content = (await pub.get(`/api/public/${link.token}/pages/${page}`)).json().page.content as ProseMirrorNode;
    expect(content.content!.map((n) => n.type)).toEqual(["paragraph", "paragraph"]);
    expect(JSON.stringify(content)).toContain("1 rue des Lilas");

    // A public link made by someone who can't read the block doesn't publish it.
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    const page2 = await boris.createPage(ws, "Infos 2");
    await writeContent(app.collab, app.db, page2, doc(synced(id)));
    await boris.put(`/api/pages/${page2}/shares`, { userId: await alice.id(), role: "full" });
    const link2 = (await alice.put(`/api/pages/${page2}/public-link`, {})).json().link;
    const content2 = JSON.stringify((await pub.get(`/api/public/${link2.token}/pages/${page2}`)).json().page.content);
    expect(content2).not.toContain("Lilas");
    expect(content2).toMatch(/Pas d'accès à ce contenu|No access to this content/);

    // The export of the space has no file for the hidden page.
    const zip = await boris.get(`/api/workspaces/${ws}/export`);
    expect(zip.statusCode).toBe(200);
    expect(zip.rawPayload.toString("latin1")).not.toMatch(/Bureau\/[^/]*\.md/);
  });

  it("are copied with the pages they live in, as synced blocks of their own", async () => {
    const office = await boris.createPage(ws, "Bureau");
    const id = await makeSynced(boris, office, para("Règlement intérieur"));
    const res = await boris.post(`/api/pages/${office}/duplicate`, {});
    expect(res.statusCode, res.body).toBe(200);
    const copyId = res.json().page.id as string;
    const copy = app.db.select().from(pages).where(eq(pages.id, copyId)).get()!;
    const sourceId = (copy.contentJson as ProseMirrorNode).content!.find((n) => n.type === "syncedBlock")!.attrs!.sourceId as string;
    expect(sourceId).not.toBe(id);
    expect(app.db.select().from(pages).where(eq(pages.id, sourceId)).get()).toMatchObject({ kind: "block", parentId: copyId });
  });

  it("go to the trash with the page they live in", async () => {
    const office = await boris.createPage(ws, "Bureau");
    const id = await makeSynced(boris, office, para("Planning"));
    const kitchen = await boris.createPage(ws, "Cuisine");
    await writeContent(app.collab, app.db, kitchen, doc(synced(id)));
    expect((await boris.delete(`/api/pages/${office}`)).statusCode).toBe(200);
    expect(await info(boris, id)).toBeNull();
    expect((await boris.get(`/api/pages/${kitchen}/content`)).json().markdown).toContain("Pas d'accès à ce contenu");
    await boris.post(`/api/pages/${office}/restore`, {});
    expect((await info(boris, id))!.pages.map((p) => p.title).sort()).toEqual(["Bureau", "Cuisine"]);
  });
});

describe("the hidden page of a synced block", () => {
  /** A synced block in "Bureau", and another page beside it. */
  async function setup() {
    const office = await boris.createPage(ws, "Bureau");
    const id = await makeSynced(boris, office, para("Planning"));
    const other = await boris.createPage(ws, "Cuisine");
    return { office, id, other };
  }
  const row = (id: string) => app.db.select().from(pages).where(eq(pages.id, id)).get();
  const refused = (res: Awaited<ReturnType<Client["get"]>>) => {
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json().error).toBe("not_found");
  };
  const trash = (id: string) => app.db.update(pages).set({ deletedAt: new Date(), deletedBy: null }).where(eq(pages.id, id)).run();

  it("can't be starred", async () => {
    const { id, other } = await setup();
    refused(await boris.put(`/api/favorites/${id}`, {}));
    expect((await boris.put(`/api/favorites/${other}`, {})).statusCode).toBe(200);
    expect((await boris.get("/api/favorites")).json().pages.map((p: { id: string }) => p.id)).toEqual([other]);
  });

  /** A star kept from before starring it was refused. */
  const starred = async (id: string) =>
    app.db
      .insert(favorites)
      .values({ userId: await boris.id(), pageId: id, position: 5 })
      .run();

  it("is left out of the favourites, even starred before", async () => {
    const { id, other } = await setup();
    expect((await boris.put(`/api/favorites/${other}`, {})).statusCode).toBe(200);
    await starred(id);
    expect((await boris.get("/api/favorites")).json().pages.map((p: { id: string }) => p.id)).toEqual([other]);
  });

  it("can't be unstarred", async () => {
    const { id } = await setup();
    await starred(id);
    refused(await boris.delete(`/api/favorites/${id}`));
  });

  it("can't be reordered among favourites", async () => {
    const { id, other } = await setup();
    expect((await boris.put(`/api/favorites/${other}`, {})).statusCode).toBe(200);
    await starred(id);
    refused(await boris.post("/api/favorites/order", { pageIds: [id, other] }));
  });

  it("doesn't go to the trash on its own", async () => {
    const { id } = await setup();
    refused(await boris.delete(`/api/pages/${id}`));
    expect(row(id)!.deletedAt).toBeNull();
  });

  it("isn't listed in the trash on its own", async () => {
    const { id } = await setup();
    trash(id);
    expect((await boris.get(`/api/workspaces/${ws}/trash`)).json().pages).toEqual([]);
  });

  it("can't be restored on its own", async () => {
    const { id } = await setup();
    trash(id);
    refused(await boris.post(`/api/pages/${id}/restore`, {}));
    expect(row(id)!.deletedAt).not.toBeNull();
  });

  it("can't be deleted for good on its own", async () => {
    const { id } = await setup();
    trash(id);
    refused(await boris.delete(`/api/pages/${id}/permanent`));
    expect(row(id)).toBeDefined();
  });

  it("can't be moved, in its space or to another", async () => {
    const { office, id, other } = await setup();
    const elsewhere = (await boris.post("/api/workspaces", { name: "Ailleurs" })).json().workspace.id as string;
    refused(await boris.post(`/api/pages/${id}/move`, { parentId: null }));
    refused(await boris.post(`/api/pages/${id}/move`, { parentId: other }));
    refused(await boris.post(`/api/pages/${id}/move`, { parentId: office, index: 0 }));
    refused(await boris.post(`/api/pages/${id}/move`, { workspaceId: elsewhere, parentId: null }));
    expect(row(id)).toMatchObject({ parentId: office, workspaceId: ws });
  });

  it("doesn't take pages in", async () => {
    const { id, other } = await setup();
    refused(await boris.post(`/api/pages/${other}/move`, { parentId: id }));
    expect(row(other)).toMatchObject({ parentId: null });
  });

  it("isn't copied on its own", async () => {
    const { id } = await setup();
    const before = app.db.select().from(pages).all().length;
    refused(await boris.post(`/api/pages/${id}/duplicate`, {}));
    expect(app.db.select().from(pages).all().length).toBe(before);
  });

  it("is copied, moved and restored with the page holding it", async () => {
    const { office, id, other } = await setup();
    const copy = await boris.post(`/api/pages/${office}/duplicate`, {});
    expect(copy.statusCode, copy.body).toBe(200);
    const copied = app.db.select().from(pages).where(eq(pages.parentId, copy.json().page.id)).all();
    expect(copied.map((p) => p.kind)).toEqual(["block"]);

    expect((await boris.post(`/api/pages/${office}/move`, { parentId: other })).statusCode).toBe(200);
    expect(row(id)).toMatchObject({ parentId: office, workspaceId: ws });
    const elsewhere = (await boris.post("/api/workspaces", { name: "Ailleurs" })).json().workspace.id as string;
    const moved = await boris.post(`/api/pages/${office}/move`, { workspaceId: elsewhere, parentId: null });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(row(id)).toMatchObject({ parentId: office, workspaceId: elsewhere });

    expect((await boris.delete(`/api/pages/${office}`)).statusCode).toBe(200);
    expect((await boris.post(`/api/pages/${office}/restore`, {})).statusCode).toBe(200);
    expect(row(office)!.deletedAt).toBeNull();
    expect(row(id)!.deletedAt).toBeNull();
    expect(JSON.stringify((await info(boris, id))!.content)).toContain("Planning");
  });

  it("still goes with the page holding it, deleted for good included", async () => {
    const { office, id } = await setup();
    expect((await boris.delete(`/api/pages/${office}`)).statusCode).toBe(200);
    expect((await boris.get(`/api/workspaces/${ws}/trash`)).json().pages.map((p: { id: string }) => p.id)).toEqual([office]);
    expect((await boris.delete(`/api/pages/${office}/permanent`)).statusCode).toBe(200);
    expect(row(id)).toBeUndefined();
  });
});
