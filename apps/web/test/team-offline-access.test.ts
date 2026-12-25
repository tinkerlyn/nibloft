import { afterEach, expect, it, vi } from "vitest";
import type { PageDetail } from "@nibloft/shared";
import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { teamMembers, teams, workspaceMembers, workspaceOwnership } from "../../server/src/db/schema";
import { revokeTeamAccess } from "../../server/src/machine/team-access";
import { inviteUser, makeApp, setupAdmin } from "../../server/test/helpers";
import { api } from "../src/lib/api";
import { endPolicySession, refreshClientPolicy, startPolicySession, waitForClientPolicy } from "../src/lib/client-policy";
import { claimOfflineData, flush, sendOrQueue, withQueuedPage } from "../src/lib/offline";
import { authorizationNetwork, workspaceAuthorization } from "../src/lib/offline-authorization";

afterEach(() => {
  endPolicySession();
  vi.unstubAllGlobals();
});

it("keeps the team draft when the real browser API revokes its grants and still syncs the person's own page", async () => {
  const app = await makeApp();
  try {
    const owner = await setupAdmin(app);
    const email = "editor@example.test";
    const member = await inviteUser(app, owner, { name: "Editor", email, password: "fixture-password" });
    const accountId = await member.id();
    const workspaceId = await owner.personalWorkspace();
    const teamId = "test-team";
    app.db.insert(teams).values({ id: teamId, name: "Team" }).run();
    app.db.insert(teamMembers).values({ teamId, userId: accountId, role: "member" }).run();
    app.db.insert(workspaceOwnership).values({ workspaceId, teamId }).run();
    app.db.insert(workspaceMembers).values({ workspaceId, userId: accountId, role: "editor" }).run();
    const teamPage = await owner.createPage(workspaceId, "Team page");
    const personalPage = await member.createPage(await member.personalWorkspace(), "Personal page");
    const teamPath = `/pages/${teamPage}`;
    const personalPath = `/pages/${personalPage}`;
    expect((await owner.put(`/api${teamPath}/shares`, { userId: accountId, role: "editor" })).statusCode).toBe(200);

    const stored = new Map<string, string>();
    const network = { onLine: true };
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("navigator", network);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    });
    const patches: string[] = [];
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (init?.method === "PATCH") patches.push(path);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const response = await member.request(init?.method ?? "GET", path, body);
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers)) if (typeof value === "string") headers.set(name, value);
      return new Response(response.body || null, { status: response.statusCode, headers });
    });

    await claimOfflineData(accountId);
    startPolicySession(accountId, false);
    await waitForClientPolicy();
    const { page: before } = await api<{ page: PageDetail }>(teamPath);
    await api(personalPath);
    network.onLine = false;
    authorizationNetwork(false);
    await sendOrQueue(teamPath, { title: "Pending team title" });
    await sendOrQueue(personalPath, { title: "Pending personal title" });
    expect(withQueuedPage(before).title).toBe("Pending team title");

    // Apply the same access changes as the membership transaction in a disposable database.
    app.db.transaction((tx) => {
      revokeTeamAccess(tx, teamId, accountId, email);
      tx.delete(teamMembers).run();
    });
    network.onLine = true;
    authorizationNetwork(true);
    await refreshClientPolicy();
    expect(workspaceAuthorization(workspaceId)).toBe("unavailable");
    await expect(api(teamPath)).rejects.toMatchObject({ status: 404 });
    await flush(true);
    expect(patches).toEqual([`/api${personalPath}`]);
    expect((await member.get(`/api${personalPath}`)).json().page.title).toBe("Pending personal title");
    expect(withQueuedPage(before).title).toBe("Team page");
    expect(stored.get(`nibloft-offline-queue:${accountId}`)).toContain("Pending team title");
  } finally {
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(app.config.dataDir);
  }
});
