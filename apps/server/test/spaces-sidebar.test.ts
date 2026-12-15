import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
});

const spaces = async (c: Client) => (await c.get("/api/workspaces")).json().workspaces as { id: string; name: string; kind: string; icon: string | null }[];

describe("spaces in the sidebar", () => {
  it("are listed in each user's own order, new spaces after the placed ones", async () => {
    const personal = await boris.personalWorkspace();
    const a = (await boris.post("/api/workspaces", { name: "A" })).json().workspace.id;
    const b = (await boris.post("/api/workspaces", { name: "B" })).json().workspace.id;
    await boris.put(`/api/workspaces/${b}/members`, { userId: await alice.id(), role: "editor" });
    expect((await spaces(boris)).map((w) => w.id)).toEqual([personal, a, b]);

    expect((await boris.post("/api/workspaces/order", { workspaceIds: [b, personal, a] })).statusCode).toBe(200);
    expect((await spaces(boris)).map((w) => w.id)).toEqual([b, personal, a]);
    const c = (await boris.post("/api/workspaces", { name: "C" })).json().workspace.id;
    expect((await spaces(boris)).map((w) => w.id)).toEqual([b, personal, a, c]);

    // Alice's sidebar is untouched: her personal space, then B.
    expect((await spaces(alice)).map((w) => w.id)).toEqual([await alice.personalWorkspace(), b]);
  });

  it("have an icon and a name only owners can change, the starter space too", async () => {
    const personal = await boris.personalWorkspace();
    const team = (await boris.post("/api/workspaces", { name: "Team" })).json().workspace.id;
    await boris.put(`/api/workspaces/${team}/members`, { userId: await alice.id(), role: "editor" });

    expect((await boris.patch(`/api/workspaces/${team}`, { icon: "🚀" })).statusCode).toBe(200);
    expect((await boris.patch(`/api/workspaces/${personal}`, { icon: "🏠" })).statusCode).toBe(200);
    expect((await spaces(boris)).map((w) => w.icon)).toEqual(["🏠", "🚀"]);
    expect((await spaces(alice)).find((w) => w.id === team)!.icon).toBe("🚀");

    expect((await alice.patch(`/api/workspaces/${team}`, { icon: "🐢" })).statusCode).toBe(404);
    // The space a member starts with can be renamed too.
    expect((await boris.patch(`/api/workspaces/${personal}`, { name: "Mine" })).statusCode).toBe(200);
    // The icon is kept on rename, and removed with null.
    await boris.patch(`/api/workspaces/${team}`, { name: "Team 2" });
    expect((await spaces(boris))[1]).toMatchObject({ name: "Team 2", icon: "🚀" });
    await boris.patch(`/api/workspaces/${team}`, { icon: null });
    expect((await spaces(boris))[1]!.icon).toBeNull();
  });
});
