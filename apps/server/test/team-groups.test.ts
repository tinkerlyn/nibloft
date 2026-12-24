import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { MessageType } from "@hocuspocus/server";
import { mobileCatalogSnapshotSchema } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import * as encoding from "lib0/encoding";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { pages, users } from "../src/db/schema.js";
import { insertUser } from "../src/users.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

let app: FastifyInstance;
let owner: Client;
let anon: Client;
let ownerId: string;
let rosterHeaders: Record<string, string>;
const sockets: Awaited<ReturnType<FastifyInstance["injectWS"]>>[] = [];

const teams = "/api/teams";
const machine = "/api/machine/v1/teams";
const groupPath = (teamId: string) => `${teams}/${teamId}/groups`;
const directory = (teamId: string) => `${teams}/${teamId}/directory`;
const page = (id: string) => `/api/pages/${id}`;
const space = (id: string) => `/api/workspaces/${id}`;
const snapshot = "/api/mobile/v1/catalog/snapshot";

function check(response: LightMyRequestResponse, status = 200, error?: string) {
  expect(response.statusCode, response.body).toBe(status);
  if (error) expect(response.json()).toMatchObject({ error });
  return response.body ? response.json() : undefined;
}

async function key(scope: { kind: "team"; id: string } | { kind: "instance" }, actions: string[]) {
  return bearer(check(await owner.post("/api/admin/machine-keys", { name: "Group fixture key", scope, actions })).secret);
}

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  anon = new Client(app);
  ownerId = await owner.id();
  rosterHeaders = await key({ kind: "instance" }, ["teams:write", "members:write"]);
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  if (app) {
    await app.close();
    app.db.$client.close();
  }
});

function person(name: string, role: "member" | "guest" = "member") {
  const { id } = app.db.transaction((db) => insertUser(db, { name, email: `${name}@example.test`, role, locale: "fr", passwordHash: "fixture" }));
  const browser = new Client(app);
  browser.cookie = `${SESSION_COOKIE}=${createSession(app.db, id).token}`;
  return { id, browser };
}
const team = async (name: string) => check(await anon.post(machine, { name, ownerId }, rosterHeaders), 201).team.id as string;
const join = async (id: string, userId: string, role: "admin" | "member" = "member") =>
  check(await anon.request("PUT", `${machine}/${id}/members/${userId}`, { role }, rosterHeaders), 201);
const createSpace = async (id: string) => check(await owner.post(`${teams}/${id}/workspaces`, { name: "Team space" })).workspace.id as string;
const group = async (id: string, name: string) => check(await owner.post(groupPath(id), { name }), 201).group.id as string;
const collectionOf = (teamId: string) => `${machine}/${teamId}/groups`;
const memberOf = (teamId: string, groupId: string, userId: string) => `${groupPath(teamId)}/${groupId}/members/${userId}`;
const signIn = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
const getAs = (credentials: Record<string, string>, url: string) => anon.request("GET", url, undefined, credentials);

async function openRoom(browser: Client, pageId: string) {
  // injectWS supplies a numeric version, whereas ws expects the string header Node supplies on a real request.
  app.server.prependOnceListener("upgrade", (req) => {
    req.headers["sec-websocket-version"] = "13";
  });
  const socket = await app.injectWS("/collab", { headers: { host: "localhost", cookie: browser.cookie } });
  sockets.push(socket);
  const bytes = encoding.createEncoder();
  encoding.writeVarString(bytes, pageId);
  encoding.writeVarUint(bytes, MessageType.Auth);
  encoding.writeVarUint(bytes, 0);
  encoding.writeVarString(bytes, "session");
  socket.send(encoding.toUint8Array(bytes));
  await expect.poll(() => app.collab.documents.get(pageId)?.getConnections().length).toBe(1);
  return socket;
}

