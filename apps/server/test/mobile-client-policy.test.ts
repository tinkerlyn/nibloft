import { DEFAULT_INSTANCE_SETTINGS, MOBILE_CLIENT_ID, negotiateMobileContract, ssoSettingsInput } from "@nibloft/shared";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApiToken } from "../src/api-tokens.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { hashToken, newToken } from "../src/auth/tokens.js";
import {
  attachments,
  groupMembers,
  groups,
  pagePermissions,
  pages,
  teamMembers,
  teams,
  users,
  workspaceGroupMembers,
  workspaceMembers,
  workspaceOwnership,
  workspaces,
} from "../src/db/schema.js";
import { loadConfig } from "../src/config.js";
import { deviceSessions } from "../src/mobile/sessions/schema.js";
import { IDLE_MS } from "../src/mobile/sessions/store.js";
import { createStarterSpace } from "../src/own-space.js";
import { patchPolicy } from "../src/policy.js";
import { saveInstanceSettings } from "../src/settings.js";
import { Client, makeApp } from "./helpers.js";
import { approval, bearer, PATH, signInDevice, VERIFIER } from "./mobile-session-helpers.js";

const personal = "/api/mobile/v1/account/policy";
const serverTime = "nibloft-server-time";
const offlineUntil = "nibloft-offline-authorized-until";
const offlineMode = "nibloft-offline-authorization";
const workspace = (id: string) => `/api/mobile/v1/workspaces/${id}/policy`;
const browserPersonal = "/api/auth/me/policy";
const browserWorkspace = (id: string) => `/api/auth/workspaces/${id}/policy`;
const alicePolicy = { kind: "account", id: "alice" } as const;
const instance = { kind: "instance" } as const;
const team = { kind: "team", id: "team" } as const;

let app: FastifyInstance;
let alice: Client;
let anon: Client;

function signedIn(userId: string) {
  const browser = new Client(app);
  browser.cookie = `${SESSION_COOKIE}=${createSession(app.db, userId).token}`;
  return browser;
}

beforeEach(async () => {
  app = await makeApp();
  app.db
    .insert(users)
    .values([
      { id: "alice", name: "Alice", email: "alice@example.test", passwordHash: "unused" },
      { id: "bob", name: "Bob", email: "bob@example.test", passwordHash: "unused" },
      { id: "guest", name: "Guest", email: "guest@example.test", passwordHash: "unused", role: "guest" },
    ])
    .run();
  app.db
    .insert(workspaces)
    .values([
      { id: "own", name: "Own", kind: "shared", createdBy: "alice" },
      { id: "shared", name: "Shared", kind: "shared", createdBy: "bob" },
      { id: "private", name: "Private", kind: "shared", createdBy: "bob" },
    ])
    .run();
  app.db
    .insert(workspaceMembers)
    .values([
      { workspaceId: "own", userId: "alice", role: "owner" },
      { workspaceId: "shared", userId: "bob", role: "owner" },
      { workspaceId: "shared", userId: "alice", role: "viewer" },
      { workspaceId: "private", userId: "bob", role: "owner" },
    ])
    .run();
  alice = signedIn("alice");
  anon = new Client(app);
});

afterEach(async () => {
  vi.useRealTimers();
  await app.close();
  app.db.$client.close();
});

const getWith = (token: string, url: string) => anon.request("GET", url, undefined, bearer(token));

function snapshot(res: LightMyRequestResponse) {
  expect(res.statusCode, res.body).toBe(200);
  expect(res.headers["cache-control"]).toBe("private, no-store");
  return res.json();
}

function denied(res: LightMyRequestResponse, status: number, error: string) {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.headers["cache-control"]).toBe("private, no-store");
  expect(res.json()).toEqual({ error, message: expect.any(String) });
  expect(res.headers[serverTime]).toBeUndefined();
  expect(res.headers[offlineUntil]).toBeUndefined();
  expect(res.headers[offlineMode]).toBeUndefined();
}

/** As a server started with DEVICE_OFFLINE_AUTHORIZATION. */
function limitOfflineUse(value: "true" | "false" = "true") {
  app.config.deviceOfflineAuthorization = loadConfig({ DEVICE_OFFLINE_AUTHORIZATION: value }).deviceOfflineAuthorization;
}

