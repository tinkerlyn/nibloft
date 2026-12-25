import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { tIn, type ButtonConfigInput, type DatabaseData, type PublicLinkInfo } from "@nibloft/shared";
import { writeContent, type ProseMirrorNode } from "../src/collab.js";
import {
  attachments,
  databaseProperties,
  databaseViews,
  invitations,
  pagePermissions,
  pages,
  publicForms,
  publicLinks,
  teams,
  workspaceOwnership,
} from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import * as policy from "../src/policy.js";
import { patchPolicy, readPolicy, workspaceScope, type PolicyScope } from "../src/policy.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

/**
 * Public links, public forms and guests, under the policy of whoever owns the space (policy.ts): what is refused when
 * a switch is off, for what exists already as for what is new, and what always keeps working.
 */

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let anon: Client;
let borisSpace: string;
let aliceSpace: string;
let mails: { to: string; subject: string; text: string }[];

beforeEach(async () => {
  mails = [];
  app = await makeApp(undefined, {}, { mailSender: async (m) => void mails.push(m) });
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  anon = new Client(app);
  borisSpace = await boris.personalWorkspace();
  aliceSpace = await alice.personalWorkspace();
});

afterEach(async () => {
  await app.close();
});

/** Changes the policy of the owner of this space, or of the instance. */
function setFeatures(owner: string | PolicyScope, features: Record<string, boolean | null>) {
  const scope = typeof owner === "string" ? workspaceScope(app.db, owner) : owner;
  return patchPolicy(app.db, scope, readPolicy(app.db, scope).revision, { features, reason: "test" });
}

const NOW = "2026-11-02T08:30";
const MISSING = "no-such-token";

/** All a visitor can tell from an answer: status, body and headers, without the clock and the rate limit's countdown. */
async function seen(method: string, url: string, body?: unknown, locale = "fr") {
  const res = await anon.request(method, url, body, { "accept-language": locale });
  const headers = Object.fromEntries(Object.entries(res.headers).filter(([name]) => name !== "date" && !name.startsWith("x-ratelimit-")));
  return { status: res.statusCode, body: res.body, headers };
}

/** The ordinary "not found" in this language, never kept by a browser. */
const unavailable = (locale: "fr" | "en" | "de") => ({
  status: 404,
  body: JSON.stringify({ error: "not_found", message: tIn(locale, "error.notFound") }),
  headers: expect.objectContaining({ "cache-control": "private, no-store" }),
});

async function attached(pageId: string, userId: string, filename = "photo.gif") {
  const id = randomUUID();
  const bytes = Buffer.from(`GIF89a ${filename}`);
  await fileStore(app.config.dataDir).putBuffer(id, bytes, "image/gif");
  app.db.insert(attachments).values({ id, pageId, filename, mimeType: "image/gif", size: bytes.length, createdBy: userId }).run();
  return id;
}

/** A space that belongs to a team, where Alice may write. Boris made it. */
async function teamSpace(name = "Équipe") {
  const space = (await boris.post("/api/workspaces", { name })).json().workspace.id as string;
  expect((await boris.put(`/api/workspaces/${space}/members`, { userId: await alice.id(), role: "editor" })).statusCode).toBe(200);
  const id = randomUUID();
  app.db.insert(teams).values({ id, name }).run();
  app.db.insert(workspaceOwnership).values({ workspaceId: space, teamId: id }).run();
  expect(workspaceScope(app.db, space)).toEqual({ kind: "team", id });
  return space;
}

