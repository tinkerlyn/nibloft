import { DEFAULT_INSTANCE_SETTINGS, LOCALES, ssoSettingsInput, tIn } from "@nibloft/shared";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApiToken } from "../src/api-tokens.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { loadConfig } from "../src/config.js";
import { attachments, pagePermissions, pages, teamMembers, teams, users, workspaceMembers, workspaceOwnership, workspaces } from "../src/db/schema.js";
import { storageReservations } from "../src/db/storage-schema.js";
import { HttpError } from "../src/http.js";
import { POLICY_MESSAGE_KEYS } from "../src/policy-messages.js";
import { patchPolicy } from "../src/policy.js";
import { saveInstanceSettings } from "../src/settings.js";
import { Client, makeApp } from "./helpers.js";

const self = "/api/auth/me/policy";
const workspace = (id: string) => `/api/auth/workspaces/${id}/policy`;
const instance = { kind: "instance" } as const;
const account = { kind: "account", id: "alice" } as const;
const team = { kind: "team", id: "team" } as const;
const noStore = "private, no-store";
const serverTime = "nibloft-server-time";
const offlineUntil = "nibloft-offline-authorized-until";
const offlineMode = "nibloft-offline-authorization";
const empty = { revision: 0, instanceRevision: 0, limits: {}, features: {}, storage: { usedBytes: 0, reservedBytes: 0 } };

let app: FastifyInstance;
let alice: Client;

function enableBrowserAuthorization() {
  app.config.browserOfflineAuthorization = loadConfig({ BROWSER_OFFLINE_AUTHORIZATION: "true" }).browserOfflineAuthorization;
}

function signedIn(userId: string) {
  const client = new Client(app);
  client.cookie = `${SESSION_COOKIE}=${createSession(app.db, userId).token}`;
  return client;
}

function fileIn(workspaceId: string, size: number) {
  app.db
    .insert(pages)
    .values({ id: `page-${workspaceId}`, workspaceId })
    .run();
  app.db
    .insert(attachments)
    .values({ id: `file-${workspaceId}`, pageId: `page-${workspaceId}`, filename: "sample.txt", mimeType: "text/plain", size })
    .run();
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
      { id: "other", name: "Other", kind: "shared", createdBy: "bob" },
      { id: "shared", name: "Shared", kind: "shared", createdBy: "bob" },
    ])
    .run();
  app.db
    .insert(workspaceMembers)
    .values([
      { workspaceId: "own", userId: "alice", role: "owner" },
      { workspaceId: "other", userId: "bob", role: "owner" },
      { workspaceId: "shared", userId: "bob", role: "owner" },
      { workspaceId: "shared", userId: "alice", role: "viewer" },
    ])
    .run();
  alice = signedIn("alice");
});

afterEach(async () => {
  vi.useRealTimers();
  await app.close();
  app.db.$client.close();
});

it("reports the stored cookie expiry on both GETs without rolling the session forward", async () => {
  enableBrowserAuthorization();
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"], now });
  const { token, expiresAt } = createSession(app.db, "alice", 60_000);
  alice.cookie = `${SESSION_COOKIE}=${token}`;

  for (const [time, path] of [
    [now, self],
    [now + 30_000, workspace("own")],
  ] as const) {
    vi.setSystemTime(time);
    const response = await alice.get(path);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(empty);
    expect(response.headers).toMatchObject({
      [offlineMode]: "enabled",
      [serverTime]: String(time),
      [offlineUntil]: String(expiresAt.getTime()),
      "cache-control": noStore,
    });
    expect(response.headers["set-cookie"]).toBeUndefined();
  }
  const head = await alice.request("HEAD", self);
  expect(head.statusCode).toBe(200);
  expect(head.headers[offlineUntil]).toBeUndefined();
  expect(head.headers[serverTime]).toBeUndefined();
  expect(head.headers[offlineMode]).toBeUndefined();

  vi.setSystemTime(expiresAt);
  const expired = await alice.get(self);
  expect(expired.statusCode).toBe(401);
  expect(expired.headers[offlineUntil]).toBeUndefined();
  expect(expired.headers[serverTime]).toBeUndefined();
  expect(expired.headers[offlineMode]).toBeUndefined();
});

