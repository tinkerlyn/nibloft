import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import { createSession, findSessionUser, SESSION_COOKIE } from "../../server/src/auth/sessions.ts";
import { openDb } from "../../server/src/db/index.ts";
import { groups, teamMembers, teams, users } from "../../server/src/db/schema.ts";
import { browserTeamDiscoveryRoutes } from "../../server/src/routes/team-discovery.ts";
import { browserTeamGroupRoutes } from "../../server/src/routes/team-groups.ts";
import { teamWorkspaceRoutes, workspaceRoutes } from "../../server/src/routes/workspaces.ts";
import {
  createWorkspace,
  groupWorkspaces,
  readTeamDirectory,
  readTeams,
  reconcileWorkspaceCreation,
  teamLabel,
  UnconfirmedWorkspaceCreation,
} from "../src/team-workspaces/client.ts";

const serverRequire = createRequire(new URL("../../server/package.json", import.meta.url));
const fastify = serverRequire("fastify");

afterEach(() => vi.unstubAllGlobals());

it("joins only granted workspace IDs, scopes directory and writes, and reconciles a committed response lost in transit", async () => {
  const app = fastify();
  const db = openDb(":memory:");
  app.decorate("db", db);
  app.decorate("config", {});
  app.decorate("spaceFeatures", { onIn: () => new Map() });
  app.addHook("onRequest", async (req) => {
    const token = req.headers.cookie;
    req.cookies = { [SESSION_COOKIE]: token };
    req.user = token && findSessionUser(db, token);
  });
  app.get("/api/auth/me", (req) => ({ user: { id: req.user.id, role: req.user.role } }));
  await app.register(browserTeamDiscoveryRoutes, { prefix: "/api/auth" });
  await app.register(teamWorkspaceRoutes, { prefix: "/api/teams" });
  await app.register(browserTeamGroupRoutes, { prefix: "/api/teams" });
  await app.register(workspaceRoutes, { prefix: "/api/workspaces" });
  try {
    for (const id of ["alice", "bob"]) {
      db.insert(users)
        .values({ id, name: id, email: `${id}@example.test`, role: "member", passwordHash: "fixture" })
        .run();
    }
    db.insert(teams)
      .values([
        { id: "red", name: "Research" },
        { id: "blue", name: "Research" },
      ])
      .run();
    db.insert(teamMembers)
      .values([
        { teamId: "red", userId: "alice", role: "owner" },
        { teamId: "blue", userId: "alice", role: "member" },
        { teamId: "blue", userId: "bob", role: "admin" },
      ])
      .run();
    db.insert(groups)
      .values([
        { id: "red-group", name: "Readers", teamId: "red" },
        { id: "blue-group", name: "Readers", teamId: "blue" },
      ])
      .run();

    const alice = createSession(db, "alice").token;
    const bob = createSession(db, "bob").token;
    let cookie = bob;
    let dropResponse = false;
    let legacyDiscovery = false;
    const posts = [];
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("location", { origin: "http://localhost" });
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("fetch", async (url, init) => {
      if (legacyDiscovery && url.startsWith("/api/auth/me/teams?")) return new Response(null, { status: 404 });
      const response = await app.inject({ url, method: init.method, payload: init.body, headers: { ...init.headers, cookie } });
      if (init.method === "POST") {
        posts.push({ url, body: JSON.parse(init.body) });
        if (dropResponse && response.statusCode === 200) throw new TypeError("Fixture dropped response after commit");
      }
      return new Response(response.body || null, { status: response.statusCode, headers: response.headers });
    });

    const signal = new AbortController().signal;
    const [blue] = await readTeams("bob", signal);
    const hidden = await createWorkspace("bob", blue, "Notes", signal);
    cookie = alice;
    const discovered = await readTeams("alice", signal);
    const red = discovered.find(({ id }) => id === "red");
    const blueAsMember = discovered.find(({ id }) => id === "blue");
    expect(red.workspaceIds).toEqual([]);
    expect(blueAsMember.workspaceIds).toEqual([]);
    expect(teamLabel(red, discovered)).not.toBe(teamLabel(blueAsMember, discovered));
    await expect(createWorkspace("alice", blueAsMember, "Forbidden", signal)).rejects.toMatchObject({ code: "team_session_unavailable" });
    expect(posts).toHaveLength(1);
    expect(await readTeamDirectory("alice", "red", signal)).toEqual({
      members: [{ id: "alice", name: "alice" }],
      groups: [{ id: "red-group", name: "Readers" }],
    });

    const personal = await createWorkspace("alice", "personal", "Notes", signal);
    dropResponse = true;
    await expect(createWorkspace("alice", red, " Notes ", signal)).rejects.toBeInstanceOf(UnconfirmedWorkspaceCreation);
    const [created] = await reconcileWorkspaceCreation("alice", "Notes", red, signal);
    expect(created.name).toBe("Notes");
    expect(new Set([personal.id, created.id, hidden.id]).size).toBe(3);
    expect(posts).toEqual([
      { url: "/api/teams/blue/workspaces", body: { name: "Notes" } },
      { url: "/api/workspaces", body: { name: "Notes" } },
      { url: "/api/teams/red/workspaces", body: { name: "Notes" } },
    ]);
    const updated = await readTeams("alice", signal);
    expect(
      Object.fromEntries(groupWorkspaces(updated, [personal, created]).map(({ team, spaces }) => [team?.id ?? "personal", spaces.map(({ id }) => id)])),
    ).toEqual({ personal: [personal.id], red: [created.id], blue: [] });

    const route = `/api/workspaces/${created.id}/groups`;
    const groupGrant = (groupId) => app.inject({ url: route, method: "PUT", payload: { groupId, role: "viewer" }, headers: { cookie: alice } });
    expect((await groupGrant("red-group")).statusCode).toBe(200);
    expect((await groupGrant("blue-group")).statusCode).toBe(404);

    db.$client.prepare("DELETE FROM team_members WHERE user_id = ? AND team_id = ?").run("alice", "red");
    expect((await readTeams("alice", signal)).map(({ id }) => id)).toEqual(["blue"]);
    await expect(readTeamDirectory("alice", "red", signal)).rejects.toMatchObject({ status: 404 });

    legacyDiscovery = true;
    expect(await readTeams("alice", signal)).toBeNull();
    cookie = bob;
    await expect(readTeams("alice", signal)).rejects.toMatchObject({ code: "team_session_unavailable" });
    vi.stubGlobal("navigator", { onLine: false });
    await expect(createWorkspace("bob", blue, "Offline", signal)).rejects.toMatchObject({ code: "team_session_unavailable" });
    expect(posts).toHaveLength(3);
  } finally {
    await app.close();
    db.$client.close();
  }
});
