import { afterEach, expect, it, vi } from "vitest";
import { createSession, SESSION_COOKIE } from "../../server/src/auth/sessions.ts";
import { teamMembers, teams, users } from "../../server/src/db/schema.ts";
import { Client, makeApp } from "../../server/test/helpers.ts";
import { changeTeamGroup, readTeamGroups, UnconfirmedGroupChange } from "../src/team-groups/client.ts";
import { grantDirectoryContext, readTeamDirectory, readTeams } from "../src/team-workspaces/client.ts";

afterEach(() => vi.unstubAllGlobals());

async function fixture(work) {
  const app = await makeApp();
  try {
    const people = {};
    for (const id of ["owner", "manager", "reader", "outsider"]) {
      app.db
        .insert(users)
        .values({ id, name: id, email: `${id}@example.test`, role: "member", passwordHash: "fixture" })
        .run();
      people[id] = new Client(app);
      people[id].cookie = `${SESSION_COOKIE}=${createSession(app.db, id).token}`;
    }
    app.db
      .insert(teams)
      .values([
        { id: "red", name: "Red" },
        { id: "blue", name: "Blue" },
      ])
      .run();
    app.db
      .insert(teamMembers)
      .values([
        { teamId: "red", userId: "owner", role: "owner" },
        { teamId: "red", userId: "manager", role: "admin" },
        { teamId: "red", userId: "reader", role: "member" },
        { teamId: "blue", userId: "outsider", role: "owner" },
      ])
      .run();

    let acting = "owner";
    let dropResponse = false;
    const writes = [];
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("location", { origin: app.config.appUrl });
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("fetch", async (url, options) => {
      const result = await app.inject({
        url,
        method: options.method,
        payload: options.body,
        headers: { ...options.headers, cookie: people[acting].cookie, origin: app.config.appUrl },
      });
      if (options.method !== "GET") {
        writes.push({ url, etag: options.headers["If-Match"], status: result.statusCode });
        if (dropResponse && result.statusCode === 204) throw new TypeError("Fixture lost the committed write response");
      }
      return new Response(result.body || null, { status: result.statusCode, headers: result.headers });
    });

    await work({
      people,
      signal: new AbortController().signal,
      writes,
      actAs(id) {
        acting = id;
      },
      loseResponse() {
        dropResponse = true;
      },
    });
  } finally {
    await app.close();
    app.db.$client.close();
  }
}

it("uses the share response for a page-only full grant and reads only that team's directory", async () =>
  fixture(async ({ people, signal, actAs }) => {
    const created = await people.owner.post("/api/teams/red/workspaces", { name: "Red space" });
    expect(created.statusCode).toBe(200);
    const workspaceId = created.json().workspace.id;
    const page = await people.owner.post("/api/pages", { workspaceId, parentId: null, title: "Page-only access" });
    expect(page.statusCode).toBe(200);
    const pageId = page.json().page.id;
    expect((await people.owner.put(`/api/pages/${pageId}/shares`, { userId: "reader", role: "full" })).statusCode).toBe(200);
    expect((await people.reader.get(`/api/workspaces/${workspaceId}/members`)).statusCode).toBe(404);

    const groups = await readTeamGroups("owner", "red", signal);
    await changeTeamGroup("owner", "red", groups.etag, { kind: "create", name: "Red readers" }, signal);
    actAs("outsider");
    const blue = await readTeamGroups("outsider", "blue", signal);
    await changeTeamGroup("outsider", "blue", blue.etag, { kind: "create", name: "Blue readers" }, signal);

    actAs("reader");
    const teams = await readTeams("reader", signal);
    expect(teams[0].workspaceIds).toEqual([]);
    const sharing = await people.reader.get(`/api/pages/${pageId}/shares`);
    expect(sharing.statusCode).toBe(200);
    const hint = sharing.json().team;
    expect(hint).toEqual({ id: "red", grantsOnly: true });
    expect(grantDirectoryContext(hint, teams, workspaceId, false, false)).toEqual({ team: hint, instance: false });
    const picker = await readTeamDirectory("reader", hint.id, signal);
    expect(picker.members.map(({ id }) => id)).toEqual(["manager", "owner", "reader"]);
    expect(picker.groups.map(({ name }) => name)).toEqual(["Red readers"]);
    await expect(readTeamDirectory("reader", "blue", signal)).rejects.toMatchObject({ status: 404 });
    await expect(readTeamGroups("reader", "red", signal)).rejects.toMatchObject({ status: 404 });

    const fetchForSession = globalThis.fetch;
    vi.stubGlobal("fetch", async (url, options) => {
      const response = await fetchForSession(url, options);
      if (url === "/api/teams/red/directory?offline-access=1") {
        expect(response.status).toBe(200);
        actAs("outsider");
      }
      return response;
    });
    await expect(readTeamDirectory("reader", "red", signal)).rejects.toMatchObject({ code: "team_session_unavailable" });
  }));