it("names the account in the answers that the web app checks, and only to a browser session", async () => {
  const named = (response: { headers: Record<string, unknown> }) => response.headers["nibloft-account"];
  fileIn("own", 1);
  const paths = ["/api/pages/page-own", "/api/attachments/file-own/info", self, workspace("own")];
  for (const path of paths) {
    const response = await alice.get(path);
    expect(response.statusCode).toBe(200);
    expect(named(response)).toBe("alice");
  }
  // A refusal is an answer too: whose it is decides what it means.
  const refused = await alice.get(workspace("other"));
  expect([refused.statusCode, named(refused)]).toEqual([404, "alice"]);
  expect(named(await signedIn("bob").get("/api/pages/page-own"))).toBe("bob");

  for (const path of ["/api/auth/me", "/api/workspaces", "/api/pages/page-own/body", "/api/capabilities"]) expect(named(await alice.get(path))).toBeUndefined();
  const { token } = createApiToken(app.db, "alice", { name: "Reader", workspaceIds: ["own"], readOnly: true, expiresInDays: null });
  const link = await alice.put("/api/pages/page-own/public-link", {});
  expect(link.statusCode).toBe(200);
  const stranger = new Client(app);
  for (const client of [stranger, alice]) expect(named(await client.get(`/api/public/${link.json().link.url.split("/p/")[1]}`))).toBeUndefined();
  for (const path of paths) {
    expect(named(await stranger.get(path))).toBeUndefined();
    // Whatever cookie comes with it.
    const byToken = await alice.request("GET", path, undefined, { authorization: `Bearer ${token}` });
    expect(named(byToken)).toBeUndefined();
  }

  const guest = signedIn("guest");
  expect(named(await guest.get("/api/pages/page-own"))).toBe("guest");
  saveInstanceSettings(app.db, { ...DEFAULT_INSTANCE_SETTINGS, allowGuests: false });
  const signedOut = await guest.get("/api/pages/page-own");
  expect([signedOut.statusCode, named(signedOut)]).toEqual([401, undefined]);
});

it("uses the current SSO proof bound and the original cookie expiry, including for a derived session", async () => {
  enableBrowserAuthorization();
  const now = Date.now();
  const hour = 3600_000;
  vi.useFakeTimers({ toFake: ["Date"], now });
  const issuer = "https://idp.example.test";
  const settings = ssoSettingsInput.parse({ issuer, label: "SSO", clientId: "nibloft", clientSecret: "fixture", sessionHours: 4 });
  app.sso.save(settings);
  const cookie = createSession(app.db, "alice", 4 * hour, issuer);
  const derived = createSession(app.db, "alice", 8 * hour, issuer, { authenticatedAt: new Date(now - hour), expiresAt: cookie.expiresAt });
  alice.cookie = `${SESSION_COOKIE}=${derived.token}`;
  expect((await alice.get(self)).headers[offlineUntil]).toBe(String(now + 3 * hour));

  app.sso.save({ ...settings, sessionHours: 12 });
  expect((await alice.get(self)).headers[offlineUntil]).toBe(String(cookie.expiresAt.getTime()));

  app.sso.save({ ...settings, sessionHours: 1 });
  vi.setSystemTime(now + 1000);
  const elapsed = await alice.get(workspace("own"));
  expect(elapsed.statusCode).toBe(200);
  expect(elapsed.headers).toMatchObject({ [serverTime]: String(now + 1000), [offlineUntil]: String(now) });

  app.sso.remove();
  const stale = await alice.get(self);
  expect(stale.statusCode).toBe(200);
  expect(stale.json()).toEqual(empty);
  expect(stale.headers[serverTime]).toBeUndefined();
  expect(stale.headers[offlineUntil]).toBeUndefined();
  expect(stale.headers[offlineMode]).toBe("enabled");
});

