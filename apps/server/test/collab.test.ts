import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import * as Y from "yjs";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let base: string;
let boris: Client;
let alice: Client;
let eve: Client;
const providers: HocuspocusProvider[] = [];

beforeEach(async () => {
  app = await makeApp();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as { port: number }).port;
  base = `127.0.0.1:${port}`;
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  eve = await inviteUser(app, boris, { name: "Eve", email: "eve@example.com", password: "eve-password" });
});

afterEach(async () => {
  for (const p of providers.splice(0)) {
    p.destroy();
    p.configuration.websocketProvider.destroy();
  }
  await app.close();
});

/** A browser's WebSocket to the editing server (cookie auth): one socket can carry several pages. */
function socketFor(c: Client, origin?: string) {
  const cookie = c.cookie;
  class CookieWebSocket extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie, ...(origin ? { origin } : {}) } });
      // A refused session keeps reconnecting: closing it in afterEach while a new attempt is still connecting makes
      // ws emit "closed before the connection was established", with no listener left once the provider is destroyed.
      this.on("error", () => {});
    }
  }
  return new HocuspocusProviderWebsocket({ url: `ws://${base}/collab`, WebSocketPolyfill: CookieWebSocket });
}

/** Opens a collaborative session on a page as the given client, on its own socket or on the one given. */
function connect(c: Client, pageId: string, origin?: string, websocketProvider = socketFor(c, origin)) {
  const doc = new Y.Doc();
  let failed = false;
  const provider = new HocuspocusProvider({ websocketProvider, name: pageId, document: doc, token: "session", onAuthenticationFailed: () => (failed = true) });
  provider.attach();
  providers.push(provider);
  const synced = new Promise<boolean>((resolve) => {
    provider.on("synced", () => resolve(true));
    provider.on("authenticationFailed", () => resolve(false));
    setTimeout(() => resolve(false), 3000);
  });
  return { doc, provider, synced, failed: () => failed };
}

function write(doc: Y.Doc, text: string) {
  const frag = doc.getXmlFragment("default");
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(text)]);
  frag.insert(frag.length, [p]);
}