it("projects only active people and same-team groups for browser and device sessions", async () => {
  const alpha = await team("Alpha");
  const beta = await team("Beta");
  const shared = person("Shared");
  const alphaOnly = person("Alpha");
  const betaOnly = person("Beta");
  const disabled = person("Disabled");
  const guest = person("Guest", "guest");
  await join(alpha, shared.id, "admin");
  await join(alpha, alphaOnly.id);
  await join(beta, shared.id);
  await join(beta, betaOnly.id);
  await join(alpha, disabled.id);
  app.db.update(users).set({ disabled: true }).where(eq(users.id, disabled.id)).run();

  const alphaGroup = await group(alpha, "Readers");
  const betaGroup = await group(beta, "Readers");
  const legacy = check(await owner.post("/api/admin/groups", { name: "Readers" })).group.id;
  const paths = [`${groupPath(alpha)}/${betaGroup}`, `${groupPath(alpha)}/${randomUUID()}`];
  expect((await shared.browser.delete(paths[0]!)).body).toBe((await shared.browser.delete(paths[1]!)).body);
  check(await alphaOnly.browser.get(groupPath(alpha)), 404, "not_found");
  check(await betaOnly.browser.post(groupPath(alpha), { name: "Other" }), 404, "not_found");
  check(await shared.browser.post(groupPath(alpha), { name: "readers" }), 409, "group_name_taken");
  check(await shared.browser.patch(`${groupPath(alpha)}/${alphaGroup}`, { name: "Writers" }));
  check(await shared.browser.request("PUT", memberOf(alpha, alphaGroup, betaOnly.id)), 404, "not_found");
  check(await shared.browser.request("PUT", memberOf(alpha, alphaGroup, disabled.id)), 404, "not_found");
  check(await shared.browser.request("PUT", memberOf(alpha, alphaGroup, guest.id)), 404, "not_found");
  check(await shared.browser.request("PUT", memberOf(alpha, alphaGroup, alphaOnly.id)), 204);

  const response = await alphaOnly.browser.get(directory(alpha));
  expect(response.headers["cache-control"]).toBe("private, no-store");
  expect(check(response)).toEqual({
    members: expect.arrayContaining([
      { id: alphaOnly.id, name: "Alpha" },
      { id: shared.id, name: "Shared" },
      { id: ownerId, name: expect.any(String) },
    ]),
    groups: [{ id: alphaGroup, name: "Writers" }],
  });
  expect(response.json().members).toHaveLength(3);
  const credentials = await signIn(alphaOnly.browser);
  const deviceDirectory = (id: string) => `/api/mobile/v1/teams/${id}/directory`;
  expect(check(await getAs({ ...credentials, cookie: owner.cookie }, deviceDirectory(alpha)))).toEqual(response.json());
  const missing = await getAs(credentials, deviceDirectory(randomUUID()));
  expect((await getAs(credentials, deviceDirectory(beta))).body).toBe(missing.body);
  check(missing, 404, "not_found");
  check(await getAs(await signIn(guest.browser), deviceDirectory(alpha)), 403, "guest_forbidden");
  check(await guest.browser.get(directory(alpha)), 404, "not_found");
  check(await owner.get(deviceDirectory(alpha)), 401, "unauthorized");
  check(await getAs(credentials, directory(alpha)), 403, "mobile_route_not_allowed");
  check(await getAs(rosterHeaders, directory(alpha)), 401, "bad_token");
  expect(check(await owner.get("/api/groups")).groups.map(({ id }: { id: string }) => id)).toEqual([legacy]);
  check(await owner.delete(`/api/admin/groups/${alphaGroup}`), 404, "group_not_found");
  check(await owner.put("/api/admin/sso", { label: "Fixture", issuer: "https://idp.example.test", clientId: "fixture", clientSecret: "fixture" }));
  const secret = check(await owner.post("/api/admin/sso/scim-token")).token;
  check(await getAs(bearer(secret), `/api/scim/v2/Groups/${alphaGroup}`), 404);
  expect(check(await getAs(bearer(secret), "/api/scim/v2/Groups")).Resources.map(({ id }: { id: string }) => id)).toEqual([legacy]);
});