it("omits a deadline for a legacy SSO account cookie with unknown provenance", async () => {
  enableBrowserAuthorization();
  app.db.update(users).set({ ssoSubject: "fixture-subject" }).where(eq(users.id, "alice")).run();
  alice.cookie = `${SESSION_COOKIE}=${createSession(app.db, "alice", 60_000, null).token}`;
  const response = await alice.get(self);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual(empty);
  expect(response.headers[serverTime]).toBeUndefined();
  expect(response.headers[offlineUntil]).toBeUndefined();
  expect(response.headers[offlineMode]).toBe("enabled");
});

it("keeps a transient policy failure distinct from an access denial and omits the deadline", async () => {
  enableBrowserAuthorization();
  alice.cookie = `${SESSION_COOKIE}=${createSession(app.db, "alice", 60_000, "https://idp.example.test").token}`;
  const providerConfig = vi.spyOn(app.sso, "config").mockImplementationOnce(() => {
    throw new HttpError(503, "busy", "Retry later.");
  });
  try {
    const response = await alice.get(workspace("own"));
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toBe("busy");
    expect(response.headers["cache-control"]).toBe(noStore);
    expect(response.headers[serverTime]).toBeUndefined();
    expect(response.headers[offlineUntil]).toBeUndefined();
    expect(response.headers[offlineMode]).toBeUndefined();
    expect(providerConfig).toHaveBeenCalledOnce();
  } finally {
    providerConfig.mockRestore();
  }
});

it("returns the default policy, and refreshes owner settings and the instance ceiling independently", async () => {
  for (const path of [self, workspace("own")]) {
    const first = await alice.get(path);
    expect(first.statusCode).toBe(200);
    expect(first.headers["cache-control"]).toBe(noStore);
    expect(first.headers[offlineMode]).toBe("disabled");
    expect(first.headers[offlineUntil]).toBeUndefined();
    expect(first.headers[serverTime]).toBeUndefined();
    expect(first.json()).toEqual(empty);
  }

  patchPolicy(app.db, account, 0, { limits: { storageBytes: 100 }, features: { publicLinks: true } });
  expect((await alice.get(self)).json()).toEqual({ ...empty, revision: 1, limits: { storageBytes: 100 }, features: { publicLinks: true } });

  patchPolicy(app.db, instance, 0, { limits: { storageBytes: 70 }, features: { publicLinks: false } });
  saveInstanceSettings(app.db, { ...DEFAULT_INSTANCE_SETTINGS, allowGuests: false });
  const effective = { ...empty, revision: 1, instanceRevision: 1, limits: { storageBytes: 70 }, features: { publicLinks: false, guests: false } };
  expect((await alice.get(self)).json()).toEqual(effective);
  const updated = await alice.get(workspace("own"));
  expect(updated.json()).toEqual(effective);
  expect(updated.headers[offlineMode]).toBe("disabled");

  expect(() => patchPolicy(app.db, account, 0, {})).toThrow(
    expect.objectContaining({ code: "policy_revision_conflict", message: tIn("en", "policy.revisionConflict"), data: { revision: 1 } }),
  );
});

it("returns only owner limits for the workspace and hides storage used by another account or the instance", async () => {
  patchPolicy(app.db, { kind: "account", id: "bob" }, 0, { limits: { storageBytes: 80 }, features: { publicForms: false } });
  fileIn("own", 14);
  fileIn("other", 20);
  fileIn("shared", 25);
  app.db
    .insert(storageReservations)
    .values({ id: "own-write", workspaceId: "own", bytes: 6, kind: "write", expiresAt: Date.now() + 60_000 })
    .run();

  expect((await alice.get(self)).json()).toEqual({ ...empty, storage: { usedBytes: 14, reservedBytes: 6 } });
  expect((await alice.get(workspace("shared"))).json()).toEqual({
    ...empty,
    revision: 1,
    limits: { storageBytes: 80 },
    features: { publicForms: false },
    storage: null,
  });

  app.db
    .delete(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, "shared"), eq(workspaceMembers.userId, "bob")))
    .run();
  expect((await alice.get(workspace("shared"))).json()).toEqual({ ...empty, storage: null });
});