it("says that offline use has no limit unless the server sets one, whatever applies to browsers", async () => {
  const { access_token } = await signInDevice(anon, alice);
  app.config.browserOfflineAuthorization = true;
  for (const limited of [false, true, false]) {
    limitOfflineUse(limited ? "true" : "false");
    for (const path of [personal, workspace("shared")]) {
      const { statusCode, headers } = await getWith(access_token, path);
      expect(statusCode).toBe(200);
      expect(headers[offlineMode]).toBe(limited ? "enabled" : "disabled");
      expect([serverTime, offlineUntil].map((name) => name in headers)).toEqual([limited, limited]);
    }
  }
  app.config.browserOfflineAuthorization = false;
  limitOfflineUse();
  expect((await alice.get(browserPersonal)).headers[offlineMode]).toBe("disabled");
});

it("bounds offline access to the device session, not to the bearer that admitted the read, and reports a new deadline after a refresh", async () => {
  limitOfflineUse();
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"], now });
  const signedIn = await signInDevice(anon, alice);
  const bearerEnd = now + signedIn.expires_in * 1000;
  for (const path of [personal, workspace("shared")]) {
    const response = await getWith(signedIn.access_token, path);
    expect(response.statusCode).toBe(200);
    expect(response.headers).toMatchObject({ [serverTime]: String(now), [offlineUntil]: String(now + IDLE_MS), [offlineMode]: "enabled" });
  }

  vi.setSystemTime(bearerEnd);
  denied(await getWith(signedIn.access_token, personal), 401, "access_token_expired");
  const refresh = await anon.post("/api/oauth/token", {
    client_id: MOBILE_CLIENT_ID,
    grant_type: "refresh_token",
    refresh_token: signedIn.refresh_token,
    refresh_request_id: newToken(),
  });
  expect(refresh.statusCode, refresh.body).toBe(200);
  const { access_token } = refresh.json();
  const refreshed = await getWith(access_token, personal);
  expect(refreshed.statusCode).toBe(200);
  expect(refreshed.headers).toMatchObject({ [serverTime]: String(bearerEnd), [offlineUntil]: String(bearerEnd + IDLE_MS) });
});

it("uses the earlier stored idle or absolute bound even when the bearer expires later", async () => {
  limitOfflineUse();
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"], now });
  const { access_token } = await signInDevice(anon, alice);
  for (const field of ["expiresAt", "absoluteExpiresAt"] as const) {
    app.db
      .update(deviceSessions)
      .set({ expiresAt: now + 90_000, absoluteExpiresAt: now + 90_000, [field]: now + 60_000 })
      .where(eq(deviceSessions.accessHash, hashToken(access_token)))
      .run();
    const response = await getWith(access_token, personal);
    expect(response.statusCode).toBe(200);
    expect(response.headers).toMatchObject({ [serverTime]: String(now), [offlineUntil]: String(now + 60_000) });
  }
  vi.setSystemTime(now + 60_000);
  denied(await getWith(access_token, personal), 401, "session_expired");
});

it("reports a shortened SSO device proof and keeps the bound when the setting increases", async () => {
  limitOfflineUse();
  const now = Date.now();
  const hour = 3600_000;
  vi.useFakeTimers({ toFake: ["Date"], now });
  const issuer = "https://idp.example.test";
  const settings = ssoSettingsInput.parse({ issuer, label: "SSO", clientId: "nibloft", clientSecret: "fixture", sessionHours: 4 });
  app.sso.save(settings);
  alice.cookie = `${SESSION_COOKIE}=${createSession(app.db, "alice", 4 * hour, issuer).token}`;
  vi.setSystemTime(now + hour - 60_000);
  const { access_token } = await signInDevice(anon, alice);

  for (const deviceSessionHours of [1, 4]) {
    app.sso.save({ ...settings, deviceSessionHours });
    const response = await getWith(access_token, workspace("shared"));
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers[offlineUntil]).toBe(String(now + hour));
  }
  vi.setSystemTime(now + hour);
  denied(await getWith(access_token, personal), 401, "session_expired");
});

