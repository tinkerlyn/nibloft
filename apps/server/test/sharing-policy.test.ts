import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { tIn, type ButtonConfigInput } from "@nibloft/shared";
import { attachments, invitations, pagePermissions, pages, publicForms, publicLinks } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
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
    app.db.update(pages).set({
      contentJson: { type: "doc", content: [{ type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: denied, title: "" } }] }] },
    }).where(eq(pages.id, leaf)).run();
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