it("allows team storage totals only with both workspace access and team membership", async () => {
  app.db.insert(teams).values({ id: team.id, name: "Team name" }).run();
  app.db
    .insert(workspaceOwnership)
    .values([
      { workspaceId: "shared", teamId: team.id },
      { workspaceId: "other", teamId: team.id },
    ])
    .run();
  patchPolicy(app.db, team, 0, { limits: { storageBytes: 200 }, features: { guests: false } });
  fileIn("other", 20);
  fileIn("shared", 25);
  const teamPolicy = { ...empty, revision: 1, limits: { storageBytes: 200 }, features: { guests: false }, storage: null };
  expect((await alice.get(workspace("shared"))).json()).toEqual(teamPolicy);
  app.db.insert(teamMembers).values({ teamId: team.id, userId: "alice", role: "member" }).run();
  expect((await alice.get(workspace("shared"))).json()).toEqual({ ...teamPolicy, storage: { usedBytes: 45, reservedBytes: 0 } });
  expect((await alice.get(workspace("other"))).statusCode).toBe(404);
  app.db.delete(teamMembers).where(eq(teamMembers.userId, "alice")).run();
  expect((await alice.get(workspace("shared"))).json()).toEqual(teamPolicy);
});

it.each([false, true])("checks workspace access on every read with browser authorization enabled = %s", async (enabled) => {
  if (enabled) enableBrowserAuthorization();
  app.db.insert(pages).values({ id: "shared-page", workspaceId: "shared" }).run();
  app.db.insert(pagePermissions).values({ pageId: "shared-page", userId: "alice", role: "viewer" }).run();
  expect((await alice.get(workspace("shared"))).statusCode).toBe(200);
  app.db
    .delete(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, "shared"), eq(workspaceMembers.userId, "alice")))
    .run();
  const missing = await alice.get(workspace("missing"));
  for (const id of ["shared", "other", "alice", team.id]) {
    const response = await alice.get(workspace(id));
    expect(response.statusCode).toBe(404);
    expect(response.body).toBe(missing.body);
    expect(response.headers["cache-control"]).toBe(noStore);
    expect(response.headers[serverTime]).toBeUndefined();
    expect(response.headers[offlineUntil]).toBeUndefined();
    expect(response.headers[offlineMode]).toBeUndefined();
  }
  app.db.update(users).set({ disabled: true }).where(eq(users.id, "alice")).run();
  expect((await alice.get(self)).statusCode).toBe(401);
});

it("requires a member's browser session even for guests with a workspace grant and tokens with workspace scope", async () => {
  const guest = signedIn("guest");
  app.db.insert(workspaceMembers).values({ workspaceId: "shared", userId: "guest", role: "viewer" }).run();
  const { token } = createApiToken(app.db, "alice", { name: "Reader", workspaceIds: ["shared"], readOnly: true, expiresInDays: null });
  for (const path of [self, workspace("shared")]) {
    const anonymous = await new Client(app).get(path);
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().error).toBe("unauthorized");
    expect(anonymous.headers["cache-control"]).toBe(noStore);
    const guestResponse = await guest.get(path);
    expect(guestResponse.statusCode).toBe(404);
    expect(guestResponse.json().error).toBe("not_found");
    const bearer = await alice.request("GET", path, undefined, { authorization: `Bearer ${token}` });
    expect(bearer.statusCode).toBe(403);
    expect(bearer.json().error).toBe("token_not_allowed");
    expect(bearer.headers["cache-control"]).toBe(noStore);
  }
});

it("translates every policy reason in all five locales", () => {
  for (const key of Object.values(POLICY_MESSAGE_KEYS)) {
    expect(new Set(LOCALES.map((locale) => tIn(locale, key))).size).toBe(LOCALES.length);
  }
});