const textOf = (doc: Y.Doc) => doc.getXmlFragment("default").toString();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("real-time editing", { timeout: 15000 }, () => {
  it("syncs two editors and saves the content", async () => {
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Notes");
    await boris.put(`/api/pages/${page}/shares`, { userId: await alice.id(), role: "editor" });

    const a = connect(boris, page);
    const b = connect(alice, page);
    expect(await a.synced).toBe(true);
    expect(await b.synced).toBe(true);

    write(a.doc, "Bonjour Alice");
    await expect.poll(() => textOf(b.doc)).toContain("Bonjour Alice");
    write(b.doc, "Salut Boris");
    await expect.poll(() => textOf(a.doc)).toContain("Salut Boris");

    // Saved (debounced) to the database, as ProseMirror JSON and plain text.
    const stored = app.db.$client.prepare<[string], { content_text: string; content_json: string }>("SELECT content_text, content_json FROM pages WHERE id = ?");
    await expect.poll(() => stored.get(page)?.content_text, { timeout: 5_000 }).toBe("Bonjour Alice\nSalut Boris");
    expect(JSON.parse(stored.get(page)!.content_json).content[0]).toEqual({ type: "paragraph", content: [{ type: "text", text: "Bonjour Alice" }] });
  });

  it("a viewer receives changes but can't change anything", async () => {
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Notes");
    await boris.put(`/api/pages/${page}/shares`, { userId: await alice.id(), role: "viewer" });

    const a = connect(boris, page);
    const b = connect(alice, page);
    await a.synced;
    expect(await b.synced).toBe(true);
    write(a.doc, "Version officielle");
    await wait(300);
    expect(textOf(b.doc)).toContain("Version officielle");

    write(b.doc, "Modification pirate");
    await wait(500);
    expect(textOf(a.doc)).not.toContain("pirate");
    await wait(2000);
    const row = app.db.$client.prepare("SELECT content_text FROM pages WHERE id = ?").get(page) as { content_text: string };
    expect(row.content_text).toBe("Version officielle");
  });

  it("refuses a user without access, an anonymous visitor and another origin", async () => {
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Secret");
    const owner = connect(boris, page);
    await owner.synced;
    write(owner.doc, "Code du coffre : 1234");
    await wait(300);

    const intruder = connect(eve, page);
    const anon = connect(new Client(app), page);
    const crossSite = connect(boris, page, "https://evil.example.com");
    expect(await Promise.all([intruder.synced, anon.synced, crossSite.synced])).toEqual([false, false, false]);
    expect(textOf(intruder.doc)).toBe("");
    expect(textOf(crossSite.doc)).toBe("");
  });

  it("removing the share ends the current session", async () => {
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Notes");
    const aliceId = await alice.id();
    await boris.put(`/api/pages/${page}/shares`, { userId: aliceId, role: "editor" });
    const a = connect(boris, page);
    const b = connect(alice, page);
    await a.synced;
    expect(await b.synced).toBe(true);

    await boris.delete(`/api/pages/${page}/shares/${aliceId}`);
    await wait(1500);
    write(a.doc, "Après le retrait");
    await wait(500);
    expect(textOf(b.doc)).not.toContain("Après le retrait");

    // The owner was reconnected transparently and keeps collaborating.
    const again = connect(boris, page);
    expect(await again.synced).toBe(true);
    await wait(300);
    expect(textOf(again.doc)).toContain("Après le retrait");
  });

  /** Counts how often a session's socket was closed. */
  function closings(s: ReturnType<typeof connect>) {
    let n = 0;
    s.provider.configuration.websocketProvider.on("disconnect", () => n++);
    return () => n;
  }

  it.each(["guest", "member"])("takes the old role from a %s who is invited again with a lower one, in the sessions already open", async (role) => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Projet");
    const aliceId = await alice.id();
    app.db.$client.prepare("UPDATE users SET role = ?, email_verified = 1 WHERE id = ?").run(role, aliceId);
    const invite = async (as: string) => {
      const res = await boris.post(`/api/pages/${page}/guests`, { email: "alice@example.com", role: as });
      expect(res.json()).toEqual({ shared: true });
    };
    await invite("editor");
    const live = connect(alice, page);
    const owner = connect(boris, page);
    expect(await live.synced).toBe(true);
    expect(await owner.synced).toBe(true);
    write(live.doc, "avant");
    await expect.poll(() => textOf(owner.doc)).toContain("avant");
    const events = await fetch(`http://${base}/api/events`, { headers: { cookie: alice.cookie } });
    const reader = events.body!.getReader();
    await reader.read();

    const closed = new Promise((resolve) => live.provider.configuration.websocketProvider.on("disconnect", () => resolve("closed")));
    const told = (async () => {
      let text = "";
      while (!text.includes('"type":"access"')) text += new TextDecoder().decode((await reader.read()).value);
      return "told";
    })();
    await invite("viewer");
    // The next request, the editing room and the stream of events, all within a second.
    expect((await alice.patch(`/api/pages/${page}`, { title: "Pris" })).statusCode).toBe(404);
    const second = () => wait(1000).then(() => "too late");
    expect(await Promise.all([closed, told].map((done) => Promise.race([done, second()])))).toEqual(["closed", "told"]);
    write(live.doc, "après");
    await wait(600);
    expect(textOf(owner.doc)).not.toContain("après");
    await reader.cancel();
    // The page can still be read, live.
    write(owner.doc, "suite");
    await expect.poll(() => textOf(live.doc)).toContain("suite");
  });

  it("leaves everybody connected when somebody without an account is invited", async () => {
    const page = await boris.createPage(await boris.personalWorkspace(), "Projet");
    const owner = connect(boris, page);
    expect(await owner.synced).toBe(true);
    const drops = closings(owner);
    expect((await boris.post(`/api/pages/${page}/guests`, { email: "new@example.com", role: "viewer" })).json()).toMatchObject({ shared: false });
    await wait(300);
    expect(drops()).toBe(0);
  });

  it("reconnects only browser sockets carrying a guest room revoked by a policy PATCH", async () => {
    const workspace = await boris.personalWorkspace();
    const otherWorkspace = await alice.personalWorkspace();
    const root = await alice.createPage(otherWorkspace, "Shared root");
    const child = await boris.createPage(workspace, "Shared child");
    app.db.$client.prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(root, child);
    const invite = await alice.post(`/api/pages/${root}/guests`, { email: "gina@example.test", role: "editor" });
    expect(invite.statusCode, invite.body).toBe(200);
    const guest = new Client(app);
    const accepted = await guest.post(`/api/invitations/${invite.json().url.split("/invite/")[1]}/accept`, {
      name: "Gina", email: "gina@example.test", password: "example-password",
    });
    expect(accepted.statusCode, accepted.body).toBe(200);

    const owner = connect(boris, child);
    const affected = connect(guest, child);
    const otherGuest = connect(guest, root);
    const otherOwner = connect(alice, root);
    for (const live of [owner, affected, otherGuest, otherOwner]) expect(await live.synced).toBe(true);
    const ownerClosed = closings(owner);
    const affectedClosed = closings(affected);
    const otherClosed = closings(otherGuest);
    const otherOwnerClosed = closings(otherOwner);

    const accountId = await boris.id();
    const key = await boris.post("/api/admin/machine-keys", { name: "Policy", scope: { kind: "instance" }, actions: ["policy:write"] });
    expect(key.statusCode, key.body).toBe(200);
    const patch = (body: object, version: number) => new Client(app).request("PATCH", `/api/machine/v1/accounts/${accountId}/policy`, body, {
      authorization: `Bearer ${key.json().secret}`, "if-match": `"${version}"`,
    });
    expect((await patch({ limits: { historyDays: 30 }, features: { publicLinks: false } }, 0)).statusCode).toBe(200);
    const received = new Promise((resolve) => affected.doc.once("update", resolve));
    write(owner.doc, "Still connected after limit update");
    await received;
    expect(affectedClosed()).toBe(0);

    const closed = new Promise((resolve) =>
      affected.provider.configuration.websocketProvider.on("disconnect", ({ event }: { event: { code: number; reason: string } }) =>
        resolve({ code: event.code, reason: event.reason }),
      ),
    );
    expect((await patch({ features: { guests: false } }, 1)).statusCode).toBe(200);
    expect(await closed).toEqual({ code: 4000, reason: "revalidate" });
    expect(await connect(guest, child).synced).toBe(false);
    const otherReceived = new Promise((resolve) => otherGuest.doc.once("update", resolve));
    write(otherOwner.doc, "Shared root stays connected");
    await otherReceived;
    expect(textOf(otherGuest.doc)).toContain("Shared root stays connected");
    expect([ownerClosed(), otherClosed(), otherOwnerClosed()]).toEqual([0, 0, 0]);

    expect((await patch({ features: { guests: null } }, 2)).statusCode).toBe(200);
    expect(await connect(guest, child).synced).toBe(true);
    expect([ownerClosed(), otherClosed(), otherOwnerClosed()]).toEqual([0, 0, 0]);
  });

  it("moving a page under another parent ends its sessions, and only its own", async () => {
    const ws = await boris.personalWorkspace();
    const shared = await boris.createPage(ws, "Projet");
    const child = await boris.createPage(ws, "Compte rendu", shared);
    const elsewhere = await boris.createPage(ws, "Ailleurs");
    const other = await boris.createPage(ws, "Autre");
    await boris.put(`/api/pages/${shared}/shares`, { userId: await alice.id(), role: "editor" });
    await boris.put(`/api/pages/${other}/shares`, { userId: await alice.id(), role: "editor" });

    const owner = connect(boris, child);
    const moved = connect(alice, child);
    const ownerOther = connect(boris, other);
    const untouched = connect(alice, other);
    for (const s of [owner, moved, ownerOther, untouched]) expect(await s.synced).toBe(true);
    const untouchedClosed = closings(untouched);

    expect((await boris.post(`/api/pages/${child}/move`, { parentId: elsewhere })).statusCode).toBe(200);
    await wait(1500);
    write(owner.doc, "Après le déplacement");
    write(ownerOther.doc, "Toujours partagé");
    await wait(500);
    expect(textOf(moved.doc)).not.toContain("Après le déplacement");
    // Alice's other page kept its session, uninterrupted.
    expect(textOf(untouched.doc)).toContain("Toujours partagé");
    expect(untouchedClosed()).toBe(0);
  });

  it("putting database rows in the trash ends their sessions, and only theirs", async () => {
    const ws = await boris.personalWorkspace();
    const d = (await boris.post("/api/databases", { workspaceId: ws, parentId: null, title: "Tâches" })).json().database;
    const row = (await boris.post(`/api/databases/${d.id}/rows`, { values: {} })).json().row.id as string;
    const kept = (await boris.post(`/api/databases/${d.id}/rows`, { values: {} })).json().row.id as string;
    await boris.put(`/api/pages/${d.id}/shares`, { userId: await alice.id(), role: "editor" });

    const trashed = connect(alice, row);
    const other = connect(alice, kept);
    const owner = connect(boris, kept);
    for (const s of [trashed, other, owner]) expect(await s.synced).toBe(true);
    const otherClosed = closings(other);

    expect((await boris.post(`/api/databases/${d.id}/rows/delete`, { ids: [row] })).statusCode).toBe(200);
    await wait(1500);
    write(trashed.doc, "Écrit dans la corbeille");
    write(owner.doc, "Ligne gardée");
    await wait(500);
    expect(textOf(other.doc)).toContain("Ligne gardée");
    expect(otherClosed()).toBe(0);
    // Nobody is editing the trashed row any more, and what was written there after is not kept.
    expect(app.collab.documents.get(row)?.getConnectionsCount() ?? 0).toBe(0);
    await wait(2000);
    expect((await boris.get(`/api/pages/${row}/content?format=markdown`)).body).not.toContain("Écrit dans la corbeille");
  });

  const storedText = (id: string) =>
    app.db.$client.prepare<[string], { content_text: string }>("SELECT content_text FROM pages WHERE id = ?").get(id)?.content_text;
  const live = (s: ReturnType<typeof connect>) => s.provider.isSynced && s.provider.isAuthenticated;

  it("an editor who keeps access through a move is reconnected and synced again, keeping what was typed meanwhile", async () => {
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Compte rendu");
    const other = await boris.createPage(ws, "Autre");
    const elsewhere = await boris.createPage(ws, "Ailleurs");
    for (const id of [page, other]) await boris.put(`/api/pages/${id}/shares`, { userId: await alice.id(), role: "editor" });
    // Alice has both pages open on one socket.
    const socket = socketFor(alice);
    const moved = connect(alice, page, undefined, socket);
    const kept = connect(alice, other, undefined, socket);
    const owner = connect(boris, page);
    for (const s of [moved, kept, owner]) expect(await s.synced).toBe(true);
    const reset = closings(moved);

    expect((await boris.post(`/api/pages/${page}/move`, { parentId: elsewhere })).statusCode).toBe(200);
    write(moved.doc, "Tapé pendant le déplacement");
    write(kept.doc, "Sur l'autre page");
    // Her socket is reset: both pages are authorized again and synced.
    await expect.poll(reset, { timeout: 5_000 }).toBeGreaterThan(0);
    await expect.poll(() => live(moved) && live(kept), { timeout: 5_000 }).toBe(true);
    write(moved.doc, "Tapé après");
    await expect.poll(() => textOf(owner.doc), { timeout: 5_000 }).toContain("Tapé après");
    await expect.poll(() => storedText(page), { timeout: 5_000 }).toBe("Tapé pendant le déplacement\nTapé après");
    await expect.poll(() => storedText(other), { timeout: 5_000 }).toBe("Sur l'autre page");
  });

  it("an editor of a page put in the trash is refused when it reconnects, and the other pages on its socket come back", async () => {
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Brouillon");
    const other = await boris.createPage(ws, "Autre");
    for (const id of [page, other]) await boris.put(`/api/pages/${id}/shares`, { userId: await alice.id(), role: "editor" });
    const socket = socketFor(alice);
    const trashed = connect(alice, page, undefined, socket);
    const kept = connect(alice, other, undefined, socket);
    for (const s of [trashed, kept]) expect(await s.synced).toBe(true);

    expect((await boris.delete(`/api/pages/${page}`)).statusCode).toBe(200);
    await expect.poll(trashed.failed, { timeout: 5_000 }).toBe(true);
    expect(live(trashed)).toBe(false);
    write(trashed.doc, "Écrit dans la corbeille");
    await expect.poll(() => live(kept), { timeout: 5_000 }).toBe(true);
    write(kept.doc, "Toujours là");
    await expect.poll(() => storedText(other), { timeout: 5_000 }).toBe("Toujours là");
    expect(storedText(page) ?? "").not.toContain("Écrit dans la corbeille");
  });

  it("an editor who loses access through a move is refused when it reconnects, and nothing it types is kept", async () => {
    const ws = await boris.personalWorkspace();
    const shared = await boris.createPage(ws, "Projet");
    const page = await boris.createPage(ws, "Compte rendu", shared);
    const elsewhere = await boris.createPage(ws, "Privé");
    await boris.put(`/api/pages/${shared}/shares`, { userId: await alice.id(), role: "editor" });
    const lost = connect(alice, page);
    const owner = connect(boris, page);
    for (const s of [lost, owner]) expect(await s.synced).toBe(true);

    expect((await boris.post(`/api/pages/${page}/move`, { parentId: elsewhere })).statusCode).toBe(200);
    await expect.poll(lost.failed, { timeout: 5_000 }).toBe(true);
    expect(live(lost)).toBe(false);
    write(lost.doc, "Écrit sans accès");
    write(owner.doc, "Le propriétaire continue");
    await expect.poll(() => storedText(page), { timeout: 5_000 }).toBe("Le propriétaire continue");
    await wait(500);
    expect(textOf(owner.doc)).not.toContain("Écrit sans accès");
  });

  it("changing one's password or signing out ends the sessions it signed out, and only those", async () => {
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Notes");
    await boris.put(`/api/pages/${page}/shares`, { userId: await alice.id(), role: "editor" });
    // Alice on two devices: the second one signs in on its own.
    const laptop = new Client(app);
    expect((await laptop.post("/api/auth/login", { email: "alice@example.com", password: "alice-password" })).statusCode).toBe(200);
    const phone = new Client(app);
    expect((await phone.post("/api/auth/login", { email: "alice@example.com", password: "alice-password" })).statusCode).toBe(200);

    const owner = connect(boris, page);
    const onLaptop = connect(laptop, page);
    const onPhone = connect(phone, page);
    const elsewhere = connect(eve, await eve.createPage(await eve.personalWorkspace(), "Eve"));
    for (const s of [owner, onLaptop, onPhone, elsewhere]) expect(await s.synced).toBe(true);
    const ownerClosed = closings(owner);
    const elsewhereClosed = closings(elsewhere);

    // Signing out on the phone ends the phone's session only.
    expect((await phone.post("/api/auth/logout")).statusCode).toBe(200);
    await wait(1500);
    write(owner.doc, "Après la déconnexion");
    await wait(500);
    expect(textOf(onPhone.doc)).not.toContain("Après la déconnexion");
    expect(textOf(onLaptop.doc)).toContain("Après la déconnexion");

    // A password changed from another device signs the laptop out, live editing included.
    expect((await alice.patch("/api/auth/me", { currentPassword: "alice-password", newPassword: "alice-new-password" })).statusCode).toBe(200);
    await wait(1500);
    write(owner.doc, "Après le nouveau mot de passe");
    await wait(500);
    expect(textOf(onLaptop.doc)).not.toContain("Après le nouveau mot de passe");
    expect(ownerClosed()).toBe(0);
    expect(elsewhereClosed()).toBe(0);
  });

  it("taking someone out of a group ends the sessions the group gave them", async () => {
    const ws = (await boris.post("/api/workspaces", { name: "Marketing" })).json().workspace.id as string;
    const inSpace = await boris.createPage(ws, "Plan média");
    const shared = await boris.createPage(await boris.personalWorkspace(), "Compte rendu");
    const aliceId = await alice.id();
    const group = (await boris.post("/api/admin/groups", { name: "Marketing" })).json().group.id as string;
    await boris.put(`/api/admin/groups/${group}/members`, { userId: aliceId });
    await boris.put(`/api/workspaces/${ws}/groups`, { groupId: group, role: "editor" });
    await boris.put(`/api/pages/${shared}/group-shares`, { groupId: group, role: "editor" });

    const owner = [connect(boris, inSpace), connect(boris, shared)];
    const member = [connect(alice, inSpace), connect(alice, shared)];
    for (const s of [...owner, ...member]) expect(await s.synced).toBe(true);

    expect((await boris.delete(`/api/admin/groups/${group}/members/${aliceId}`)).statusCode).toBe(200);
    await wait(1500);
    for (const [i, s] of member.entries()) {
      write(owner[i]!.doc, "Après le départ du groupe");
      write(s.doc, "Écrit après le départ");
    }
    await wait(500);
    for (const [i, s] of member.entries()) {
      expect(textOf(s.doc)).not.toContain("Après le départ du groupe");
      expect(textOf(owner[i]!.doc)).not.toContain("Écrit après le départ");
    }
  });

  it("deleting a group ends the sessions it gave", async () => {
    const ws = (await boris.post("/api/workspaces", { name: "Marketing" })).json().workspace.id as string;
    const page = await boris.createPage(ws, "Plan média");
    const group = (await boris.post("/api/admin/groups", { name: "Marketing" })).json().group.id as string;
    await boris.put(`/api/admin/groups/${group}/members`, { userId: await alice.id() });
    await boris.put(`/api/workspaces/${ws}/groups`, { groupId: group, role: "editor" });
    const a = connect(boris, page);
    const b = connect(alice, page);
    expect(await a.synced).toBe(true);
    expect(await b.synced).toBe(true);

    expect((await boris.delete(`/api/admin/groups/${group}`)).statusCode).toBe(200);
    await wait(1500);
    write(a.doc, "Après la suppression du groupe");
    await wait(500);
    expect(textOf(b.doc)).not.toContain("Après la suppression du groupe");
  });

  it("the content is visible through the public link, without leaking linked private pages", async () => {
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Recette");
    const secret = await boris.createPage(ws, "Journal intime");
    const a = connect(boris, page);
    await a.synced;
    write(a.doc, "Farine, oeufs");
    const frag = a.doc.getXmlFragment("default");
    const p = new Y.XmlElement("paragraph");
    const link = new Y.XmlElement("pageLink");
    link.setAttribute("pageId", secret);
    link.setAttribute("title", "Journal intime");
    p.insert(0, [link]);
    frag.insert(frag.length, [p]);
    await wait(2200);

    const pub = (await boris.put(`/api/pages/${page}/public-link`, {})).json().link;
    const res = (await new Client(app).get(`/api/public/${pub.token}/pages/${page}`)).json();
    expect(JSON.stringify(res.page.content)).toContain("Farine, oeufs");
    expect(JSON.stringify(res.page.content)).not.toContain("Journal intime");
    expect(JSON.stringify(res.page.content)).not.toContain(secret);
  });
});

