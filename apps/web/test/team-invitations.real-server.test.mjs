import { afterEach, expect, it, vi } from "vitest";
import { createSession, SESSION_COOKIE } from "../../server/src/auth/sessions.ts";
import { accountMailboxes, teamInvitations, teamMembers, teams, users, workspaceOwnership, workspaces } from "../../server/src/db/schema.ts";
import { makeApp } from "../../server/test/helpers.ts";
import { invitationClient } from "../src/team-invitations/client.ts";

afterEach(() => vi.unstubAllGlobals());

it("accepts a verified offer on the real server, reconciles a lost response and leaves workspace rights independent", async () => {
  const app = await makeApp();
  try {
    const recipient = { id: "recipient", email: "recipient@example.test" };
    app.db
      .insert(users)
      .values({ ...recipient, name: "Recipient", passwordHash: "fixture", role: "member", emailVerified: true })
      .run();
    app.db.insert(teams).values({ id: "team", name: "Field Notes" }).run();
    app.db.insert(workspaces).values({ id: "space", name: "Restricted space", kind: "shared" }).run();
    app.db.insert(workspaceOwnership).values({ workspaceId: "space", teamId: "team" }).run();
    app.db.insert(teamInvitations).values({ id: "offer", teamId: "team", email: recipient.email, role: "member" }).run();

    const cookie = `${SESSION_COOKIE}=${createSession(app.db, recipient.id).token}`;
    const headers = { cookie, origin: app.config.appUrl };
    const acceptedPosts = [];
    let changeAtPost = true;
    vi.stubGlobal("location", { origin: app.config.appUrl });
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("fetch", async (url, init) => {
      if (init.method === "POST" && changeAtPost) {
        changeAtPost = false;
        app.db.update(teamInvitations).set({ role: "admin" }).run();
      }
      const result = await app.inject({ url, method: init.method, payload: init.body, headers: { ...headers, ...init.headers } });
      if (init.method === "POST") {
        acceptedPosts.push(result.statusCode);
        if (result.statusCode === 201) throw new TypeError("Response lost after commit");
      }
      return new Response(result.body, { status: result.statusCode, headers: result.headers });
    });

    const client = invitationClient(recipient);
    const signal = new AbortController().signal;
    expect(await client.read(signal)).toEqual({ mailboxVerified: false, invitations: [] });
    app.db.insert(accountMailboxes).values({ userId: recipient.id, email: recipient.email }).run();
    const [original] = (await client.read(signal)).invitations;
    expect(original).toMatchObject({ teamId: "team", teamName: "Field Notes", role: "member", expiresAt: expect.any(String) });
    expect(app.db.select().from(teamMembers).all()).toEqual([]);

    await expect(client.accept(original, signal)).rejects.toMatchObject({ problem: "changed" });
    expect(app.db.select().from(teamMembers).all()).toEqual([]);
    const [changed] = (await client.read(signal)).invitations;
    expect(changed.role).toBe("admin");
    expect(changed.etag).not.toBe(original.etag);
    await expect(client.accept(changed, signal)).rejects.toMatchObject({ problem: "unknown" });

    expect(await client.read(signal)).toEqual({ mailboxVerified: true, invitations: [] });
    expect((await app.inject({ url: "/api/auth/me", headers })).json().user).toMatchObject({ id: recipient.id, role: "member" });
    expect(app.db.select().from(teamMembers).all()).toEqual([expect.objectContaining({ userId: recipient.id, teamId: "team", role: "admin" })]);
    expect((await app.inject({ url: "/api/workspaces", headers })).json().workspaces).toEqual([]);
    expect((await app.inject({ url: "/api/workspaces/space/pages", headers })).statusCode).toBe(404);

    await expect(client.accept(changed, signal)).rejects.toMatchObject({ problem: "unavailable" });
    expect(acceptedPosts).toEqual([412, 201]);
  } finally {
    await app.close();
    app.db.$client.close();
  }
});