it("returns the browser's account and workspace policy and refreshes the instance ceiling independently", async () => {
  const { access_token } = await signInDevice(anon, alice);
  expect(snapshot(await getWith(access_token, personal))).toEqual({
    revision: 0,
    instanceRevision: 0,
    limits: {},
    features: {},
    storage: { usedBytes: 0, reservedBytes: 0 },
  });
  patchPolicy(app.db, alicePolicy, 0, { limits: { storageBytes: 100 }, features: { publicLinks: true } });
  const before = snapshot(await getWith(access_token, personal));
  expect(before).toMatchObject({ revision: 1, instanceRevision: 0, limits: { storageBytes: 100 }, features: { publicLinks: true } });
  patchPolicy(app.db, instance, 0, { limits: { storageBytes: 75 }, features: { publicLinks: false } });
  saveInstanceSettings(app.db, { ...DEFAULT_INSTANCE_SETTINGS, allowGuests: false });
  const after = snapshot(await getWith(access_token, personal));
  expect(after).toEqual({ ...before, instanceRevision: 1, limits: { storageBytes: 75 }, features: { publicLinks: false, guests: false } });
  expect(after).toEqual(snapshot(await alice.get(browserPersonal)));
  expect(snapshot(await getWith(access_token, workspace("own")))).toEqual({ ...after, ownedByCurrentAccount: true });
  expect(snapshot(await alice.get(browserWorkspace("own")))).toEqual(after);
});

it("only attests current personal ownership, even when the owner changes at the same policy revision", async () => {
  const { access_token } = await signInDevice(anon, alice);
  const id = createStarterSpace(app.db, "alice", "en");
  const getPolicy = async () => snapshot(await getWith(access_token, workspace(id)));
  const initial = await getPolicy();
  expect(initial).toMatchObject({ revision: 0, instanceRevision: 0, ownedByCurrentAccount: true });
  expect(snapshot(await alice.get(browserWorkspace(id)))).not.toHaveProperty("ownedByCurrentAccount");

  app.db.insert(teams).values({ id: team.id, name: "Team" }).run();
  app.db.insert(teamMembers).values({ teamId: team.id, userId: "alice", role: "owner" }).run();
  app.db.insert(workspaceOwnership).values({ workspaceId: id, teamId: team.id, teamGrantsOnly: true }).run();
  const teamOwned = await getPolicy();
  expect(teamOwned).toMatchObject({ revision: initial.revision, instanceRevision: initial.instanceRevision, storage: initial.storage });
  expect(teamOwned).not.toHaveProperty("ownedByCurrentAccount");

  const ownership = eq(workspaceOwnership.workspaceId, id);
  app.db.update(workspaceOwnership).set({ teamId: null, teamGrantsOnly: false, accountId: "bob" }).where(ownership).run();
  expect(await getPolicy()).not.toHaveProperty("ownedByCurrentAccount");
  app.db.update(workspaceOwnership).set({ accountId: "alice" }).where(ownership).run();
  expect(await getPolicy()).toEqual(initial);

  const directGrant = and(eq(workspaceMembers.workspaceId, id), eq(workspaceMembers.userId, "alice"));
  app.db.update(workspaceMembers).set({ role: "editor" }).where(directGrant).run();
  expect(await getPolicy()).not.toHaveProperty("ownedByCurrentAccount");
  app.db.insert(workspaceMembers).values({ workspaceId: id, userId: "bob", role: "owner" }).run();
  app.db.delete(workspaceOwnership).where(ownership).run();
  expect(await getPolicy()).not.toHaveProperty("ownedByCurrentAccount");
  app.db.delete(workspaceMembers).where(directGrant).run();
  denied(await getWith(access_token, workspace(id)), 404, "not_found");
});