it("limits machine reconciliation to exact team scopes, revision checks and replay receipts", async () => {
  const alpha = await team("Alpha");
  const beta = await team("Beta");
  const betaGroup = await group(beta, "Private");
  const member = person("Member");
  await join(alpha, member.id);
  const headers = await key({ kind: "team", id: alpha }, ["groups:read", "groups:write", "audit:read"]);
  const readonly = await key({ kind: "team", id: alpha }, ["groups:read"]);
  const rosterOnly = await key({ kind: "team", id: alpha }, ["members:write"]);
  const path = collectionOf(alpha);
  const initial = await getAs(headers, path);
  const etag = initial.headers.etag!;
  expect(check(initial)).toEqual({ groups: [] });
  expect((await getAs(headers, collectionOf(beta))).body).toBe((await getAs(headers, collectionOf(randomUUID()))).body);
  check(await getAs(rosterHeaders, path), 404, "not_found");
  check(await getAs(rosterOnly, path), 403, "machine_action_not_allowed");
  check(await anon.post(path, { name: "Readers" }, readonly), 403, "machine_action_not_allowed");
  check(await anon.post(path, { name: "Readers" }, headers), 428, "precondition_required");
  check(await anon.post(path, { name: "Readers" }, { ...headers, "if-match": "*" }), 400, "invalid_if_match");

  const create = (name = "Readers") => anon.post(path, { name }, { ...headers, "if-match": etag, "idempotency-key": "create" });
  const result = await create();
  const id = check(result, 201).group.id;
  await group(alpha, "Another group");
  const replay = await create();
  expect(replay.headers.etag).toBe(result.headers.etag);
  expect(replay.headers["idempotent-replayed"]).toBe("true");
  expect(replay.body).toBe(result.body);
  check(await create("Different"), 422, "idempotency_key_reused");
  const current = (await getAs(headers, path)).headers.etag!;
  const put = (tag: string) => anon.request("PUT", `${path}/${id}/members/${member.id}`, undefined, { ...headers, "if-match": tag });
  check(await put(etag), 412, "team_revision_conflict");
  const added = await put(current);
  check(added, 204);
  expect(added.headers.etag).not.toBe(current);
  expect((await put(added.headers.etag!)).headers.etag).toBe(added.headers.etag);
  expect(check(await getAs(headers, path)).groups).toContainEqual({ id, name: "Readers", memberIds: [member.id] });

  const remove = (groupId: string) => anon.request("DELETE", `${path}/${groupId}`, undefined, { ...headers, "if-match": added.headers.etag! });
  expect((await remove(betaGroup)).body).toBe((await remove(randomUUID())).body);
  const removeMember = () =>
    anon.request("DELETE", `${path}/${id}/members/${member.id}`, undefined, {
      ...headers,
      "if-match": added.headers.etag!,
      "idempotency-key": "remove-member",
    });
  const removed = await removeMember();
  check(removed, 204);
  const repeat = await removeMember();
  check(repeat, 204);
  expect(repeat.headers["idempotent-replayed"]).toBe("true");
  const entries = check(await getAs(headers, `${machine}/${alpha}/audit`)).entries;
  expect(entries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ action: "groups:write", event: "group.created", target: { type: "group", id }, details: null }),
      expect.objectContaining({ event: "group.member_removed", details: { memberId: member.id } }),
    ]),
  );
  expect(JSON.stringify(entries)).not.toContain("Member@example.test");
});