describe("attached files", () => {
  async function upload(c: Client, pageId: string, name: string, type: string, body: string) {
    const form = new FormData();
    form.append("file", new Blob([body], { type }), name);
    return fetch(`http://${base}/api/pages/${pageId}/attachments`, { method: "POST", body: form, headers: { cookie: c.cookie } });
  }

  it("only those who see the page see its files", async () => {
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Factures");
    const res = await upload(boris, page, "facture.pdf", "application/pdf", "%PDF-1.4 facture");
    expect(res.status).toBe(200);
    const { attachment } = (await res.json()) as { attachment: { id: string; url: string } };

    const own = await boris.get(attachment.url);
    expect(own.statusCode).toBe(200);
    expect(own.body).toBe("%PDF-1.4 facture");
    expect(own.headers["content-type"]).toBe("application/pdf");

    expect((await alice.get(attachment.url)).statusCode).toBe(404);
    expect((await new Client(app).get(attachment.url)).statusCode).toBe(401);
    expect((await upload(alice, page, "x.txt", "text/plain", "x")).status).toBe(404);

    await boris.put(`/api/pages/${page}/shares`, { userId: await alice.id(), role: "viewer" });
    expect((await alice.get(attachment.url)).statusCode).toBe(200);
    expect((await upload(alice, page, "x.txt", "text/plain", "x")).status).toBe(404);

    const link = (await boris.put(`/api/pages/${page}/public-link`, {})).json().link;
    expect((await new Client(app).get(`/api/public/${link.token}/attachments/${attachment.id}`)).statusCode).toBe(200);
  });

  it("an HTML or SVG file is always downloaded, never displayed", async () => {
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Pièges");
    for (const [name, type] of [["x.html", "text/html"], ["x.svg", "image/svg+xml"]]) {
      const { attachment } = (await (await upload(boris, page, name, type, "<script>alert(1)</script>")).json()) as { attachment: { url: string } };
      const res = await boris.get(attachment.url);
      expect(res.headers["content-type"]).toBe("application/octet-stream");
      expect(res.headers["content-disposition"]).toMatch(/^attachment/);
    }
  });

  it("permanent deletion also removes the files from disk", async () => {
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Temp");
    const { attachment } = (await (await upload(boris, page, "a.txt", "text/plain", "hello")).json()) as { attachment: { id: string } };
    const fs = await import("node:fs");
    const file = `${app.config.dataDir}/uploads/${attachment.id}`;
    expect(fs.existsSync(file)).toBe(true);
    await boris.delete(`/api/pages/${page}`);
    await boris.delete(`/api/pages/${page}/permanent`);
    expect(fs.existsSync(file)).toBe(false);
  });
});