it("uses the workspace owner's policy and discloses team storage only while the caller belongs to the team", async () => {
  const { access_token } = await signInDevice(anon, alice);
  patchPolicy(app.db, { kind: "account", id: "bob" }, 0, { limits: { historyDays: 12 } });
  const shared = workspace("shared");
  const ownerPolicy = snapshot(await getWith(access_token, shared));
  expect(ownerPolicy).toEqual({ revision: 1, instanceRevision: 0, limits: { historyDays: 12 }, features: {}, storage: null });
  expect(ownerPolicy).toEqual(snapshot(await alice.get(browserWorkspace("shared"))));

  app.db.insert(teams).values({ id: team.id, name: "Team" }).run();
  app.db.insert(workspaceOwnership).values({ workspaceId: "shared", teamId: team.id }).run();
  app.db.insert(pages).values({ id: "file-page", workspaceId: "shared" }).run();
  app.db.insert(attachments).values({ id: "file", pageId: "file-page", filename: "sample.txt", mimeType: "text/plain", size: 12 }).run();
  patchPolicy(app.db, team, 0, { limits: { historyDays: 60 } });
  const teamPolicy = { ...ownerPolicy, limits: { historyDays: 60 } };
  expect(snapshot(await getWith(access_token, shared))).toEqual(teamPolicy);
  app.db.insert(teamMembers).values({ teamId: team.id, userId: "alice", role: "member" }).run();
  const withUsage = snapshot(await getWith(access_token, shared));
  expect(withUsage).toEqual({ ...teamPolicy, storage: { usedBytes: 12, reservedBytes: 0 } });
  expect(withUsage).toEqual(snapshot(await alice.get(browserWorkspace("shared"))));
  app.db.delete(teamMembers).where(eq(teamMembers.userId, "alice")).run();
  expect(snapshot(await getWith(access_token, shared))).toEqual(teamPolicy);
});

it("rechecks direct and group workspace roles and hides workspaces with only a page share", async () => {
  const { access_token } = await signInDevice(anon, alice);
  app.db.insert(pages).values({ id: "shared-page", workspaceId: "shared" }).run();
  app.db.insert(pagePermissions).values({ pageId: "shared-page", userId: "alice", role: "viewer" }).run();
  await expect(getWith(access_token, workspace("shared"))).resolves.toMatchObject({ statusCode: 200 });
  app.db
    .delete(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, "shared"), eq(workspaceMembers.userId, "alice")))
    .run();
  const missing = await getWith(access_token, workspace("missing"));
  denied(missing, 404, "not_found");
  for (const id of ["shared", "private", "bob"]) {
    const res = await getWith(access_token, workspace(id));
    denied(res, 404, "not_found");
    expect(res.body).toBe(missing.body);
  }
  app.db.insert(groups).values({ id: "readers", name: "Readers" }).run();
  app.db.insert(groupMembers).values({ groupId: "readers", userId: "alice" }).run();
  app.db.insert(workspaceGroupMembers).values({ groupId: "readers", workspaceId: "shared", role: "viewer" }).run();
  await expect(getWith(access_token, workspace("shared"))).resolves.toMatchObject({ statusCode: 200 });
  app.db.delete(groupMembers).where(eq(groupMembers.groupId, "readers")).run();
  expect((await getWith(access_token, workspace("shared"))).body).toBe(missing.body);
  expect(snapshot(await getWith(access_token, personal)).revision).toBe(0);
});

it("rechecks the workspace grant after route admission, in the policy read transaction", async () => {
  const { access_token } = await signInDevice(anon, alice);
  const transaction = app.db.transaction.bind(app.db);
  const beforeRead = vi.spyOn(app.db, "transaction").mockImplementationOnce((read, options) => {
    app.db
      .delete(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, "shared"), eq(workspaceMembers.userId, "alice")))
      .run();
    return transaction(read, options);
  });
  try {
    denied(await getWith(access_token, workspace("shared")), 404, "not_found");
    expect(beforeRead).toHaveBeenCalledOnce();
  } finally {
    beforeRead.mockRestore();
  }
});