it("honors the reviewed ETag and reconciles ambiguous deletion without resubmitting", async () =>
  fixture(async ({ people, signal, writes, actAs, loseResponse }) => {
    actAs("manager");
    const list = () => readTeamGroups("manager", "red", signal);
    const initial = await list();
    await changeTeamGroup("manager", "red", initial.etag, { kind: "create", name: "Editors" }, signal);
    const created = await list();
    const [group] = created.groups;
    await changeTeamGroup("manager", "red", created.etag, { kind: "rename", groupId: group.id, name: "Readers" }, signal);
    const renamed = await list();
    const add = { kind: "add", groupId: group.id, memberId: "reader" };
    await changeTeamGroup("manager", "red", renamed.etag, add, signal);
    const room = await people.owner.post("/api/teams/red/workspaces", { name: "Red room" });
    const workspace = `/api/workspaces/${room.json().workspace.id}`;
    expect((await people.owner.put(`${workspace}/groups`, { groupId: group.id, role: "viewer" })).statusCode).toBe(200);
    expect((await people.reader.get(`${workspace}/members`)).statusCode).toBe(200);

    const review = await list();
    expect((await people.owner.post("/api/teams/red/groups", { name: "Another group" })).statusCode).toBe(201);
    const remove = { ...add, kind: "remove" };
    await expect(changeTeamGroup("manager", "red", review.etag, remove, signal)).rejects.toMatchObject({ status: 412 });
    expect(writes.at(-1)).toMatchObject({ etag: review.etag, status: 412 });
    expect((await list()).groups.find(({ id }) => id === group.id).memberIds).toEqual(["reader"]);
    const revised = await list();
    await changeTeamGroup("manager", "red", revised.etag, remove, signal);
    expect((await people.reader.get(`${workspace}/members`)).statusCode).toBe(404);

    await changeTeamGroup("manager", "red", (await list()).etag, add, signal);
    const beforeDelete = await list();
    const deletion = { kind: "delete", groupId: group.id };
    actAs("outsider");
    const beforeSwitch = writes.length;
    await expect(changeTeamGroup("manager", "red", beforeDelete.etag, deletion, signal)).rejects.toMatchObject({ code: "team_session_unavailable" });
    expect(writes).toHaveLength(beforeSwitch);

    actAs("manager");
    loseResponse();
    await expect(changeTeamGroup("manager", "red", beforeDelete.etag, deletion, signal)).rejects.toBeInstanceOf(UnconfirmedGroupChange);
    expect(writes.slice(beforeSwitch)).toEqual([{ url: `/api/teams/red/groups/${group.id}`, etag: beforeDelete.etag, status: 204 }]);
    expect((await list()).groups.map(({ name }) => name)).toEqual(["Another group"]);
    expect((await people.owner.get(`${workspace}/members`)).json().groups).toEqual([]);
    expect((await people.reader.get(`${workspace}/members`)).statusCode).toBe(404);
  }));

it("keeps ordinary and legacy spaces eligible for instance sharing", () => {
  const oldTeam = [{ id: "red", name: "Red", role: "owner", workspaceIds: ["red-space"] }];
  expect(grantDirectoryContext(undefined, null, "personal", false, false)).toEqual({ instance: true });
  expect(grantDirectoryContext(undefined, oldTeam, "personal", true, false)).toEqual({ instance: true });
  expect(grantDirectoryContext(undefined, oldTeam, "red-space", true, false)).toMatchObject({ instance: false, team: { id: "red" } });
  expect(grantDirectoryContext({ id: "red", grantsOnly: false }, oldTeam, "red-space", true, false)).toMatchObject({ instance: true, team: { id: "red" } });
  expect(grantDirectoryContext(undefined, undefined, "unknown", true, false)).toEqual({ instance: false });
  expect(grantDirectoryContext({ id: "red" }, oldTeam, "red-space", true, false)).toEqual({ instance: false });
});
