import { tIn } from "@nibloft/shared";
import { afterEach, expect, it, vi } from "vitest";
import { createSession, SESSION_COOKIE } from "../../server/src/auth/sessions.ts";
import { accountMailboxes, teamInvitations, teamMembers, teams, users, workspaceOwnership, workspaces } from "../../server/src/db/schema.ts";
import { patchPolicy } from "../../server/src/policy.ts";
import { approveRequest, memberCapacity } from "../../server/src/team-places.ts";
import { makeApp } from "../../server/test/helpers.ts";
import { invitationClient, outcomeMessages } from "../src/team-invitations/client.ts";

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

it("tells a full team from one that approves new members, and joins when the person accepts again", async () => {
  const app = await makeApp();
  try {
    const recipient = { id: "recipient", email: "recipient@example.test" };
    app.db
      .insert(users)
      .values({ ...recipient, name: "Recipient", passwordHash: "fixture", role: "member", emailVerified: true, locale: "de" })
      .run();
    app.db.insert(accountMailboxes).values({ userId: recipient.id, email: recipient.email }).run();
    app.db.insert(teams).values({ id: "team", name: "Field Notes" }).run();
    app.db.insert(teamInvitations).values({ id: "offer", teamId: "team", email: recipient.email, role: "member" }).run();
    const team = { kind: "team", id: "team" };
    patchPolicy(app.db, team, 0, { limits: { activeMembers: 0 } });

    const headers = { cookie: `${SESSION_COOKIE}=${createSession(app.db, recipient.id).token}`, origin: app.config.appUrl };
    const answers = [];
    vi.stubGlobal("location", { origin: app.config.appUrl });
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("fetch", async (url, init) => {
      const result = await app.inject({ url, method: init.method, payload: init.body, headers: { ...headers, ...init.headers } });
      if (init.method === "POST") answers.push(result.statusCode);
      return new Response(result.body, { status: result.statusCode, headers: result.headers });
    });

    const client = invitationClient(recipient);
    const signal = new AbortController().signal;
    const [offer] = (await client.read(signal)).invitations;
    const refused = async () => {
      const outcome = await client.accept(offer, signal).catch((error) => error);
      expect(outcome).toMatchObject({ problem: "waiting" });
      const inbox = await client.read(signal);
      expect(inbox.invitations).toEqual([offer]);
      expect(app.db.select().from(teamMembers).all()).toEqual([]);
      return outcomeMessages(outcome, inbox)[0];
    };
    expect(await refused()).toBe(tIn("de", "policy.teamMemberLimit"));
    patchPolicy(app.db, team, 1, { limits: { activeMembers: null }, features: { memberApproval: true } });
    expect(await refused()).toBe(tIn("de", "policy.teamMemberApproval"));

    patchPolicy(app.db, team, 2, { features: { memberApproval: null } });
    expect((await client.read(signal)).invitations).toEqual([offer]);
    expect(app.db.select().from(teamMembers).all()).toEqual([]);
    await client.accept(offer, signal);
    expect(app.db.select().from(teamMembers).all()).toEqual([expect.objectContaining({ userId: recipient.id, teamId: "team", role: "member" })]);
    expect(answers).toEqual([409, 409, 201]);
  } finally {
    await app.close();
    app.db.$client.close();
  }
});

it("joins with the approval of exactly this request, never by itself, and waits again once the offer changed", async () => {
  const app = await makeApp();
  try {
    const recipient = { id: "recipient", email: "recipient@example.test" };
    app.db
      .insert(users)
      .values({ ...recipient, name: "Recipient", passwordHash: "fixture", role: "member", emailVerified: true, locale: "fr" })
      .run();
    app.db.insert(accountMailboxes).values({ userId: recipient.id, email: recipient.email }).run();
    app.db.insert(teams).values({ id: "team", name: "Field Notes" }).run();
    app.db.insert(teamInvitations).values({ id: "offer", teamId: "team", email: recipient.email, role: "member" }).run();
    patchPolicy(app.db, { kind: "team", id: "team" }, 0, { features: { memberApproval: true } });

    const headers = { cookie: `${SESSION_COOKIE}=${createSession(app.db, recipient.id).token}`, origin: app.config.appUrl };
    const answers = [];
    vi.stubGlobal("location", { origin: app.config.appUrl });
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("fetch", async (url, init) => {
      const result = await app.inject({ url, method: init.method, payload: init.body, headers: { ...headers, ...init.headers } });
      if (init.method === "POST") answers.push(result.statusCode);
      return new Response(result.body, { status: result.statusCode, headers: result.headers });
    });
    const members = () => app.db.select().from(teamMembers).all();
    const approve = (reference) => {
      const now = new Date();
      const [{ id, role }] = memberCapacity(app.db, "team", now).waiting;
      const input = { waitingId: id, role, validMinutes: 60, invitationId: "offer" };
      app.db.transaction((tx) => approveRequest(tx, "team", { writerId: "fixture", reference, input }, now));
    };

    const client = invitationClient(recipient);
    const signal = new AbortController().signal;
    const accept = (offer) => client.accept(offer, signal).catch((error) => error);
    const waitingFor = tIn("fr", "policy.teamMemberApproval");

    const [offer] = (await client.read(signal)).invitations;
    const first = await accept(offer);
    expect(outcomeMessages(first, await client.read(signal))[0]).toBe(waitingFor);
    approve("first");
    // The approval alone adds nobody, and the offer reads as before.
    expect(outcomeMessages(first, await client.read(signal))[0]).toBe(waitingFor);
    expect(members()).toEqual([]);
    expect(answers).toEqual([409]);

    // Another role is another request, which the approval doesn't cover.
    app.db.update(teamInvitations).set({ role: "admin" }).run();
    const inbox = await client.read(signal);
    expect(outcomeMessages(first, inbox)).not.toContain(waitingFor);
    expect(await accept(offer)).toMatchObject({ problem: "changed" });
    expect(answers).toEqual([409]);
    const [changed] = inbox.invitations;
    expect(outcomeMessages(await accept(changed), await client.read(signal))[0]).toBe(waitingFor);
    expect(members()).toEqual([]);

    approve("second");
    expect(members()).toEqual([]);
    await client.accept(changed, signal);
    expect(members()).toEqual([expect.objectContaining({ userId: recipient.id, role: "admin" })]);
    expect(answers).toEqual([409, 409, 201]);
  } finally {
    await app.close();
    app.db.$client.close();
  }
});
