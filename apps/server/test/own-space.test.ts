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

  it("keeps Home private to the hidden account space", async () => {
    const own = await alice.personalWorkspace();
    const home = (await alice.get("/api/home")).json().pageId;
    const account = (await alice.get("/api/account-space")).json().id;
    expect((await alice.get(`/api/pages/${home}`)).json().page.workspaceId).toBe(account);
    expect((await spaces(alice)).map((w) => w.id)).toEqual([own]);
    expect((await alice.put(`/api/workspaces/${account}/members`, { userId: await boris.id(), role: "viewer" })).statusCode).toBe(404);
    expect((await alice.patch(`/api/workspaces/${account}`, { name: "Mine" })).statusCode).toBe(404);
    expect((await alice.delete(`/api/workspaces/${account}`)).statusCode).toBe(404);
    expect((await alice.delete(`/api/workspaces/${account}/members/${await alice.id()}`)).statusCode).toBe(404);
    await alice.put(`/api/workspaces/${own}/members`, { userId: await boris.id(), role: "owner" });
    expect((await boris.get(`/api/pages/${home}`)).statusCode).toBe(404);
    expect((await alice.post(`/api/pages/${home}/move`, { workspaceId: own, parentId: null })).json().error).toBe("account_page");
    expect((await alice.delete(`/api/workspaces/${own}`)).statusCode).toBe(200);
    expect((await alice.get("/api/home")).json().pageId).toBe(home);
  });

  it("moves a legacy Home and its children to the account space", async () => {
    const own = await alice.personalWorkspace();
    const home = (await alice.get("/api/home")).json().pageId;
    const account = (await alice.get("/api/account-space")).json().id;
    const child = await alice.createPage(account, "Child", home);
    app.db.$client.prepare("UPDATE pages SET workspace_id = ? WHERE id IN (?, ?)").run(own, home, child);
    moveAccountPages(app.db);
    for (const id of [home, child]) expect((await alice.get(`/api/pages/${id}`)).json().page.workspaceId).toBe(account);
  });
});