it("admits only device access bearers and denies guests and undeclared methods", async () => {
  const { access_token, refresh_token } = await signInDevice(anon, alice);
  const guest = (await signInDevice(anon, signedIn("guest"))).access_token;
  app.db.insert(workspaceMembers).values({ workspaceId: "shared", userId: "guest", role: "viewer" }).run();
  const { token } = createApiToken(app.db, "alice", { name: "Reader", workspaceIds: ["shared"], readOnly: true, expiresInDays: null });
  const redirectUri = "https://agent.example.test/callback";
  const registration = await anon.post("/api/oauth/register", { client_name: "Test reader", redirect_uris: [redirectUri] });
  expect(registration.statusCode, registration.body).toBe(201);
  const clientId = registration.json().client_id;
  const consent = await alice.post("/api/oauth/authorize", {
    clientId,
    redirectUri,
    codeChallenge: approval.codeChallenge,
    state: "test",
    workspaceIds: ["shared"],
    readOnly: true,
  });
  expect(consent.statusCode, consent.body).toBe(200);
  const exchange = await anon.post("/api/oauth/token", {
    grant_type: "authorization_code",
    client_id: clientId,
    code: new URL(consent.json().redirectUrl).searchParams.get("code"),
    redirect_uri: redirectUri,
    code_verifier: VERIFIER,
  });
  expect(exchange.statusCode, exchange.body).toBe(200);
  for (const path of [personal, workspace("shared")]) {
    denied(await anon.get(path), 401, "unauthorized");
    denied(await alice.get(path), 401, "unauthorized");
    denied(await getWith(token, path), 401, "unauthorized");
    denied(await getWith(exchange.json().access_token, path), 401, "unauthorized");
    denied(await getWith(refresh_token, path), 401, "unauthorized");
    denied(await getWith(guest, path), 403, "guest_forbidden");
    for (const method of ["HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]) {
      for (const client of [anon, alice]) {
        const res = await client.request(method, path, undefined, bearer(access_token));
        expect(res.statusCode, `${method} ${path}`).toBe(403);
        if (method === "HEAD") expect(res.body).toBe("");
        else expect(res.json().error).toBe("mobile_route_not_allowed");
      }
    }
  }
  for (const path of [browserPersonal, browserWorkspace("shared")]) {
    denied(await getWith(access_token, path), 403, "mobile_route_not_allowed");
    const head = await alice.request("HEAD", path);
    expect(head.statusCode).toBe(200);
    expect(head.headers["cache-control"]).toBe("private, no-store");
    expect(head.body).toBe("");
    const deviceHead = await alice.request("HEAD", path, undefined, bearer(access_token));
    expect(deviceHead.statusCode).toBe(403);
    expect(deviceHead.body).toBe("");
  }
});

it("preserves device identity with a cookie and rejects expired or revoked devices with a valid cookie", async () => {
  const { access_token } = await signInDevice(anon, alice);
  const bob = signedIn("bob");
  patchPolicy(app.db, alicePolicy, 0, { limits: { historyDays: 20 } });
  expect(snapshot(await bob.request("GET", personal, undefined, bearer(access_token))).limits).toEqual({ historyDays: 20 });
  const current = await getWith(access_token, PATH + "/current");
  expect(current.statusCode, current.body).toBe(200);
  const { id } = current.json().session;

  app.db
    .update(deviceSessions)
    .set({ accessExpiresAt: Date.now() - 1 })
    .where(eq(deviceSessions.id, id))
    .run();
  denied(await alice.request("GET", personal, undefined, bearer(access_token)), 401, "access_token_expired");
  app.db
    .update(deviceSessions)
    .set({ accessExpiresAt: Date.now() + 60_000 })
    .where(eq(deviceSessions.id, id))
    .run();
  const revoked = await anon.request("DELETE", `${PATH}/${id}`, undefined, bearer(access_token));
  expect(revoked.statusCode, revoked.body).toBe(204);
  denied(await alice.request("GET", personal, undefined, bearer(access_token)), 401, "session_revoked");
  denied(await getWith(access_token, workspace("shared")), 401, "session_revoked");
});

it("tells an app of the contract before this one to update, and keeps its session routes usable", async () => {
  const response = await anon.get("/api/mobile/discovery");
  expect(response.statusCode).toBe(200);
  expect(negotiateMobileContract(response.json(), { contractVersion: 2, minContractVersion: 1 })).toEqual({ state: "update_app" });
  expect(negotiateMobileContract(response.json(), { contractVersion: 3, minContractVersion: 3 })).toMatchObject({
    state: "compatible",
    version: 3,
    descriptor: { operations: { access: { scopedRequests: true }, sessions: { signIn: true, refresh: true, revoke: true } } },
  });
  const { access_token } = await signInDevice(anon, alice, { appVersion: "0.1.0" });
  const current = await getWith(access_token, PATH + "/current");
  expect(current.statusCode, current.body).toBe(200);
  expect(current.json()).toMatchObject({ user: { id: "alice" }, session: { appVersion: "0.1.0" } });
  expect(snapshot(await getWith(access_token, personal))).toEqual(snapshot(await alice.get(browserPersonal)));
  expect(snapshot(await getWith(access_token, workspace("shared")))).toEqual(snapshot(await alice.get(browserWorkspace("shared"))));
});