describe("public links", () => {
  async function published(client = boris, space = borisSpace) {
    const page = await client.createPage(space, "Recette");
    const sub = await client.createPage(space, "Variante", page);
    const file = await attached(page, await client.id());
    const link = (await client.put(`/api/pages/${page}/public-link`, { includeSubpages: true })).json().link;
    return { page, sub, file, link };
  }

  const reads = ({ page, sub, file, link }: Awaited<ReturnType<typeof published>>) => [
    `/api/public/${link.token}`,
    `/api/public/${link.token}/pages/${page}`,
    `/api/public/${link.token}/pages/${sub}`,
    `/api/public/${link.token}/attachments/${file}`,
    `/api/public/${link.token}/attachments/${file}?w=64`,
  ];

  it("work as before while no policy says anything, caches included", async () => {
    const p = await published();
    const download = await anon.get(`/api/public/${p.link.token}/attachments/${p.file}`);
    expect(download.statusCode).toBe(200);
    expect(download.headers["cache-control"]).toBe("private, max-age=3600");
    expect((await anon.get(`/api/public/${p.link.token}`)).statusCode).toBe(200);
    expect(readPolicy(app.db, workspaceScope(app.db, borisSpace)).features).toEqual({});
  });

  it("stop for everyone without an account once the owner turns them off, files and cached copies included", async () => {
    const p = await published();
    for (const url of reads(p)) expect((await anon.get(url)).statusCode, url).toBe(200);
    // The owner's policy only speaks of the switch: the answers are no longer kept by browsers.
    setFeatures(borisSpace, { publicLinks: true });
    const kept = await anon.get(`/api/public/${p.link.token}/attachments/${p.file}`);
    expect(kept.statusCode).toBe(200);
    expect(kept.headers["cache-control"]).toBe("private, no-store");

    setFeatures(borisSpace, { publicLinks: false });
    for (const url of [...reads(p), `/api/public/${p.link.token}/pages/${p.page}/surface`]) {
      const res = await anon.get(url);
      expect(res.statusCode, url).toBe(404);
      expect(res.json(), url).toEqual({ error: "not_found", message: tIn("en", "error.notFound") });
      expect(res.headers["cache-control"], url).toBe("private, no-store");
      expect(res.body).not.toContain("Recette");
    }
    // A head request, a range request and a conditional one get the same answer.
    expect((await anon.request("HEAD", `/api/public/${p.link.token}/attachments/${p.file}`)).statusCode).toBe(404);
    expect((await anon.request("GET", `/api/public/${p.link.token}/attachments/${p.file}`, undefined, { range: "bytes=0-3" })).statusCode).toBe(404);
    expect((await anon.request("GET", `/api/public/${p.link.token}`, undefined, { "if-none-match": "*" })).statusCode).toBe(404);
    expect((await anon.post(`/api/public/${p.link.token}/unlock`, { password: "x" })).statusCode).toBe(404);

    // The same link works again, as it was, when the owner turns them back on.
    setFeatures(borisSpace, { publicLinks: null });
    for (const url of reads(p)) expect((await anon.get(url)).statusCode, url).toBe(200);
  });

  it("answer visitors like a missing link while they are off, and like a revoked one, on every address", async () => {
    const p = await published();
    const database = (await boris.post("/api/databases", { workspaceId: borisSpace, parentId: p.page, title: "Idées" })).json().database.id as string;
    const requests: [string, string, unknown?][] = [
      ["GET", ""],
      ["HEAD", ""],
      ["GET", `/pages/${p.page}`],
      ["GET", `/pages/${p.sub}`],
      ["GET", `/pages/${p.page}/file`],
      ["GET", `/pages/${p.page}/surface`],
      ["GET", `/pages/${p.page}/surface/scopes/any/items`],
      ["GET", `/databases/${database}`],
      ["GET", `/attachments/${p.file}`],
      ["GET", `/attachments/${p.file}?w=64`],
      ["POST", "/unlock", { password: "x" }],
      ["POST", "/unlock", {}],
    ];
    const all = async (token: string) => {
      const answers = [];
      for (const [method, path, body] of requests) answers.push(await seen(method, `/api/public/${token}${path}`, body));
      return answers;
    };
    expect((await anon.get(`/api/public/${p.link.token}/databases/${database}`)).statusCode).toBe(200);
    const missing = await all(MISSING);

    setFeatures(borisSpace, { publicLinks: false });
    expect(await all(p.link.token)).toEqual(missing);
    for (const locale of ["fr", "en", "de"] as const) {
      const off = await seen("GET", `/api/public/${p.link.token}`, undefined, locale);
      expect(off, locale).toEqual(unavailable(locale));
      expect(off, locale).toEqual(await seen("GET", `/api/public/${MISSING}`, undefined, locale));
    }

    // Taken back while off: nothing changes for the visitor, then or once links are allowed again.
    expect((await boris.delete(`/api/pages/${p.page}/public-link`)).statusCode).toBe(200);
    expect(await all(p.link.token)).toEqual(missing);
    setFeatures(borisSpace, { publicLinks: null });
    expect(await all(p.link.token)).toEqual(missing);

    // Published again: another address, and the old one stays gone.
    const again = (await boris.put(`/api/pages/${p.page}/public-link`, {})).json().link;
    expect(again.token).not.toBe(p.link.token);
    expect((await anon.get(`/api/public/${again.token}`)).statusCode).toBe(200);
    expect(await all(p.link.token)).toEqual(missing);
  });

  it("keep their password and end date while off, and the end date goes on running", async () => {
    const p = await published();
    const address = `/api/public/${p.link.token}`;
    const later = new Date(Date.now() + 86_400_000).toISOString();
    expect((await boris.put(`/api/pages/${p.page}/public-link`, { password: "sésame-1234", expiresAt: later })).statusCode).toBe(200);
    expect((await anon.get(address)).json().error).toBe("password_required");

    setFeatures(borisSpace, { publicLinks: false });
    expect(await seen("GET", address)).toEqual(unavailable("fr"));
    expect(await seen("POST", `${address}/unlock`, { password: "sésame-1234" })).toEqual(unavailable("fr"));
    setFeatures(borisSpace, { publicLinks: null });
    expect((await anon.get(address)).json().error).toBe("password_required");

    // The date passes while links are off: still the ordinary answer, and "expired" only once they are back.
    setFeatures(borisSpace, { publicLinks: false });
    app.db
      .update(publicLinks)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(publicLinks.token, p.link.token))
      .run();
    expect(await seen("GET", address)).toEqual(unavailable("fr"));
    expect((await boris.get(`/api/pages/${p.page}/public-link`)).json().link).toMatchObject({ token: p.link.token, expired: true, hasPassword: true });
    setFeatures(borisSpace, { publicLinks: null });
    const expired = await anon.get(address);
    expect(expired.statusCode).toBe(410);
    expect(expired.json().error).toBe("link_expired");
    const extended = await boris.put(`/api/pages/${p.page}/public-link`, { password: null, expiresAt: null });
    expect(extended.json().link.token).toBe(p.link.token);
    expect((await anon.get(address)).statusCode).toBe(200);
  });

  it("refuse to be made or changed, but can be looked at and taken back", async () => {
    const p = await published();
    setFeatures(borisSpace, { publicLinks: false });
    const second = await boris.createPage(borisSpace, "Autre");
    const created = await boris.put(`/api/pages/${second}/public-link`, {});
    expect(created.statusCode).toBe(403);
    expect(created.json()).toMatchObject({ error: "public_links_off", message: tIn("fr", "policy.publicLinksOff") });
    expect(app.db.select().from(publicLinks).where(eq(publicLinks.pageId, second)).all()).toEqual([]);
    const changed = await boris.put(`/api/pages/${p.page}/public-link`, { password: "sésame-1234" });
    expect(changed.statusCode).toBe(403);
    expect(app.db.select().from(publicLinks).where(eq(publicLinks.pageId, p.page)).get()?.passwordHash).toBeNull();

    expect((await boris.get(`/api/pages/${p.page}/public-link`)).json().link.token).toBe(p.link.token);
    // Signed in, the page stays as readable as page permissions say.
    expect((await boris.get(`/api/pages/${p.page}`)).statusCode).toBe(200);
    expect((await boris.delete(`/api/pages/${p.page}/public-link`)).statusCode).toBe(200);
    expect((await boris.get(`/api/pages/${p.page}/public-link`)).json().link).toBeNull();
  });

  it("follow the owner of the space, not the person who shares it, nor other owners", async () => {
    // Alice edits in Boris's space; Boris and Alice are two owners.
    const space = (await boris.post("/api/workspaces", { name: "Équipe" })).json().workspace.id as string;
    expect((await boris.put(`/api/workspaces/${space}/members`, { userId: await alice.id(), role: "editor" })).statusCode).toBe(200);
    const theirs = await published(alice, aliceSpace);
    const shared = await published(boris, space);
    setFeatures(borisSpace, { publicLinks: false });
    setFeatures(aliceSpace, { publicLinks: true });
    // Boris owns the team space too (a direct owner): off, whoever made its link.
    expect(workspaceScope(app.db, space)).toEqual(workspaceScope(app.db, borisSpace));
    for (const url of reads(shared)) expect((await anon.get(url)).statusCode, url).toBe(404);
    const second = await alice.createPage(space, "Brouillon");
    expect((await alice.put(`/api/pages/${second}/public-link`, {})).statusCode).toBe(403);
    // Alice's own space is hers.
    for (const url of reads(theirs)) expect((await anon.get(url)).statusCode, url).toBe(200);
    expect((await alice.put(`/api/pages/${theirs.page}/public-link`, { password: "sésame-1234" })).statusCode).toBe(200);
  });

  it("obey the instance as a ceiling over any owner", async () => {
    const p = await published();
    setFeatures(borisSpace, { publicLinks: true });
    setFeatures({ kind: "instance" }, { publicLinks: false });
    for (const url of reads(p)) expect((await anon.get(url)).statusCode, url).toBe(404);
    expect((await boris.put(`/api/pages/${p.page}/public-link`, {})).statusCode).toBe(403);
    setFeatures({ kind: "instance" }, { publicLinks: null });
    for (const url of reads(p)) expect((await anon.get(url)).statusCode, url).toBe(200);
  });

  it("follow a page to the space it is moved to", async () => {
    const p = await published();
    // Alice owns a space where Boris may write, and has turned public links off in it.
    const hers = (await alice.post("/api/workspaces", { name: "Calme" })).json().workspace.id as string;
    expect((await alice.put(`/api/workspaces/${hers}/members`, { userId: await boris.id(), role: "editor" })).statusCode).toBe(200);
    setFeatures(hers, { publicLinks: false });
    expect((await anon.get(`/api/public/${p.link.token}`)).statusCode).toBe(200);
    const moved = await boris.post(`/api/pages/${p.page}/move`, { workspaceId: hers, parentId: null });
    expect(moved.statusCode, moved.body).toBe(200);
    for (const url of reads(p)) expect((await anon.get(url)).statusCode, url).toBe(404);
    expect((await boris.post(`/api/pages/${p.page}/move`, { workspaceId: borisSpace, parentId: null })).statusCode).toBe(200);
    for (const url of reads(p)) expect((await anon.get(url)).statusCode, url).toBe(200);
  });

  it("follow each page's own space where old data has a page under one of another space", async () => {
    const p = await published();
    const space = await teamSpace();
    app.db.update(pages).set({ workspaceId: space }).where(eq(pages.id, p.sub)).run();
    const file = await attached(p.sub, await boris.id());
    const address = `/api/public/${p.link.token}`;
    const below = [`${address}/pages/${p.sub}`, `${address}/attachments/${file}`];
    for (const url of below) expect((await anon.get(url)).statusCode, url).toBe(200);
    setFeatures(space, { publicLinks: false });
    for (const url of below) expect((await anon.get(url)).statusCode, url).toBe(404);
    const listed = await anon.get(address);
    expect(listed.json().root.id).toBe(p.page);
    expect(listed.json().pages).toEqual([]);
  });

  it("are not kept once the policy of any space that decides speaks of them, where old data has a page under one of another space", async () => {
    const p = await published();
    const space = await teamSpace();
    app.db.update(pages).set({ workspaceId: space }).where(eq(pages.id, p.sub)).run();
    const file = await attached(p.sub, await boris.id());
    const address = `/api/public/${p.link.token}`;
    const kept = async (url: string) => {
      const res = await anon.get(url);
      expect(res.statusCode, url).toBe(200);
      return res.headers["cache-control"];
    };
    const below = [`${address}/attachments/${file}`, `${address}/attachments/${file}?w=64`];
    for (const url of below) expect(await kept(url), url).toBe("private, max-age=3600");

    // Only the space of the page below says something.
    setFeatures(space, { publicLinks: true });
    for (const url of [...below, `${address}/pages/${p.sub}`, address]) expect(await kept(url), url).toBe("private, no-store");
    expect(await kept(`${address}/attachments/${p.file}`)).toBe("private, max-age=3600");

    // Only the space of the public page does.
    setFeatures(space, { publicLinks: null });
    setFeatures(borisSpace, { publicLinks: true });
    for (const url of below) expect(await kept(url), url).toBe("private, no-store");
  });

  describe("to a database, with the views they publish", () => {
    /** A database whose first view leaves out a row and a column. The other view shows everything. */
    async function tasks(space = borisSpace, parentId: string | null = null) {
      const db = (await boris.post("/api/databases", { workspaceId: space, parentId, title: "Tâches" })).json().database as DatabaseData;
      const shown = (await boris.post(`/api/databases/${db.id}/properties`, { name: "Montrée", type: "checkbox", config: {} })).json().property.id as string;
      const add = async (title: string, value: boolean) =>
        (await boris.post(`/api/databases/${db.id}/rows`, { values: { [db.properties[0]!.id]: title, [shown]: value } })).json().row.id as string;
      const open = await add("Publique", true);
      const hidden = await add("Interne", false);
      const view = db.views[0]!.id;
      const all = (await boris.post(`/api/databases/${db.id}/views`, { name: "Tout", type: "table" })).json().view.id as string;
      const config = { columns: [{ propertyId: shown, hidden: true }], filters: [{ propertyId: shown, operator: "checked" as const }] };
      app.db.update(databaseViews).set({ config }).where(eq(databaseViews.id, view)).run();
      const files = [await attached(open, await boris.id()), await attached(hidden, await boris.id())] as const;
      return { id: db.id, shown, open, hidden, view, all, files };
    }
    const chosen = async (page: string) => (await boris.get(`/api/pages/${page}/public-link`)).json().link as PublicLinkInfo;
    const badges = async (id: string) => ((await boris.get(`/api/databases/${id}`)).json().database as DatabaseData).publicViews;

    it("need both the owner's policy and a published view", async () => {
      const d = await tasks();
      const { token } = (await boris.put(`/api/pages/${d.id}/public-link`, {})).json().link as PublicLinkInfo;
      const address = `/api/public/${token}`;
      const inside = [address, `${address}/databases/${d.id}`, `${address}/pages/${d.open}`, `${address}/attachments/${d.files[0]}`];
      const outside = [`${address}/pages/${d.hidden}`, `${address}/attachments/${d.files[1]}`, `${address}/pages/${d.hidden}/surface`];
      const expectViews = async () => {
        for (const url of inside) expect((await anon.get(url)).statusCode, url).toBe(200);
        for (const url of outside) expect((await anon.get(url)).statusCode, url).toBe(404);
        const { database } = (await anon.get(`${address}/databases/${d.id}`)).json() as { database: DatabaseData };
        expect(database.rows.map((r) => r.id)).toEqual([d.open]);
        expect(database.properties.map((p) => p.id)).not.toContain(d.shown);
      };
      await expectViews();
      expect(await badges(d.id)).toEqual([d.view]);

      // Links allowed by a policy publish no more than their views, and browsers no longer keep the answers.
      setFeatures(borisSpace, { publicLinks: true });
      await expectViews();
      for (const url of inside) expect((await anon.get(url)).headers["cache-control"], url).toBe("private, no-store");

      setFeatures(borisSpace, { publicLinks: false });
      for (const url of [...inside, ...outside]) expect((await anon.get(url)).statusCode, url).toBe(404);
      // Nobody sees the view now: people who edit it aren't told that they do.
      expect(await badges(d.id)).toBeUndefined();

      setFeatures(borisSpace, { publicLinks: null });
      await expectViews();
      expect(await badges(d.id)).toEqual([d.view]);
    });

    it("keep the views chosen while off, when the choice can be seen but not changed", async () => {
      const d = await tasks();
      expect((await boris.put(`/api/pages/${d.id}/public-link`, {})).statusCode).toBe(200);
      const before = await chosen(d.id);
      expect(before.databases[0]!.views.map((v) => [v.id, v.published])).toEqual([
        [d.view, true],
        [d.all, false],
      ]);
      setFeatures(borisSpace, { publicLinks: false });
      for (const change of [{ wholeDatabases: true }, { views: { [d.id]: [d.all] } }, { views: { [d.id]: [] } }]) {
        const res = await boris.put(`/api/pages/${d.id}/public-link`, change);
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toBe("public_links_off");
      }
      expect(await chosen(d.id)).toEqual(before);
      setFeatures(borisSpace, { publicLinks: null });
      expect(await chosen(d.id)).toEqual(before);
    });

    it.each([false, true])("leave out a database of another space that has them off, in old data (whole databases: %s)", async (wholeDatabases) => {
      const page = await boris.createPage(borisSpace, "Projet");
      const theirs = await tasks(borisSpace, page);
      const own = await tasks(borisSpace, page);
      const relation = (await boris.post(`/api/databases/${own.id}/properties`, { name: "Lien", type: "relation", config: { databaseId: theirs.id } })).json()
        .property.id as string;
      expect((await boris.patch(`/api/databases/${own.id}/rows/${own.open}`, { values: { [relation]: [theirs.open] } })).statusCode).toBe(200);
      const { token } = (await boris.put(`/api/pages/${page}/public-link`, { wholeDatabases })).json().link as PublicLinkInfo;
      const address = `/api/public/${token}`;
      const space = await teamSpace();
      for (const id of [theirs.id, theirs.open, theirs.hidden]) app.db.update(pages).set({ workspaceId: space }).where(eq(pages.id, id)).run();
      const below = [`${address}/databases/${theirs.id}`, `${address}/pages/${theirs.open}`, `${address}/attachments/${theirs.files[0]}`];
      const related = async () => {
        const res = await anon.get(`${address}/databases/${own.id}`);
        expect(res.statusCode).toBe(200);
        return Object.keys((res.json().database as DatabaseData).related);
      };
      for (const url of below) expect((await anon.get(url)).statusCode, url).toBe(200);
      expect(await related()).toEqual([theirs.open]);
      expect((await chosen(page)).databases.map((d) => d.id).sort()).toEqual([theirs.id, own.id].sort());

      setFeatures(space, { publicLinks: false });
      for (const url of below) expect((await anon.get(url)).statusCode, url).toBe(404);
      expect(await related()).toEqual([]);
      expect((await chosen(page)).databases.map((d) => d.id)).toEqual([own.id]);
      expect(await badges(theirs.id)).toBeUndefined();
      expect((await badges(own.id))?.length).toBeGreaterThan(0);
      expect((await boris.put(`/api/pages/${page}/public-link`, { views: { [theirs.id]: [theirs.view] } })).statusCode).toBe(404);
    });
  });

  describe("showing synced blocks of another space", () => {
    const para = (text: string): ProseMirrorNode => ({ type: "paragraph", content: [{ type: "text", text }] });
    const synced = (sourceId: string): ProseMirrorNode => ({ type: "syncedBlock", attrs: { sourceId } });
    const write = (pageId: string, ...content: ProseMirrorNode[]) => writeContent(app.collab, app.db, pageId, { type: "doc", content });

    async function block(client: Client, host: string, ...content: ProseMirrorNode[]) {
      const res = await client.post(`/api/pages/${host}/synced-blocks`, { content });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().id as string;
    }

    /** Alice's public page, in her own space, with this content. */
    async function publish(...content: ProseMirrorNode[]) {
      const page = await alice.createPage(aliceSpace, "Vitrine");
      await write(page, ...content);
      const link = (await alice.put(`/api/pages/${page}/public-link`, { includeSubpages: true })).json().link;
      return { page, link, address: `/api/public/${link.token}/pages/${page}` };
    }

    it("leaves them out once the team that owns them turns links off, for links that exist already", async () => {
      const space = await teamSpace();
      const office = await alice.createPage(space, "Bureau");
      const source = await block(alice, office, para("Code du portail"));
      const { address } = await publish(para("Avant"), synced(source), para("Après"));
      const missing = await publish(para("Avant"), synced(randomUUID()), para("Après"));
      const content = async (url: string) => (await anon.get(url)).json().page.content as ProseMirrorNode;

      // Nobody said anything: shown, as always, with the headers as always.
      const before = await anon.get(address);
      expect(before.body).toContain("Code du portail");
      expect(before.headers["cache-control"]).toBeUndefined();
      // The team speaks of the switch: still shown, but no longer kept by browsers.
      setFeatures(space, { publicLinks: true });
      const kept = await anon.get(address);
      expect(kept.body).toContain("Code du portail");
      expect(kept.headers["cache-control"]).toBe("private, no-store");

      setFeatures(space, { publicLinks: false });
      const after = await anon.get(address);
      expect(after.statusCode).toBe(200);
      expect(after.body).not.toContain("portail");
      expect(after.body).not.toContain(source);
      expect(after.body).not.toContain(space);
      expect(after.json().page.content.content).toHaveLength(3);
      // Just like a block that doesn't exist: neither the content nor the headers tell which it is.
      expect(await content(address)).toEqual(await content(missing.address));
      expect(after.headers["cache-control"]).toBeUndefined();
      // A link made while the team has them off doesn't show it either; Alice still reads the block signed in.
      const late = await publish(synced(source));
      expect((await anon.get(late.address)).body).not.toContain("portail");
      expect((await alice.get(`/api/synced-blocks/${source}`)).statusCode).toBe(200);

      setFeatures(space, { publicLinks: null });
      expect((await anon.get(address)).body).toContain("Code du portail");
    });

    it("leaves out nested ones too, each by the owner of its own space", async () => {
      const space = await teamSpace();
      const open = await teamSpace("Ouverte");
      const theirs = await block(alice, await alice.createPage(space, "Bureau"), para("Code du portail"));
      const between = await block(alice, await alice.createPage(open, "Accueil"), para("Horaires"), synced(theirs));
      const { address } = await publish({ type: "blockquote", content: [synced(between)] });
      expect((await anon.get(address)).body).toContain("Code du portail");

      setFeatures(space, { publicLinks: false });
      const outer = (await anon.get(address)).body;
      expect(outer).toContain("Horaires");
      expect(outer).not.toContain("portail");

      // The one around it is refused: what it holds goes with it, even from a space that allows links.
      setFeatures(space, { publicLinks: true });
      setFeatures(open, { publicLinks: false });
      const inner = (await anon.get(address)).body;
      expect(inner).not.toContain("Horaires");
      expect(inner).not.toContain("portail");
    });

    it("leaves no trace of their files, and doesn't serve them", async () => {
      const space = await teamSpace();
      const office = await alice.createPage(space, "Bureau");
      const source = await block(alice, office, para("Plan"));
      const inside = await attached(source, await alice.id(), "plan-secret.gif");
      const beside = await attached(office, await alice.id(), "facade.gif");
      await write(
        source,
        { type: "image", attrs: { src: `/api/attachments/${inside}` } },
        { type: "fileAttachment", attrs: { url: `/api/attachments/${beside}`, name: "facade.gif", size: 12 } },
      );
      const { address, link } = await publish(synced(source));
      setFeatures(space, { publicLinks: false });
      const { body } = await anon.get(address);
      for (const trace of [inside, beside, "plan-secret", "facade"]) expect(body).not.toContain(trace);
      for (const file of [inside, beside]) {
        expect((await anon.get(`/api/public/${link.token}/attachments/${file}`)).statusCode).toBe(404);
        expect((await anon.get(`/api/public/${link.token}/attachments/${file}?w=64`)).statusCode).toBe(404);
      }
    });

    it("follows the page they live in to another space", async () => {
      const space = await teamSpace();
      const office = await alice.createPage(aliceSpace, "Bureau");
      const source = await block(alice, office, para("Code du portail"));
      const { address } = await publish(synced(source));
      setFeatures(space, { publicLinks: false });
      expect((await anon.get(address)).body).toContain("Code du portail");
      const moved = await alice.post(`/api/pages/${office}/move`, { workspaceId: space, parentId: null });
      expect(moved.statusCode, moved.body).toBe(200);
      expect((await anon.get(address)).body).not.toContain("portail");
    });

    describe("with a linked view inside", () => {
      const databaseBlock = (pageId: string, linkId: string): ProseMirrorNode => ({ type: "databaseBlock", attrs: { pageId, linkId } });

      /** A database whose own view shows nothing, and a linked view in a block of the team's that shows the row. */
      async function linkedView() {
        const page = await alice.createPage(aliceSpace, "Vitrine");
        const db = (await alice.post("/api/databases", { workspaceId: aliceSpace, parentId: page, title: "Ventes" })).json().database as DatabaseData;
        const row = (await alice.post(`/api/databases/${db.id}/rows`, { values: { [db.properties[0]!.id]: "Contrat" } })).json().row.id as string;
        const nothing = { filters: [{ propertyId: db.properties[0]!.id, operator: "empty" as const }] };
        app.db.update(databaseViews).set({ config: nothing }).where(eq(databaseViews.id, db.views[0]!.id)).run();
        const space = await teamSpace();
        const source = await block(alice, await alice.createPage(space, "Bureau"), databaseBlock(db.id, "b1"));
        await write(page, databaseBlock(db.id, "b1"), synced(source));
        const place = async (owner: string, name: string) => {
          const res = await alice.post(`/api/databases/${db.id}/views`, { name, type: "table", owner: { pageId: owner, blockId: "b1" } });
          expect(res.statusCode, res.body).toBe(200);
          return res.json().view.id as string;
        };
        const { token } = (await alice.put(`/api/pages/${page}/public-link`, {})).json().link as PublicLinkInfo;
        const pageAddress = `/api/public/${token}/pages/${page}`;
        const shownBlocks = async () =>
          ((await anon.get(pageAddress)).json().page.content.content as ProseMirrorNode[])
            .filter((n) => n.type === "databaseBlock")
            .map((n) => n.attrs!.linkId as string);
        const views = async (linkId: string, owner = page) => {
          const res = await anon.get(`/api/public/${token}/databases/${db.id}?page=${owner}&block=${linkId}`);
          expect(res.statusCode, res.body).toBe(200);
          return { database: res.json().database as DatabaseData, headers: res.headers, body: res.body };
        };
        return { page, db, row, space, source, place, token, pageAddress, shownBlocks, views };
      }

      it("publishes neither the view nor rows once the team turns links off, and is no longer kept once it speaks of them", async () => {
        const v = await linkedView();
        // The page's own block shows the row, so that it is published whatever the team decides about its block.
        await v.place(v.page, "De la page");
        const theirs = await v.place(v.source, "De l'équipe");
        const [, copy] = await v.shownBlocks();
        const names = async () => (await v.views(copy!)).database.views.map((view) => view.name);
        expect(await names()).toEqual(["De l'équipe"]);
        expect((await v.views(copy!)).database.rows.map((r) => r.id)).toEqual([v.row]);
        expect((await v.views(copy!)).headers["cache-control"]).toBeUndefined();

        setFeatures(v.space, { publicLinks: true });
        const kept = await v.views(copy!);
        expect(kept.database.views.map((view) => view.name)).toEqual(["De l'équipe"]);
        expect(kept.headers["cache-control"]).toBe("private, no-store");

        setFeatures(v.space, { publicLinks: false });
        expect(await v.shownBlocks()).toEqual(["b1"]);
        // By the name it had, and by the block's own page: the same answer as for a block that doesn't exist.
        const missing = await v.views("no-such-block");
        expect(missing.body).not.toContain(theirs);
        for (const answer of [await v.views(copy!), await v.views("b1", v.source)]) {
          expect(answer.body).toBe(missing.body);
          expect(answer.headers["cache-control"]).toBe(missing.headers["cache-control"]);
        }
        expect(missing.headers["cache-control"]).toBeUndefined();

        setFeatures(v.space, { publicLinks: null });
        expect(await names()).toEqual(["De l'équipe"]);
      });

      it("makes no row public elsewhere, even in old data where the team's block sits below the public page", async () => {
        const v = await linkedView();
        await v.place(v.source, "De l'équipe");
        await write(v.page, synced(v.source));
        app.db.update(pages).set({ parentId: v.page }).where(eq(pages.id, v.source)).run();
        const [copy] = await v.shownBlocks();
        const file = await attached(v.row, await alice.id());
        const row = [`/api/public/${v.token}/pages/${v.row}`, `/api/public/${v.token}/attachments/${file}`];
        const rows = async () => (await v.views(copy!)).database.rows.map((r) => r.id);
        // The block is part of what the link publishes: its view makes the row public.
        for (const url of row) expect((await anon.get(url)).statusCode, url).toBe(200);
        expect(await rows()).toEqual([v.row]);

        setFeatures(v.space, { publicLinks: false });
        for (const url of row) expect((await anon.get(url)).statusCode, url).toBe(404);
        expect(await rows()).toEqual([]);
        expect((await anon.get(v.pageAddress)).body).not.toContain(v.row);

        setFeatures(v.space, { publicLinks: null });
        for (const url of row) expect((await anon.get(url)).statusCode, url).toBe(200);
      });
    });

    it("asks for each space's policy once, however many blocks it holds", async () => {
      const space = await teamSpace();
      setFeatures(space, { publicLinks: true });
      const office = await alice.createPage(space, "Bureau");
      const sources: string[] = [];
      for (let i = 0; i < 5; i++) sources.push(await block(alice, office, para(`Bloc ${i}`)));
      const once = await publish(...sources.map(synced));
      const often = await publish(...Array.from({ length: 20 }, () => sources.map(synced)).flat());
      const reads = async (address: string) => {
        const spy = vi.spyOn(policy, "effectivePolicy");
        try {
          expect((await anon.get(address)).statusCode).toBe(200);
          return spy.mock.calls.length;
        } finally {
          spy.mockRestore();
        }
      };
      // The space of the link, and the team's.
      expect(await reads(once.address)).toBe(2);
      expect(await reads(often.address)).toBe(2);
    });
  });
});

