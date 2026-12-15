import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { moveAccountPages } from "../src/own-space.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password", locale: "en" });
});

const spaces = async (c: Client) => (await c.get("/api/workspaces")).json().workspaces as { id: string; name: string; kind: string; role: string }[];

describe("the space every member starts with", () => {
  it("is named in the member's language and is an ordinary space: renamed, shared, left and deleted like any other", async () => {
    expect(await spaces(alice)).toEqual([expect.objectContaining({ name: "Personal space", kind: "shared", role: "owner" })]);
    const own = await boris.personalWorkspace();
    expect((await spaces(boris))[0]).toMatchObject({ id: own, name: "Espace personnel" });

    expect((await boris.patch(`/api/workspaces/${own}`, { name: "Maison" })).statusCode).toBe(200);
    expect((await boris.put(`/api/workspaces/${own}/members`, { userId: await alice.id(), role: "editor" })).statusCode).toBe(200);
    expect(await spaces(alice)).toEqual(expect.arrayContaining([expect.objectContaining({ id: own, name: "Maison", role: "editor" })]));
    // Its last owner can't leave it, but anyone else can.
    expect((await boris.delete(`/api/workspaces/${own}/members/${await boris.id()}`)).statusCode).toBe(409);
    expect((await alice.delete(`/api/workspaces/${own}/members/${await alice.id()}`)).statusCode).toBe(200);
    expect((await boris.delete(`/api/workspaces/${own}`)).statusCode).toBe(200);
    expect(await spaces(boris)).toEqual([]);
  });

  it("keeps the home page and the inbox out of every space, private to the account", async () => {
    const own = await alice.personalWorkspace();
    const home = (await alice.get("/api/home")).json().pageId;
    const inbox = (await alice.get("/api/inbox")).json().pageId;
    const note = (await alice.post("/api/inbox", { text: "Idée secrète" })).json().page.id;
    const account = (await alice.get("/api/account-space")).json().id;
    for (const id of [home, inbox, note]) expect((await alice.get(`/api/pages/${id}`)).json().page.workspaceId).toBe(account);
    // The account space is in no list, and nobody can be added to it, nor can it be renamed or deleted.
    expect((await spaces(alice)).map((w) => w.id)).toEqual([own]);
    expect((await alice.put(`/api/workspaces/${account}/members`, { userId: await boris.id(), role: "viewer" })).statusCode).toBe(404);
    expect((await alice.patch(`/api/workspaces/${account}`, { name: "Mine" })).statusCode).toBe(404);
    expect((await alice.delete(`/api/workspaces/${account}`)).statusCode).toBe(404);
    expect((await alice.delete(`/api/workspaces/${account}/members/${await alice.id()}`)).statusCode).toBe(404);
    // Sharing the space she starts with shares none of it.
    await alice.put(`/api/workspaces/${own}/members`, { userId: await boris.id(), role: "owner" });
    for (const id of [home, inbox, note]) expect((await boris.get(`/api/pages/${id}`)).statusCode).toBe(404);
    // Home and Inbox stay in the account space; a note is filed by moving it to a space.
    for (const id of [home, inbox]) {
      expect((await alice.post(`/api/pages/${id}/move`, { workspaceId: own, parentId: null })).json().error).toBe("account_page");
    }
    expect((await alice.post(`/api/pages/${note}/move`, { workspaceId: own, parentId: null })).statusCode).toBe(200);
    expect((await boris.get(`/api/pages/${note}`)).statusCode).toBe(200);
    // Deleting all her spaces leaves Home and Inbox where they are.
    expect((await alice.delete(`/api/workspaces/${own}`)).statusCode).toBe(200);
    expect((await alice.get("/api/home")).json().pageId).toBe(home);
    expect((await alice.get("/api/inbox")).json().pageId).toBe(inbox);
  });

  it("lets any token of the account capture to the inbox", async () => {
    const own = await alice.personalWorkspace();
    const token = (await alice.post("/api/tokens", { name: "script", workspaceIds: [own], readOnly: false, expiresInDays: null })).json().token;
    const res = await app.inject({ method: "POST", url: "/api/inbox", headers: { authorization: `Bearer ${token}` }, payload: { text: "Par script" } });
    expect(res.statusCode).toBe(200);
    expect((await alice.get("/api/inbox")).json().items.map((i: { title: string }) => i.title)).toEqual(["Par script"]);
  });

  it("moves a home page and an inbox made in a space before, with the inbox's notes, when the server starts", async () => {
    const own = await alice.personalWorkspace();
    const inbox = (await alice.get("/api/inbox")).json().pageId;
    const note = (await alice.post("/api/inbox", { text: "Ancienne note" })).json().page.id;
    const account = (await alice.get("/api/account-space")).json().id;
    // As the previous version left them.
    app.db.$client.prepare("UPDATE pages SET workspace_id = ? WHERE id IN (?, ?)").run(own, inbox, note);
    moveAccountPages(app.db);
    for (const id of [inbox, note]) expect((await alice.get(`/api/pages/${id}`)).json().page.workspaceId).toBe(account);
  });
});
