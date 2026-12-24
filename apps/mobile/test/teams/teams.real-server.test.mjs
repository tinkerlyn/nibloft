import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { expect, it } from "vitest";
import { accountMailboxes, teamInvitations, teamMembers, teams, workspaceOwnership, workspaces } from "../../../server/src/db/schema.ts";
import { makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { approveDevice, REDIRECT } from "../../../server/test/mobile-session-helpers.ts";
import { ConnectionClient } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { spaceAdminClient } from "../../src/spaces/admin";
import { writeSpace } from "../../src/spaces/operation";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { connectionTransport } from "../../src/sync/wire";
import { teamClient } from "../../src/teams/client";
import { nodeFiles, nodeSql } from "../storage/node-driver";

it("joins only the reviewed device offer and recovers a team workspace receipt without creating twice", async () => {
  const issuer = "https://teams.example.test";
  const app = await makeApp(undefined, { APP_URL: issuer });
  let replica;
  try {
    const browser = await setupAdmin(app);
    const { user } = (await browser.get("/api/auth/me")).json();
    const personal = await browser.personalWorkspace();
    app.db.insert(teams).values({ id: "research", name: "Research" }).run();
    app.db.insert(workspaces).values({ id: "restricted", name: "Restricted", kind: "shared" }).run();
    app.db.insert(workspaceOwnership).values({ workspaceId: "restricted", teamId: "research" }).run();
    app.db.insert(teamInvitations).values({ id: "offer", teamId: "research", role: "member", email: user.email }).run();

    let catalog = { profiles: [], accounts: [] };
    const credentials = new Map();
    const invitationPosts = [];
    const creationPosts = [];
    const client = new ConnectionClient({
      vault: {
        loadCatalog: async () => structuredClone(catalog),
        saveCatalog: async (value) => {
          catalog = structuredClone(value);
        },
        loadRevocations: async () => [],
        saveRevocations: async () => {},
        read: async (key) => structuredClone(credentials.get(key) ?? null),
        write: async (key, value) => {
          credentials.set(key, structuredClone(value));
        },
        remove: async (key) => {
          credentials.delete(key);
        },
      },
      crypto: {
        randomToken: () => randomBytes(32).toString("base64url"),
        pkceChallenge: async (text) => createHash("sha256").update(text).digest("base64url"),
      },
      clock: () => ({ bootId: "test", elapsedMs: performance.now(), wallMs: Date.now() }),
      transport: async ({ url, method, headers, body }) => {
        const path = new URL(url);
        expect(path.origin).toBe(issuer);
        const response = await app.inject({ method, url: path.pathname + path.search, headers, payload: body });
        if (path.pathname.endsWith("/team-invitations/accept")) {
          expect(response.headers["cache-control"]).toBe("private, no-store");
          invitationPosts.push({ status: response.statusCode, tag: headers["if-match"], body: JSON.parse(body) });
          if (response.statusCode === 201) throw new ConnectionError("timeout", { delivery: "unknown" });
        }
        if (path.pathname === "/api/teams/research/workspaces") {
          expect(response.headers["cache-control"]).toBe("private, no-store");
          creationPosts.push({
            status: response.statusCode,
            key: headers["idempotency-key"],
            generation: headers["x-nibloft-generation"],
            body: JSON.parse(body),
          });
          if (creationPosts.length === 1 && response.statusCode === 200) throw new ConnectionError("timeout", { delivery: "unknown" });
        }
        return { status: response.statusCode, headers: response.headers, body: response.body };
      },
    });
    const profile = await client.connectServer(issuer);
    const approval = await client.beginAuthorization(profile, { redirectUri: REDIRECT });
    const params = new URL(approval.authorizeUrl).searchParams;
    const device = await approveDevice(browser, { codeChallenge: params.get("code_challenge"), state: params.get("state") }, issuer);
    const identity = await client.completeAuthorization(approval.handle, device.href);
    const { request } = await client.pinAccount(identity);
    const api = teamClient(request);
    const signal = new AbortController().signal;
    expect(await api.teams(signal)).toEqual([]);
    expect(await api.inbox(signal)).toEqual({ mailboxVerified: false, invitations: [] });
    app.db.insert(accountMailboxes).values({ userId: identity.userId, email: user.email }).run();
    const [reviewed] = (await api.inbox(signal)).invitations;
    expect(reviewed).toMatchObject({ role: "member", teamName: "Research", expiresAt: expect.any(Number) });
    app.db.update(teamInvitations).set({ role: "admin" }).run();
    await expect(api.accept(reviewed, signal, () => {})).rejects.toMatchObject({ details: { status: 412 } });
    expect(app.db.select().from(teamMembers).all()).toEqual([]);
    const [current] = (await api.inbox(signal)).invitations;
    expect(current.role).toBe("admin");
    expect(current.etag).not.toBe(reviewed.etag);
    await expect(api.accept(current, signal, () => {})).rejects.toMatchObject({ code: "timeout" });
    expect(await api.inbox(signal)).toEqual({ mailboxVerified: true, invitations: [] });
    expect(invitationPosts).toEqual([
      { status: 412, tag: reviewed.etag, body: { invitationId: "offer", consent: true } },
      { status: 201, tag: current.etag, body: { invitationId: "offer", consent: true } },
    ]);
    expect(await api.teams(signal)).toEqual([{ id: "research", name: "Research", role: "admin", workspaceIds: [] }]);

    replica = await new ReplicaManager(nodeSql, nodeFiles(join(app.config.dataDir, "device"))).open({
      canonicalOrigin: issuer,
      accountId: identity.userId,
      instanceId: identity.instanceId,
    });
    const engine = SyncEngine.open(replica, {
      transport: connectionTransport(client, identity),
      digest: async (text) => createHash("sha256").update(text).digest(),
      randomBytes,
    });
    const baseline = await engine.refreshSpaceCatalog(true);
    expect(baseline.spaces.map(({ id }) => id)).toEqual([personal]);
    const workspace = { kind: "create", teamId: "research", name: "Field Notes", icon: null };
    const services = { engine, client: spaceAdminClient(request), accountId: identity.userId, guard: () => {} };
    await expect(writeSpace(services, workspace, signal)).rejects.toMatchObject({ code: "timeout" });
    const [saved] = await engine.spaceAdmin.attempts();
    expect(saved).toMatchObject({ generation: baseline.generation, change: workspace });
    expect(saved.key).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    const result = await writeSpace(services, undefined, signal, saved.key);
    expect(result).toMatchObject({ created: expect.any(String), refreshed: true });
    expect(await engine.spaceAdmin.attempts()).toEqual([]);
    const post = { status: 200, key: saved.key, generation: baseline.generation, body: { name: "Field Notes" } };
    expect(creationPosts).toEqual([post, post]);
    expect(await api.teams(signal)).toEqual([{ id: "research", name: "Research", role: "admin", workspaceIds: [result.created] }]);
    expect((await engine.readSpaceCatalog()).spaces.map(({ id }) => id)).toEqual([personal, result.created]);
  } finally {
    await replica?.close();
    await app.close();
    app.db.$client.close();
  }
});