describe("calendar feeds", () => {
  const eventsIn = (body: string) => [...body.matchAll(/SUMMARY:(.*)\r\n/g)].map((m) => m[1]);

  /** A database with one dated row. */
  async function dated(space: string, title: string, row: string) {
    const db = (await boris.post("/api/databases", { workspaceId: space, parentId: null, title })).json().database;
    const day = (await boris.post(`/api/databases/${db.id}/properties`, { name: "Jour", type: "date", config: {} })).json().property.id as string;
    const values = { [db.properties[0].id]: row, [day]: { start: "2026-11-02", end: null } };
    const rowId = (await boris.post(`/api/databases/${db.id}/rows`, { values })).json().row.id as string;
    return { id: db.id as string, row: rowId };
  }

  /** Boris's calendar of a database of his and one of the team, in the space given, with his feed of it. */
  async function calendar(pageSpace?: string) {
    const space = await teamSpace();
    const own = await dated(borisSpace, "Personnel", "Dentiste");
    const theirs = await dated(space, "Projets", "Lancement");
    const page = await boris.createPage(pageSpace ?? space, "Agenda");
    const sources = [own, theirs].map(({ id }) => ({ databaseId: id, propertyId: null, color: "blue" }));
    await writeContent(app.collab, app.db, page, { type: "doc", content: [{ type: "calendarBlock", attrs: { id: "cal", sources } }] });
    const settings = `/api/calendar-feeds/${page}/cal`;
    const path = new URL((await boris.post(settings)).json().feed.url).pathname;
    return { space, own, theirs, page, settings, read: () => anon.get(path), leftOut: async () => (await boris.get(settings)).json().leftOut };
  }

  it("show every database, and may be kept, while no policy says anything", async () => {
    const c = await calendar();
    const res = await c.read();
    expect(eventsIn(res.body)).toEqual(["Dentiste", "Lancement"]);
    expect(res.body).toContain("X-WR-CALNAME:Agenda");
    expect(res.headers["cache-control"]).toBe("private, max-age=300");
    expect(await c.leftOut()).toEqual([]);
  });

  it("leave out what belongs to a team that turns public links off, for feeds that exist already", async () => {
    const c = await calendar();
    setFeatures(c.space, { publicLinks: true });
    const spoken = await c.read();
    expect(eventsIn(spoken.body)).toEqual(["Dentiste", "Lancement"]);
    expect(spoken.headers["cache-control"]).toBe("private, no-store");

    setFeatures(c.space, { publicLinks: false });
    const off = await c.read();
    expect(off.statusCode).toBe(200);
    expect(eventsIn(off.body)).toEqual(["Dentiste"]);
    // Neither the rows, nor the names of the database and of the page, which are the team's too.
    for (const theirs of ["Lancement", "Projets", "Agenda", c.theirs.row]) expect(off.body).not.toContain(theirs);
    expect(off.headers["cache-control"]).toBe("private, no-store");
    expect(await c.leftOut()).toEqual(["Projets"]);
    // A feed made now follows the same rule.
    expect((await boris.delete(c.settings)).statusCode).toBe(200);
    const again = new URL((await boris.post(c.settings)).json().feed.url).pathname;
    expect(eventsIn((await anon.get(again)).body)).toEqual(["Dentiste"]);

    setFeatures(c.space, { publicLinks: null });
    expect(eventsIn((await anon.get(again)).body)).toEqual(["Dentiste", "Lancement"]);
    expect(await c.leftOut()).toEqual([]);
  });

  it("obey the instance too, and keep the page's name when its own space allows links", async () => {
    const c = await calendar(borisSpace);
    setFeatures(c.space, { publicLinks: false });
    expect((await c.read()).body).toContain("X-WR-CALNAME:Agenda");
    setFeatures({ kind: "instance" }, { publicLinks: false });
    const res = await c.read();
    expect(eventsIn(res.body)).toEqual([]);
    expect(res.body).not.toContain("Agenda");
    expect(await c.leftOut()).toEqual(["Personnel", "Projets"]);
  });

  it("leave out a row of the team in a database of another space, in old data", async () => {
    const c = await calendar(borisSpace);
    app.db.update(pages).set({ workspaceId: c.space }).where(eq(pages.id, c.own.row)).run();
    setFeatures(c.space, { publicLinks: false });
    expect(eventsIn((await c.read()).body)).toEqual([]);
  });

  it("don't tell someone without access to a database what its owner decided", async () => {
    const c = await calendar();
    expect((await boris.put(`/api/pages/${c.page}/shares`, { userId: await alice.id(), role: "viewer" })).statusCode).toBe(200);
    setFeatures(borisSpace, { publicLinks: false });
    // Alice is in the team's space, not in Boris's.
    expect((await alice.get(c.settings)).json()).toEqual({ feed: null, leftOut: [] });
  });
});