it("revokes group content and offline catalog access while preserving direct and other-team grants", async () => {
  const alpha = await team("Alpha");
  const beta = await team("Beta");
  const reader = person("Reader");
  const admin = person("Admin");
  await join(alpha, reader.id);
  await join(beta, reader.id);
  await join(alpha, admin.id, "admin");
  const alphaGroup = await group(alpha, "Editors");
  const betaGroup = await group(beta, "Editors");
  check(await owner.request("PUT", memberOf(alpha, alphaGroup, reader.id)), 204);
  check(await owner.request("PUT", memberOf(beta, betaGroup, reader.id)), 204);

  const alphaSpace = await createSpace(alpha);
  const pageOnlySpace = await createSpace(alpha);
  const betaSpace = await createSpace(beta);
  const independent = await owner.personalWorkspace();
  const alphaPage = await owner.createPage(alphaSpace, "Alpha workspace page");
  const shared = await owner.createPage(pageOnlySpace, "Shared page");
  const child = await owner.createPage(pageOnlySpace, "Inherited", shared);
  const foreignChild = await owner.createPage(independent, "Foreign");
  // Exercise old mixed-workspace ancestry without involving a live service.
  app.db.update(pages).set({ parentId: shared }).where(eq(pages.id, foreignChild)).run();
  const betaPage = await owner.createPage(betaSpace, "Beta page");
  const ownPage = await reader.browser.createPage(await reader.browser.personalWorkspace(), "Personal page");

  check(await admin.browser.get(page(alphaPage)), 404, "not_found");
  check(await admin.browser.put(`${space(alphaSpace)}/groups`, { groupId: alphaGroup, role: "editor" }), 404, "not_found");
  const setWorkspace = (id: string, groupId: string) => owner.put(`${space(id)}/groups`, { groupId, role: "editor" });
  const setPage = (id: string, groupId: string) => owner.put(`${page(id)}/group-shares`, { groupId, role: "editor" });
  expect((await setWorkspace(alphaSpace, betaGroup)).body).toBe((await setWorkspace(alphaSpace, randomUUID())).body);
  expect((await setPage(shared, betaGroup)).body).toBe((await setPage(shared, randomUUID())).body);
  check(await setWorkspace(independent, alphaGroup), 404, "group_not_found");
  check(await setPage(foreignChild, alphaGroup), 404, "group_not_found");

  check(await setWorkspace(alphaSpace, alphaGroup));
  check(await setWorkspace(betaSpace, betaGroup));
  check(await setPage(shared, alphaGroup));
  check(await owner.put(`${page(shared)}/shares`, { userId: admin.id, role: "full" }));
  expect(check(await admin.browser.get(`${page(shared)}/shares`)).team).toEqual({ id: alpha, grantsOnly: true });
  expect(check(await owner.get(`${space(alphaSpace)}/members`))).toMatchObject({
    groups: [{ groupId: alphaGroup, name: "Editors", role: "editor", memberCount: 1 }],
    team: { id: alpha, grantsOnly: true },
  });
  expect(check(await reader.browser.get(`${page(child)}/shares`)).groupShares).toMatchObject([{ groupId: alphaGroup, inheritedFrom: { id: shared } }]);
  check(await reader.browser.get(page(alphaPage)));
  check(await reader.browser.get(page(child)));
  check(await reader.browser.get(page(foreignChild)), 404, "not_found");
  expect((await reader.browser.get("/api/pages/shared")).body).not.toContain(foreignChild);
  expect((await reader.browser.get("/api/pages/all")).body).not.toContain(foreignChild);

  const creds = await signIn(reader.browser);
  const devicePolicy = (id: string) => `/api/mobile/v1/workspaces/${id}/policy`;
  check(await getAs(creds, devicePolicy(alphaSpace)));
  check(await getAs(creds, devicePolicy(pageOnlySpace)), 404, "not_found");
  const first = check(await getAs(creds, snapshot));
  expect(JSON.stringify(first.entries)).toContain(child);
  expect(JSON.stringify(first.entries)).not.toContain(foreignChild);
  const frozen = mobileCatalogSnapshotSchema.parse(check(await getAs(creds, snapshot + "?limit=1")));
  expect(frozen.nextCursor).toBeTruthy();

  const deviceDocument = (id: string) => `/api/mobile/v1/documents/snapshot?id=${id}`;
  check(await getAs(creds, deviceDocument(child)));
  const live = await openRoom(reader.browser, child);
  const otherLive = await openRoom(reader.browser, betaPage);
  const disconnected = once(live, "close");
  const revokedPath = memberOf(alpha, alphaGroup, reader.id);
  check(await owner.delete(revokedPath), 204);
  expect((await disconnected)[0]).toBe(4000);
  expect(otherLive.readyState).toBe(otherLive.OPEN);
  check(await getAs(creds, deviceDocument(child)), 404, "not_found");
  check(await reader.browser.get(page(child)), 404, "not_found");
  check(await getAs(creds, devicePolicy(alphaSpace)), 404, "not_found");
  check(await reader.browser.get(page(betaPage)));
  check(await reader.browser.get(page(ownPage)));
  const reset = check(await getAs(creds, snapshot + `?limit=1&cursor=${encodeURIComponent(frozen.nextCursor!)}`), 409);
  expect(reset.reason).toBe("grants_changed");

  check(await owner.request("PUT", revokedPath), 204);
  check(await reader.browser.get(page(child)));
  check(await anon.request("DELETE", `${machine}/${alpha}/members/${ownerId}`, undefined, rosterHeaders), 409, "team_owner_protected");
  check(await anon.request("DELETE", `${machine}/${alpha}/members/${reader.id}`, undefined, rosterHeaders), 204);
  await join(alpha, reader.id);
  check(await reader.browser.get(page(alphaPage)), 404, "not_found");
  check(await reader.browser.get(page(child)), 404, "not_found");
  check(await reader.browser.get(page(betaPage)));
  check(await owner.request("PUT", revokedPath), 204);
  check(await reader.browser.get(page(alphaPage)));
  check(await owner.delete(`${groupPath(alpha)}/${alphaGroup}`), 204);
  check(await reader.browser.get(page(alphaPage)), 404, "not_found");
  check(await reader.browser.get(page(child)), 404, "not_found");
});
