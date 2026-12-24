import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createSession, SESSION_COOKIE } from "../../../server/src/auth/sessions.ts";
import { teamMembers, teams, users, workspaceMembers, workspaceOwnership, workspaces } from "../../../server/src/db/schema.ts";
import { instanceId } from "../../../server/src/machine/instance.ts";
import { Client, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { ConnectionError } from "../../src/connection/errors";
import { recoveryClient } from "../../src/teams/recovery/client";
import { confirmTarget } from "../../src/teams/recovery/target";

it("requests and checks one immutable tuple over a registered bearer and leaves decisions with the browser owner", async () => {
  const app = await makeApp();
  try {
    const owner = await setupAdmin(app);
    const ownerId = await owner.id();
    const userId = "test-team-ink-member";
    const teamId = "test-team";
    const workspaceId = "test-team-ink";
    app.db.insert(users).values({ id: userId, name: "Member", email: "member@example.test", passwordHash: "unused", role: "member" }).run();
    app.db.insert(teams).values({ id: teamId, name: "Team" }).run();
    app.db
      .insert(teamMembers)
      .values([
        { teamId, userId, role: "member" },
        { teamId, userId: ownerId, role: "owner" },
      ])
      .run();
    app.db.insert(workspaces).values({ id: workspaceId, name: "Team", kind: "shared" }).run();
    app.db.insert(workspaceOwnership).values({ workspaceId, teamId }).run();
    app.db
      .insert(workspaceMembers)
      .values([
        { workspaceId, userId, role: "editor" },
        { workspaceId, userId: ownerId, role: "owner" },
      ])
      .run();
    const settings = await owner.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true } });
    expect(settings.statusCode, settings.body).toBe(200);
    const created = await owner.post("/api/pages", { workspaceId, pageType: "whiteboard", title: "Test board" });
    expect(created.statusCode, created.body).toBe(200);
    const pageId = created.json().page.id;
    const browser = new Client(app);
    browser.cookie = `${SESSION_COOKIE}=${createSession(app.db, userId).token}`;
    const anon = new Client(app);
    const { access_token } = await signInDevice(anon, browser);
    const headers = bearer(access_token);
    const identity = { issuer: "http://localhost:3000", instanceId: instanceId(app.db), userId };
    const seen = [];
    const api = recoveryClient(
      async (path, options) => {
        options.beforeSend?.checkAtDispatch?.();
        const response = await anon.request(options.method ?? "GET", path, options.body, headers);
        if (path.includes("draft-recovery")) {
          expect(path).not.toContain("?");
          expect(response.headers["cache-control"]).toContain("no-store");
          seen.push([path.split("/").at(-1), options.body, response.statusCode]);
        }
        if (response.statusCode >= 400) throw new ConnectionError("api_error", { status: response.statusCode, serverCode: response.json().error });
        return { status: response.statusCode, notModified: false, data: response.json() };
      },
      identity,
      new AbortController().signal,
      () => {},
    );

    expect(await api.session()).toBeTypeOf("string");
    await expect(api.scope(await owner.personalWorkspace())).rejects.toMatchObject({ details: { status: 404 } });
    const scope = await api.scope(workspaceId);
    expect(scope).toMatchObject({ workspaceId, teamId, instanceId: identity.instanceId });
    const manifest = await anon.request("GET", "/api/mobile/v1/surfaces/" + pageId + "/manifest", undefined, headers);
    expect(manifest.statusCode, manifest.body).toBe(200);
    const { epoch, scopes } = manifest.json();
    const target = { kind: "surface", ...epoch, scope: scopes[0].id };
    await confirmTarget(api, pageId, workspaceId, target, randomUUID());
    await expect(confirmTarget(api, pageId, "another-workspace", target, randomUUID())).rejects.toBeInstanceOf(ConnectionError);
    const binding = { ...scope, draftRef: randomUUID() };
    await expect(api.request(binding)).rejects.toMatchObject({ details: { status: 404 } });
    const machine = await owner.post("/api/admin/machine-keys", { name: "Team test", scope: { kind: "team", id: teamId }, actions: ["members:write"] });
    expect(machine.statusCode, machine.body).toBe(200);
    const remove = () => anon.request("DELETE", `/api/machine/v1/teams/${teamId}/members/${userId}`, undefined, bearer(machine.json().secret));
    expect((await remove()).statusCode).toBe(204);

    await api.request(binding);
    await api.request(binding);
    expect(seen.filter(([name, , status]) => name === "request" && status < 300)).toEqual([
      ["request", binding, 201],
      ["request", binding, 200],
    ]);
    expect(await api.check(binding)).toBe("pending");
    const review = await owner.post("/api/auth/draft-recovery/review", { teamId });
    expect(review.statusCode, review.body).toBe(200);
    const [{ requestId }] = review.json().requests;
    const approval = { teamId, requestId, decision: "approved" };
    expect((await anon.post("/api/mobile/v1/account/draft-recovery/decide", approval, headers)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await owner.post("/api/auth/draft-recovery/decide", approval)).statusCode).toBe(200);
    expect(await api.check(binding)).toBe("approved");
    await expect(api.check({ ...binding, draftRef: randomUUID() })).rejects.toMatchObject({ details: { status: 404 } });
    app.db.delete(teamMembers).run();
    await expect(api.check(binding)).rejects.toMatchObject({ details: { status: 404 } });
  } finally {
    await app.close();
    app.db.$client.close();
  }
});