describe("public forms", () => {
  let database: string;
  let title: string;

  async function form() {
    const created = (await boris.post("/api/databases", { workspaceId: borisSpace, parentId: null, title: "Idées" })).json().database;
    database = created.id;
    title = created.properties.find((p: { type: string }) => p.type === "title").id;
    const config: ButtonConfigInput = {
      label: "Proposer",
      form: { title: "Une idée ?", fields: [{ id: "f1", label: "Idée", type: "text", required: true }] },
      steps: [{ type: "add_row", databaseId: database, values: { [title]: "{{form.Idée}}" } }],
    };
    const page = await boris.createPage(borisSpace, "Formulaire");
    const content = { type: "doc", content: [{ type: "buttonBlock", attrs: { id: "btn-1", config } }] };
    expect((await boris.put(`/api/pages/${page}/content`, { content })).statusCode).toBe(200);
    const link = (await boris.put("/api/buttons/public-link", { pageId: page, blockId: "btn-1", publish: config })).json().link;
    return { page, link, config };
  }
  const rows = async () => (await boris.post(`/api/databases/${database}/query`, {})).json().rows as { title: string }[];
  const submit = async (token: string, answer: string) => {
    const shown = await anon.get(`/api/forms/${token}`);
    if (shown.statusCode !== 200) return shown;
    return anon.post(`/api/forms/${token}`, { now: NOW, revision: shown.json().revision, form: { f1: answer } });
  };

  it("work as before while no policy says anything", async () => {
    const { link } = await form();
    expect((await submit(link.token, "Pique-nique")).statusCode).toBe(200);
    expect(await rows()).toHaveLength(1);
  });

  it("stop showing and taking answers, for forms that exist already, once the owner turns them off", async () => {
    const { page, link, config } = await form();
    setFeatures(borisSpace, { publicForms: true });
    const shown = await anon.get(`/api/forms/${link.token}`);
    expect(shown.statusCode).toBe(200);
    const revision = shown.json().revision as string;

    setFeatures(borisSpace, { publicForms: false });
    const gone = await anon.request("GET", `/api/forms/${link.token}`, undefined, { "accept-language": "fr" });
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toEqual({ error: "not_found", message: tIn("fr", "error.notFound") });
    expect(gone.headers["cache-control"]).toBe("private, no-store");
    // The page opened before is still on screen: its answer is refused, and nothing is written.
    const sent = await anon.post(`/api/forms/${link.token}`, { now: NOW, revision, form: { f1: "Trop tard" } });
    expect(sent.statusCode).toBe(404);
    expect(sent.json().error).toBe("not_found");
    expect((await anon.post(`/api/forms/${link.token}/unlock`, { password: "x" })).statusCode).toBe(404);
    expect(await rows()).toEqual([]);

    // Not made, not republished, not changed; but looked at, and taken down.
    const again = await boris.put("/api/buttons/public-link", { pageId: page, blockId: "btn-1", publish: config });
    expect(again.statusCode).toBe(403);
    expect(again.json()).toMatchObject({ error: "public_forms_off", message: tIn("fr", "policy.publicFormsOff") });
    expect((await boris.put("/api/buttons/public-link", { pageId: page, blockId: "btn-1", password: "club-1234" })).statusCode).toBe(403);
    expect((await boris.get(`/api/buttons/public-link?pageId=${page}&blockId=btn-1`)).json().link.token).toBe(link.token);
    // Signed in, the button still runs for people who may use it.
    expect(
      (await boris.post("/api/buttons/run", { now: NOW, source: { kind: "block", pageId: page, blockId: "btn-1" }, form: { f1: "Moi" } })).statusCode,
    ).toBe(200);

    setFeatures(borisSpace, { publicForms: null });
    expect((await submit(link.token, "De nouveau")).statusCode).toBe(200);
    setFeatures(borisSpace, { publicForms: false });
    expect((await boris.request("DELETE", "/api/buttons/public-link", { pageId: page, blockId: "btn-1" })).statusCode).toBe(200);
    expect(app.db.select().from(publicForms).all()).toEqual([]);
    expect((await rows()).map((r) => r.title).sort()).toEqual(["De nouveau", "Moi"]);
  });

  it("answer visitors like a missing form while they are off, and like a revoked one", async () => {
    const { page, link, config } = await form();
    const all = async (token: string) => [
      await seen("GET", `/api/forms/${token}`),
      await seen("HEAD", `/api/forms/${token}`),
      await seen("POST", `/api/forms/${token}`, { now: NOW, form: { f1: "Non" } }),
      await seen("POST", `/api/forms/${token}`, {}),
      await seen("POST", `/api/forms/${token}/unlock`, { password: "x" }),
      await seen("POST", `/api/forms/${token}/unlock`, {}),
    ];
    const missing = await all(MISSING);

    setFeatures(borisSpace, { publicForms: false });
    expect(await all(link.token)).toEqual(missing);
    for (const locale of ["fr", "en", "de"] as const) {
      const off = await seen("GET", `/api/forms/${link.token}`, undefined, locale);
      expect(off, locale).toEqual(unavailable(locale));
      expect(off, locale).toEqual(await seen("GET", `/api/forms/${MISSING}`, undefined, locale));
    }

    // Taken back while off, then allowed again: still the same answer, and publishing makes another address.
    expect((await boris.request("DELETE", "/api/buttons/public-link", { pageId: page, blockId: "btn-1" })).statusCode).toBe(200);
    setFeatures(borisSpace, { publicForms: null });
    const again = (await boris.put("/api/buttons/public-link", { pageId: page, blockId: "btn-1", publish: config })).json().link;
    expect(again.token).not.toBe(link.token);
    expect((await anon.get(`/api/forms/${again.token}`)).statusCode).toBe(200);
    expect(await seen("GET", `/api/forms/${link.token}`)).toEqual(missing[0]);
    expect(await rows()).toEqual([]);
  });

  it("keep their password and end date while off, and the end date goes on running", async () => {
    const { page, link } = await form();
    const address = `/api/forms/${link.token}`;
    const protect = (protection: object) => boris.put("/api/buttons/public-link", { pageId: page, blockId: "btn-1", ...protection });
    const later = new Date(Date.now() + 86_400_000).toISOString();
    expect((await protect({ password: "club-1234", expiresAt: later })).statusCode).toBe(200);

    setFeatures(borisSpace, { publicForms: false });
    expect(await seen("GET", address)).toEqual(unavailable("fr"));
    expect(await seen("POST", `${address}/unlock`, { password: "club-1234" })).toEqual(unavailable("fr"));
    setFeatures(borisSpace, { publicForms: null });
    expect((await anon.get(address)).json().error).toBe("password_required");

    setFeatures(borisSpace, { publicForms: false });
    app.db
      .update(publicForms)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(publicForms.token, link.token))
      .run();
    expect(await seen("GET", address)).toEqual(unavailable("fr"));
    setFeatures(borisSpace, { publicForms: null });
    const expired = await anon.get(address);
    expect(expired.statusCode).toBe(410);
    expect(expired.json().error).toBe("link_expired");
    expect((await protect({ password: null, expiresAt: null })).json().link.token).toBe(link.token);
    expect((await anon.get(address)).statusCode).toBe(200);
  });

  describe("adding rows to a database of another space", () => {
    /** Alice's form, in her own space, that adds rows to this database. */
    async function hers(databaseId: string, titleId: string) {
      const config: ButtonConfigInput = {
        label: "Proposer",
        form: { title: "Une idée ?", fields: [{ id: "f1", label: "Idée", type: "text", required: true }] },
        steps: [{ type: "add_row", databaseId, values: { [titleId]: "{{form.Idée}}" } }],
      };
      const page = await alice.createPage(aliceSpace, "Formulaire");
      expect(
        (await alice.put(`/api/pages/${page}/content`, { content: { type: "doc", content: [{ type: "buttonBlock", attrs: { id: "btn-1", config } }] } }))
          .statusCode,
      ).toBe(200);
      const put = () => alice.put("/api/buttons/public-link", { pageId: page, blockId: "btn-1", publish: config });
      return { page, put };
    }
    async function makeDatabase(client: Client, workspaceId: string) {
      const made = (await client.post("/api/databases", { workspaceId, parentId: null, title: "Idées" })).json().database;
      return { id: made.id as string, title: made.properties.find((p: { type: string }) => p.type === "title").id as string };
    }

    it("stops once the team that owns the database turns forms off, for forms that exist already", async () => {
      const space = await teamSpace();
      const target = await makeDatabase(alice, space);
      database = target.id;
      const { page, put } = await hers(target.id, target.title);
      const made = (await put()).json().link;
      const { token } = made;
      expect(made).not.toHaveProperty("formsOff");
      expect((await submit(token, "Pique-nique")).statusCode).toBe(200);
      const { revision } = (await anon.get(`/api/forms/${token}`)).json();

      setFeatures(space, { publicForms: false });
      const answer = { now: NOW, revision, form: { f1: "Trop tard" } };
      expect(await seen("GET", `/api/forms/${token}`)).toEqual(await seen("GET", `/api/forms/${MISSING}`));
      expect(await seen("POST", `/api/forms/${token}`, answer)).toEqual(await seen("POST", `/api/forms/${MISSING}`, answer));
      expect(await seen("POST", `/api/forms/${token}/unlock`, { password: "x" })).toEqual(unavailable("fr"));
      expect((await rows()).map((r) => r.title)).toEqual(["Pique-nique"]);

      // Not published again, nor changed, but looked at and taken down.
      const protect = await alice.put("/api/buttons/public-link", { pageId: page, blockId: "btn-1", password: "club-1234" });
      for (const refused of [await put(), protect]) {
        expect(refused.statusCode).toBe(403);
        expect(refused.json().error).toBe("public_forms_off");
      }
      expect(app.db.select().from(publicForms).get()?.passwordHash).toBeNull();
      // Alice's own space allows forms: only this tells her that nobody can fill hers in.
      expect((await alice.get(`/api/buttons/public-link?pageId=${page}&blockId=btn-1`)).json().link).toMatchObject({ token, formsOff: true, stale: false });

      setFeatures(space, { publicForms: null });
      expect((await submit(token, "De nouveau")).statusCode).toBe(200);
      setFeatures(space, { publicForms: false });
      expect((await alice.request("DELETE", "/api/buttons/public-link", { pageId: page, blockId: "btn-1" })).statusCode).toBe(200);
      expect((await put()).statusCode).toBe(403);
      expect(app.db.select().from(publicForms).all()).toEqual([]);
    });

    it("counts a database written through a two-way relation", async () => {
      const space = await teamSpace();
      const theirs = await makeDatabase(alice, space);
      const row = (await alice.post(`/api/databases/${theirs.id}/rows`, { values: { [theirs.title]: "Projet" } })).json().row.id as string;
      const own = await makeDatabase(alice, aliceSpace);
      const made = await alice.post(`/api/databases/${own.id}/properties`, {
        name: "Projet",
        type: "relation",
        config: { databaseId: theirs.id },
        twoWay: true,
      });
      expect(made.statusCode, made.body).toBe(200);
      const relation = app.db
        .select()
        .from(databaseProperties)
        .where(eq(databaseProperties.databaseId, own.id))
        .all()
        .find((p) => p.type === "relation")!;
      expect(relation.config.twinPropertyId).toBeTruthy();
      const config: ButtonConfigInput = {
        label: "Proposer",
        form: { title: "Une idée ?", fields: [{ id: "f1", label: "Idée", type: "text", required: true }] },
        steps: [{ type: "add_row", databaseId: own.id, values: { [own.title]: "{{form.Idée}}", [relation.id]: row } }],
      };
      const page = await alice.createPage(aliceSpace, "Formulaire");
      await alice.put(`/api/pages/${page}/content`, { content: { type: "doc", content: [{ type: "buttonBlock", attrs: { id: "btn-1", config } }] } });
      const { token } = (await alice.put("/api/buttons/public-link", { pageId: page, blockId: "btn-1", publish: config })).json().link;
      expect((await anon.get(`/api/forms/${token}`)).statusCode).toBe(200);
      setFeatures(space, { publicForms: false });
      expect(await seen("GET", `/api/forms/${token}`)).toEqual(unavailable("fr"));
    });

    it("doesn't tell someone without access to a database what its owner decided", async () => {
      const target = await makeDatabase(boris, borisSpace);
      const { put } = await hers(target.id, target.title);
      const allowed = await put();
      setFeatures(borisSpace, { publicForms: false });
      const off = await put();
      expect(allowed.statusCode).toBe(404);
      expect([off.statusCode, off.body]).toEqual([allowed.statusCode, allowed.body]);
    });
  });

  it("are not turned off by the switch for public pages", async () => {
    const { link } = await form();
    setFeatures(borisSpace, { publicLinks: false });
    expect((await submit(link.token, "Toujours là")).statusCode).toBe(200);
  });
});

