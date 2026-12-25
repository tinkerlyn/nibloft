import { randomUUID } from "node:crypto";
import { mobileCatalogSnapshotSchema } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { timeOrderedId } from "../src/audit.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { groupMembers, groups, pageGroupPermissions, pages, workspaceGroupMembers, workspaceOwnership } from "../src/db/schema.js";
import { patchPolicy } from "../src/policy.js";
import { insertUser } from "../src/users.js";
import { ADMIN, Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const browserTeams = "/api/auth/me/teams";
const mobileTeams = "/api/mobile/v1/account/teams";
const catalog = "/api/mobile/v1/catalog/snapshot";
const machineTeams = "/api/machine/v1/teams";
const createRoute = (teamId: string) => `/api/teams/${teamId}/workspaces`;
const space = (id: string) => `/api/workspaces/${id}`;
const page = (id: string) => `/api/pages/${id}`;
const browserPolicy = (id: string) => `/api/auth/workspaces/${id}/policy`;
const devicePolicy = (id: string) => `/api/mobile/v1/workspaces/${id}/policy`;

let app: FastifyInstance;
let owner: Client;
let ownerId: string;
let anon: Client;
let machineHeaders: Record<string, string>;

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  ownerId = await owner.id();
  anon = new Client(app);
  const key = checked(
    await owner.post("/api/admin/machine-keys", {
      name: "Team workspace fixture",
      scope: { kind: "instance" },
      actions: ["teams:write", "members:write", "members:read"],
    }),
  );
  machineHeaders = bearer(key.secret);
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

function checked(response: LightMyRequestResponse, status = 200, error?: string) {
  expect(response.statusCode, response.body).toBe(status);
  if (error) expect(response.json()).toMatchObject({ error });
  return status === 204 ? undefined : response.json();
}

function person(name: string, role: "admin" | "member" | "guest" = "member") {
  const email = `${name}@example.test`;
  const { id } = app.db.transaction((db) => insertUser(db, { name, email, emailVerified: true, role, locale: "fr", passwordHash: "fixture" }));
  const browser = new Client(app);
  browser.cookie = `${SESSION_COOKIE}=${createSession(app.db, id).token}`;
  return { id, email, browser };
}

const machine = (method: string, suffix: string, body?: unknown, headers?: Record<string, string>) =>
  anon.request(method, machineTeams + suffix, body, { ...machineHeaders, ...headers });

async function team(name: string, userId = ownerId): Promise<string> {
  return checked(await machine("POST", "", { name, ownerId: userId }), 201).team.id;
}

async function join(teamId: string, userId: string, role: "admin" | "member" = "member") {
  checked(await machine("PUT", `/${teamId}/members/${userId}`, { role }), 201);
}

async function create(actor: Client, teamId: string, name: string): Promise<string> {
  const result = await actor.post(createRoute(teamId), { name });
  expect(result.headers["cache-control"]).toBe("private, no-store");
  return checked(result).workspace.id;
}

const signIn = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
const deviceGet = (headers: Record<string, string>, url: string) => anon.request("GET", url, undefined, headers);
const membership = (id: string, actorId: string, role: string) => owner.put(`${space(id)}/members`, { userId: actorId, role });

it("discovers only the signed-in member's teams and granted workspaces across browser and device sessions", async () => {
  const personal = await owner.personalWorkspace();
  expect(checked(await owner.get(browserTeams))).toEqual({ teams: [] });
  const collaborator = person("collaborator");
  const external = person("external", "admin");
  const guest = person("guest", "guest");
  const alpha = await team("Alpha");
  const beta = await team("Beta", external.id);
  const empty = await team("Empty", collaborator.id);
  await join(alpha, collaborator.id, "admin");
  await join(beta, collaborator.id);
  const initialTag = (await machine("GET", `/${alpha}/members`)).headers.etag;
  const alphaOwnerSpace = await create(owner, alpha, "Owner space");
  const alphaAdminSpace = await create(collaborator.browser, alpha, "Admin space");
  const betaSpace = await create(external.browser, beta, "Beta private");
  const betaPage = await external.browser.createPage(betaSpace, "Private to Beta");
  expect((await machine("GET", `/${alpha}/members`)).headers.etag).toBe(initialTag);
  expect(checked(await owner.request("DELETE", "/api/auth/me", { password: ADMIN.password }), 409, "sole_owner")).toMatchObject({
    message: expect.stringContaining("Owner space"),
  });
  const legacy = checked(await owner.post("/api/workspaces", { name: "Legacy create" })).workspace;
  expect(legacy).toEqual({ id: expect.any(String), name: "Legacy create", kind: "shared", role: "owner", icon: null });
  expect(app.db.select().from(workspaceOwnership).where(eq(workspaceOwnership.workspaceId, legacy.id)).get()).toBeUndefined();
  expect(checked(await owner.get("/api/workspaces")).workspaces.map(({ id }: { id: string }) => id)).toEqual([personal, alphaOwnerSpace, legacy.id]);

  const privatePage = await owner.createPage(alphaOwnerSpace, "Private");
  checked(await owner.put(`${page(privatePage)}/shares`, { userId: collaborator.id, role: "viewer" }));
  const expected = {
    teams: [
      { id: alpha, name: "Alpha", role: "admin", workspaceIds: [alphaAdminSpace] },
      { id: beta, name: "Beta", role: "member", workspaceIds: [] },
      { id: empty, name: "Empty", role: "owner", workspaceIds: [] },
    ],
  };
  const result = await collaborator.browser.get(browserTeams);
  expect(result.headers["cache-control"]).toBe("private, no-store");
  expect(result.headers.etag).toBeUndefined();
  expect(checked(result).teams).toHaveLength(3);
  expect(result.json().teams).toEqual(expect.arrayContaining(expected.teams));
  const creds = await signIn(collaborator.browser);
  const mobile = await deviceGet({ ...creds, cookie: owner.cookie }, mobileTeams);
  expect(mobile.headers["cache-control"]).toBe("private, no-store");
  expect(checked(mobile)).toEqual(result.json());
  checked(await deviceGet(creds, browserTeams), 403, "mobile_route_not_allowed");
  checked(await owner.get(mobileTeams), 401, "unauthorized");
  checked(await guest.browser.get(browserTeams), 404, "not_found");
  checked(await deviceGet(await signIn(guest.browser), mobileTeams), 403, "guest_forbidden");
  const personalToken = checked(await owner.post("/api/tokens", { name: "Personal", workspaceIds: [personal], readOnly: false, expiresInDays: null })).token;
  checked(await deviceGet(bearer(personalToken), browserTeams), 403, "token_not_allowed");
  checked(await deviceGet(bearer(personalToken), mobileTeams), 401, "unauthorized");

  const missing = randomUUID();
  checked(await collaborator.browser.get(page(betaPage)), 404, "not_found");
  expect((await collaborator.browser.get(page(betaPage))).body).toBe((await collaborator.browser.get(page(missing))).body);
  for (const [actual, absent] of [
    [`${space(betaSpace)}/members`, `${space(missing)}/members`],
    [`${space(betaSpace)}/trash`, `${space(missing)}/trash`],
    [browserPolicy(betaSpace), browserPolicy(missing)],
    [devicePolicy(betaSpace), devicePolicy(missing)],
  ]) {
    if (actual.startsWith("/api/mobile/")) {
      expect((await deviceGet(creds, actual)).body).toBe((await deviceGet(creds, absent)).body);
    } else {
      const forbidden = await collaborator.browser.get(actual);
      checked(forbidden, 404, "not_found");
      expect(forbidden.body).toBe((await collaborator.browser.get(absent)).body);
    }
  }
  checked(await collaborator.browser.get(page(privatePage)));
  const denied = await collaborator.browser.post(createRoute(beta), { name: "No" });
  checked(denied, 404, "not_found");
  expect(denied.body).toBe((await collaborator.browser.post(createRoute(missing), { name: "No" })).body);
  checked(await owner.post(createRoute(alpha), { name: "" }), 400, "invalid_input");
  checked(await owner.post(createRoute(alpha), { name: "Existing", workspaceId: personal }), 400, "invalid_input");
  checked(await owner.patch(`/api/admin/users/${collaborator.id}`, { disabled: true }));
  checked(await collaborator.browser.post(createRoute(alpha), { name: "Disabled" }), 401, "unauthorized");
  checked(await deviceGet(creds, mobileTeams), 401, "session_revoked");
});

it("requires active direct grants, fences instance groups, and keeps page guests subject to the team policy", async () => {
  const member = person("member");
  const outsider = person("outsider");
  const guest = person("guest", "guest");
  const alpha = await team("Alpha");
  await join(alpha, member.id);
  const workspaceId = await create(owner, alpha, "Restricted");
  const pageId = await owner.createPage(workspaceId, "Shared page");
  const sibling = await owner.createPage(workspaceId, "Unshared page");
  const groupId = randomUUID();
  app.db.insert(groups).values({ id: groupId, name: "Instance reviewers" }).run();
  app.db
    .insert(groupMembers)
    .values([
      { groupId, userId: member.id },
      { groupId, userId: outsider.id },
    ])
    .run();
  checked(await owner.put(`${space(workspaceId)}/groups`, { groupId, role: "editor" }), 404, "not_found");
  checked(await owner.delete(`${space(workspaceId)}/groups/${groupId}`), 404, "not_found");
  checked(await owner.put(`${page(pageId)}/group-shares`, { groupId, role: "viewer" }), 404, "not_found");
  checked(await owner.delete(`${page(pageId)}/group-shares/${groupId}`), 404, "not_found");
  // Stale instance group rows also have no effect in effective browser or device grants.
  app.db.insert(workspaceGroupMembers).values({ workspaceId, groupId, role: "editor" }).run();
  app.db.insert(pageGroupPermissions).values({ pageId, groupId, role: "editor" }).run();
  const personal = await owner.personalWorkspace();
  checked(await owner.put(`${space(personal)}/groups`, { groupId, role: "viewer" }));
  checked(await outsider.browser.get(`${space(personal)}/pages`));
  const foreignParent = await owner.createPage(personal, "Foreign parent");
  checked(await owner.put(`${page(foreignParent)}/group-shares`, { groupId, role: "viewer" }));
  app.db.update(pages).set({ parentId: foreignParent }).where(eq(pages.id, pageId)).run();
  checked(await outsider.browser.get(page(foreignParent)));
  checked(await outsider.browser.get(page(pageId)), 404, "not_found");
  expect(checked(await outsider.browser.get("/api/pages/all")).pages).not.toContainEqual(expect.objectContaining({ id: pageId }));
  const outsiderDevice = await signIn(outsider.browser);
  const outsiderSnapshot = mobileCatalogSnapshotSchema.parse(checked(await deviceGet(outsiderDevice, catalog)));
  expect(JSON.stringify(outsiderSnapshot.entries)).not.toContain(pageId);
  app.db.update(pages).set({ parentId: null }).where(eq(pages.id, pageId)).run();
  checked(await member.browser.get(page(pageId)), 404, "not_found");
  checked(await membership(workspaceId, outsider.id, "viewer"), 404, "not_found");
  checked(await membership(workspaceId, guest.id, "viewer"), 404, "not_found");
  const creds = await signIn(owner);
  const lookup = (email: string) => deviceGet(creds, `${space(workspaceId)}/member-lookup?email=${email}`);
  expect(checked(await lookup(member.email)).user.id).toBe(member.id);
  expect(checked(await lookup(outsider.email), 404, "unknown_person")).toEqual(checked(await lookup("missing@example.test"), 404, "unknown_person"));
  checked(await owner.put(`${page(pageId)}/shares`, { userId: outsider.id, role: "viewer" }), 404, "not_found");
  checked(await owner.put(`${page(pageId)}/shares`, { userId: randomUUID(), role: "viewer" }), 404, "not_found");
  checked(await owner.post(`${page(pageId)}/guests`, { email: outsider.email, role: "viewer" }), 404, "not_found");
  checked(await owner.post(`${page(pageId)}/guests`, { email: guest.email, role: "viewer" }));
  checked(await guest.browser.get(page(pageId)));
  checked(await guest.browser.get(page(sibling)), 404, "not_found");
  checked(await guest.browser.get(browserPolicy(workspaceId)), 404, "not_found");
  patchPolicy(app.db, { kind: "team", id: alpha }, 0, { features: { guests: false } });
  checked(await guest.browser.get(page(pageId)), 404, "not_found");
  checked(await owner.put(`${page(sibling)}/shares`, { userId: guest.id, role: "viewer" }), 403, "guests_off");
  checked(await membership(workspaceId, member.id, "viewer"));
  expect(checked(await owner.get(`${space(workspaceId)}/members`)).groups).toEqual([]);
  expect(checked(await owner.get(`${page(pageId)}/shares`)).groupShares).toEqual([]);
  checked(await member.browser.get(page(sibling)));
  checked(await outsider.browser.get(page(sibling)), 404, "not_found");
  const from = await owner.createPage(personal, "Keep private");
  checked(await owner.post(`${page(from)}/move`, { workspaceId, parentId: null }), 403, "forbidden");
  expect(app.db.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, from)).get()?.workspaceId).toBe(personal);
});