describe("guests", () => {
  async function team() {
    const space = (await boris.post("/api/workspaces", { name: "Équipe" })).json().workspace.id as string;
    expect((await boris.put(`/api/workspaces/${space}/members`, { userId: await alice.id(), role: "editor" })).statusCode).toBe(200);
    const page = await boris.createPage(space, "Projet client");
    const sub = await boris.createPage(space, "Compte rendu", page);
    return { space, page, sub };
  }

  async function inviteGuest(pageId: string, by: Client = boris, email = "gina@dehors.fr") {
    const res = await by.post(`/api/pages/${pageId}/guests`, { email, role: "editor" });
    expect(res.statusCode, res.body).toBe(200);
    const token = res.json().url.split("/invite/")[1] as string;
    const guest = new Client(app);
    const accepted = await guest.post(`/api/invitations/${token}/accept`, { name: "Gina", email, password: "gina-password", locale: "fr" });
    expect(accepted.statusCode, accepted.body).toBe(200);
    return { gina: guest, token };
  }

  it("can't be invited, in any way, where the owner turned them off, whoever invites", async () => {
    const { space, page } = await team();
    setFeatures(space, { guests: false });
    for (const by of [boris, alice]) {
      const res = await by.post(`/api/pages/${page}/guests`, { email: "gina@dehors.fr", role: "viewer" });
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().error).toBe("guests_off");
    }
    expect((await boris.get(`/api/pages/${page}/shares`)).json().guestsAllowed).toBe(false);
    expect(app.db.select().from(invitations).where(eq(invitations.role, "guest")).all()).toEqual([]);
    // An existing account is no exception: it would be made a guest of the page.
    expect((await boris.post(`/api/pages/${page}/guests`, { email: "alice@example.com", role: "viewer" })).statusCode).toBe(403);
    // Another owner's space is not concerned.
    const mine = await alice.createPage(aliceSpace, "À moi");
    expect((await alice.post(`/api/pages/${mine}/guests`, { email: "gina@dehors.fr", role: "viewer" })).statusCode).toBe(200);
    // And an unlimited instance is unchanged.
    setFeatures(space, { guests: null });
    expect((await boris.post(`/api/pages/${page}/guests`, { email: "hugo@dehors.fr", role: "viewer" })).statusCode).toBe(200);
  });

  it("keep their invitation but can't open it while the owner has them off", async () => {
    const { space, page } = await team();
    const res = await boris.post(`/api/pages/${page}/guests`, { email: "gina@dehors.fr", role: "editor" });
    const token = res.json().url.split("/invite/")[1] as string;
    setFeatures(space, { guests: false });
    expect((await anon.get(`/api/invitations/${token}`)).statusCode).toBe(404);
    const accepted = await anon.post(`/api/invitations/${token}/accept`, { name: "Gina", email: "gina@dehors.fr", password: "gina-password" });
    expect(accepted.statusCode).toBe(404);
    expect(app.db.select().from(invitations).where(eq(invitations.role, "guest")).all()).toHaveLength(1);
    // Withdrawing it is still possible.
    expect((await boris.get(`/api/pages/${page}/shares`)).json().pendingGuests).toHaveLength(1);
    setFeatures(space, { guests: null });
    expect((await anon.get(`/api/invitations/${token}`)).statusCode).toBe(200);
  });

  it("lose what they were given where the owner turned them off, and keep the rest", async () => {
    const { space, page, sub } = await team();
    const { gina } = await inviteGuest(page);
    const theirs = await alice.createPage(aliceSpace, "Chez Alice");
    expect((await alice.put(`/api/pages/${theirs}/shares`, { userId: await gina.id(), role: "viewer" })).statusCode).toBe(200);

    expect((await gina.get(`/api/pages/${page}`)).statusCode).toBe(200);
    expect((await gina.get(`/api/pages/${theirs}`)).statusCode).toBe(200);
    expect(
      (await gina.get("/api/pages/shared"))
        .json()
        .pages.map((p: { title: string }) => p.title)
        .sort(),
    ).toEqual(["Chez Alice", "Compte rendu", "Projet client"]);

    setFeatures(space, { guests: false });
    for (const id of [page, sub]) {
      expect((await gina.get(`/api/pages/${id}`)).statusCode, id).toBe(404);
      expect((await gina.patch(`/api/pages/${id}`, { title: "Pris" })).statusCode, id).toBe(404);
    }
    expect((await gina.get(`/api/pages/${page}/shares`)).statusCode).toBe(404);
    const listed = (await gina.get("/api/pages/shared")).json().pages.map((p: { title: string }) => p.title);
    expect(listed).toEqual(["Chez Alice"]);
    expect(JSON.stringify((await gina.get("/api/search?q=Projet")).json())).not.toContain("Projet client");
    expect(JSON.stringify((await gina.get("/api/users")).json())).not.toContain("Boris");
    // What the other owner shared is still there.
    expect((await gina.get(`/api/pages/${theirs}`)).statusCode).toBe(200);

    // Members keep their access; the grant is still there, and so is the way to withdraw it.
    expect((await alice.get(`/api/pages/${page}`)).statusCode).toBe(200);
    expect(app.db.select().from(pagePermissions).where(eq(pagePermissions.pageId, page)).all()).toHaveLength(1);
    expect((await boris.put(`/api/pages/${page}/shares`, { userId: await gina.id(), role: "viewer" })).statusCode).toBe(403);
    const ginaId = await gina.id();
    expect((await boris.delete(`/api/pages/${page}/shares/${ginaId}`)).statusCode).toBe(200);

    setFeatures(space, { guests: true });
    expect((await gina.get(`/api/pages/${page}`)).statusCode).toBe(404);
  });

  it("see their pages again when the owner turns guests back on", async () => {
    const { space, page } = await team();
    const { gina } = await inviteGuest(page);
    setFeatures(space, { guests: false });
    expect((await gina.get(`/api/pages/${page}`)).statusCode).toBe(404);
    setFeatures(space, { guests: null });
    expect((await gina.get(`/api/pages/${page}`)).statusCode).toBe(200);
  });

  it("filters cross-workspace descendants and their links by the target's guest policy", async () => {
    const root = await boris.createPage(borisSpace, "Public to this guest");
    const denied = await alice.createPage(aliceSpace, "Private descendant");
    const leaf = await boris.createPage(borisSpace, "Readable beneath it");
    app.db.update(pages).set({ parentId: root }).where(eq(pages.id, denied)).run();
    app.db.update(pages).set({ parentId: denied }).where(eq(pages.id, leaf)).run();
    app.db
      .update(pages)
      .set({
        contentJson: { type: "doc", content: [{ type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: denied, title: "" } }] }] },
      })
      .where(eq(pages.id, leaf))
      .run();
    const { gina } = await inviteGuest(root);
    expect((await boris.put(`/api/pages/${root}/shares`, { userId: await alice.id(), role: "viewer" })).statusCode).toBe(200);

    const routes = ["/api/pages/shared", "/api/pages/all", "/api/pages/graph"] as const;
    const read = async (client: Client, path: string, headers?: Record<string, string>) => {
      const res = await client.request("GET", path, undefined, headers);
      expect(res.statusCode, res.body).toBe(200);
      return res.json();
    };
    const baseline = await Promise.all(routes.map((path) => read(gina, path)));
    expect(baseline[0].pages).toContainEqual(expect.objectContaining({ id: denied, parentId: root, shared: false }));
    expect(baseline[2].links).toContainEqual({ source: leaf, target: denied, kind: "link" });

    setFeatures(aliceSpace, { guests: false });
    const [shared, library, graph] = await Promise.all(routes.map((path) => read(gina, path)));
    for (const response of [shared, library, graph]) {
      const body = JSON.stringify(response);
      for (const hidden of [aliceSpace, denied, "Private descendant"]) expect(body).not.toContain(hidden);
    }
    expect(shared.pages).toContainEqual(expect.objectContaining({ id: leaf, parentId: null, shared: true }));
    expect(library.pages).toContainEqual(expect.objectContaining({ id: leaf, parentId: null, path: [] }));
    expect(graph.nodes.map(({ id }: { id: string }) => id).sort()).toEqual([root, leaf].sort());
    expect(graph.links).toEqual([]);
    expect((await gina.get(`/api/pages/${denied}`)).statusCode).toBe(404);
    const leafDetail = await read(gina, `/api/pages/${leaf}`);
    expect(leafDetail.page).toMatchObject({ parentId: null, breadcrumb: [expect.objectContaining({ id: root })] });
    expect(JSON.stringify(leafDetail)).not.toContain(denied);
    for (const path of routes) expect(JSON.stringify(await read(alice, path))).toContain(denied);

    // The bearer token may follow the share to a target in its own space. The ancestor and its edge stay hidden.
    const issued = await alice.post("/api/tokens", { name: "Library", workspaceIds: [aliceSpace], readOnly: true, expiresInDays: null });
    expect(issued.statusCode, issued.body).toBe(200);
    const headers = { authorization: `Bearer ${issued.json().token}` };
    const scoped = await read(anon, routes[1], headers);
    expect(scoped.pages).toContainEqual(expect.objectContaining({ id: denied, parentId: null, path: [] }));
    for (const path of routes.slice(1)) expect(JSON.stringify(await read(anon, path, headers))).not.toContain(root);
    expect((await anon.request("GET", routes[0], undefined, headers)).statusCode).toBe(403);

    // A grant on a denied workspace can still be inherited by a readable descendant.
    setFeatures(borisSpace, { guests: false });
    setFeatures(aliceSpace, { guests: null });
    expect((await read(gina, routes[0])).pages).toEqual([expect.objectContaining({ id: denied, parentId: null, shared: true })]);
    expect((await read(gina, routes[1])).pages).toEqual([expect.objectContaining({ id: denied, parentId: null, path: [] })]);
    setFeatures(borisSpace, { guests: null });
    expect(await Promise.all(routes.map((path) => read(gina, path)))).toEqual(baseline);
  });

  it("follow the instance's own switch and ceiling too", async () => {
    const { space, page } = await team();
    const { gina } = await inviteGuest(page);
    setFeatures(space, { guests: true });
    setFeatures({ kind: "instance" }, { guests: false });
    expect((await gina.get(`/api/pages/${page}`)).statusCode).toBe(404);
    expect((await boris.post(`/api/pages/${page}/guests`, { email: "hugo@dehors.fr", role: "viewer" })).statusCode).toBe(403);
    setFeatures({ kind: "instance" }, { guests: null });
    expect((await gina.get(`/api/pages/${page}`)).statusCode).toBe(200);
    // The administrator's own switch keeps working as it always did.
    expect((await boris.put("/api/admin/settings", { allowGuests: false })).statusCode).toBe(200);
    expect((await boris.post(`/api/pages/${page}/guests`, { email: "hugo@dehors.fr", role: "viewer" })).json().error).toBe("guests_off");
  });
});