function upload(client: Client, pageId: string) {
  const boundary = "nibloft-team-quota";
  const body = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="quota.txt"\r\nContent-Type: text/plain\r\n\r\n12345678\r\n--${boundary}--\r\n`,
  );
  return client.post(`${page(pageId)}/attachments`, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
}

it("applies the team's policy at creation and charges subsequent writes to the team across its spaces", async () => {
  const admin = person("team-admin");
  const alpha = await team("Alpha");
  await join(alpha, admin.id, "admin");
  patchPolicy(app.db, { kind: "account", id: admin.id }, 0, { limits: { storageBytes: 0 } });
  patchPolicy(app.db, { kind: "team", id: alpha }, 0, { limits: { storageBytes: 8 } });
  const first = await create(admin.browser, alpha, "One");
  const second = await create(admin.browser, alpha, "Two");
  expect(checked(await admin.browser.get(browserPolicy(first)))).toMatchObject({
    revision: 1,
    limits: { storageBytes: 8 },
    storage: { usedBytes: 0, reservedBytes: 0 },
  });
  const allowed = await admin.browser.createPage(first, "Uses team storage");
  const denied = await admin.browser.createPage(second, "Same team pool");
  const personal = await admin.browser.createPage(await admin.browser.personalWorkspace(), "Uses account storage");
  checked(await upload(admin.browser, allowed));
  checked(await admin.browser.post(`${page(allowed)}/move`, { workspaceId: second, parentId: null }));
  checked(await upload(admin.browser, denied), 413, "storage_limit");
  checked(await upload(admin.browser, personal), 413, "storage_limit");
  const creds = await signIn(admin.browser);
  expect(checked(await deviceGet(creds, devicePolicy(second))).storage).toEqual({ usedBytes: 8, reservedBytes: 0 });
  expect(checked(await deviceGet(creds, "/api/mobile/v1/account/policy")).storage).toEqual({ usedBytes: 0, reservedBytes: 0 });
  const instanceUnconfigured = await owner.createPage(await owner.personalWorkspace(), "Default storage");
  checked(await upload(owner, instanceUnconfigured));
});

it("protects the sole owner, revokes grants and frozen snapshot continuations, and keeps other scopes live", async () => {
  const admin = person("team-admin");
  const alpha = await team("Alpha");
  const beta = await team("Beta", admin.id);
  await join(alpha, admin.id, "admin");
  const creds = await signIn(admin.browser);
  const snapshot = async (query = "") => deviceGet(creds, catalog + query);
  const initial = mobileCatalogSnapshotSchema.parse(checked(await snapshot()));
  const writeHeaders = { ...creds, "idempotency-key": timeOrderedId(), "x-nibloft-generation": initial.watermark.incarnation };
  const request = () => anon.post(createRoute(alpha), { name: "Device space" }, writeHeaders);
  const created = checked(await request());
  expect(checked(await request())).toEqual(created);
  const id = created.workspace.id;
  const alphaPage = await admin.browser.createPage(id, "Team document");
  const betaSpace = await create(admin.browser, beta, "Other team");
  const personal = await admin.browser.personalWorkspace();
  const otherPage = await admin.browser.createPage(betaSpace, "Other team document");
  const personalPage = await admin.browser.createPage(personal, "Personal document");
  const attachmentUrl = checked(await upload(admin.browser, alphaPage)).attachment.url;
  const recovering = checked(await admin.browser.post("/api/auth/draft-recovery/scope", { workspaceId: id }));
  expect(recovering).toMatchObject({ teamId: alpha, workspaceId: id });
  const other = await owner.createPage(await owner.personalWorkspace(), "Unrelated");
  const alphaMembership = `/${alpha}/members/${admin.id}`;
  const tag = (await machine("GET", `/${alpha}/members`)).headers.etag!;
  checked(await machine("DELETE", alphaMembership, undefined, { "if-match": tag }), 409, "last_owner");
  checked(await admin.browser.delete(`${space(id)}/members/${admin.id}`), 409, "last_owner");
  checked(await admin.browser.put(`${space(id)}/members`, { userId: ownerId, role: "owner" }));

  const full = mobileCatalogSnapshotSchema.parse(checked(await snapshot()));
  expect(full.entries.map((entry) => JSON.stringify(entry)).join(" ")).toContain(alphaPage);
  expect(full.entries.map((entry) => JSON.stringify(entry)).join(" ")).not.toContain(other);
  const frozen = mobileCatalogSnapshotSchema.parse(checked(await snapshot("?limit=1")));
  expect(frozen.nextCursor).toBeTruthy();
  checked(await machine("DELETE", alphaMembership, undefined, { "if-match": tag }), 204);
  checked(await request(), 404, "not_found");
  checked(await admin.browser.get(page(alphaPage)), 404, "not_found");
  checked(await admin.browser.get(attachmentUrl), 404, "not_found");
  const draftRequest = { ...recovering, draftRef: randomUUID() };
  checked(await admin.browser.post("/api/auth/draft-recovery/request", draftRequest), 201);
  expect(checked(await admin.browser.post("/api/auth/draft-recovery/check", draftRequest))).toEqual({ state: "pending" });
  checked(await deviceGet(creds, devicePolicy(id)), 404, "not_found");
  checked(await admin.browser.get(page(otherPage)));
  checked(await admin.browser.get(page(personalPage)));
  expect(checked(await deviceGet(creds, mobileTeams))).toEqual({ teams: [{ id: beta, name: "Beta", role: "owner", workspaceIds: [betaSpace] }] });
  const reset = await snapshot(`?limit=1&cursor=${encodeURIComponent(frozen.nextCursor!)}`);
  expect(checked(reset, 409)).toMatchObject({ reason: "grants_changed" });
  const refreshed = mobileCatalogSnapshotSchema.parse(checked(await snapshot()));
  const ids = refreshed.entries.map((entry) => JSON.stringify(entry)).join(" ");
  expect(ids).not.toContain(alphaPage);
  expect(ids).toContain(otherPage);
  expect(ids).toContain(personalPage);
  await join(alpha, admin.id, "admin");
  checked(await admin.browser.get(page(alphaPage)), 404, "not_found");
  checked(await membership(id, admin.id, "viewer"));
  checked(await admin.browser.get(page(alphaPage)));
});
