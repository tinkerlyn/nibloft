import * as fileAttachments from "../src/attachments.js";
import { fileStore } from "../src/files.js";
import * as userDirectory from "../src/users.js";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type { ServerResponse } from "node:http";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { UserRole, WorkspaceRole } from "@nibloft/shared";
import { timeOrderedId } from "../src/audit.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { groups, groupMembers, users, workspaceGroupMembers, workspaceMembers, workspaces } from "../src/db/schema.js";
import { advanceCommandRetention } from "../src/mobile/commands/store.js";
import { MAX_ONLINE_RECEIPTS_PER_ACCOUNT, MAX_ONLINE_RECEIPTS_PER_SESSION } from "../src/mobile/commands/sealed-receipts.js";
import { revokeDevices } from "../src/mobile/sessions/store.js";
import { getInstanceSettings, saveInstanceSettings } from "../src/settings.js";
import { insertUser } from "../src/users.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { spaceAdminInventory } from "./mobile-space-admin-inventory.js";

type Role = "owner" | "administrator" | "member" | "guest" | "removed" | "disabled" | "second space";
type Actor = { id: string; browser: Client; access: string };
type Request = { method: string; path: string; body?: object };
const roles: Role[] = ["owner", "administrator", "member", "guest", "removed", "disabled", "second space"];
const MODIFIED_ROLE = { role: "editor" } as const;

let app: FastifyInstance;
let anon: Client;
let first: Client;
let targetId: string;
let groupId: string;
let incarnation: string;
let sequence = 0;
const actors = new Map<Role, Actor>();
const actor = (role: Role) => actors.get(role)!;
const ws = (id: string) => `/api/workspaces/${id}`;
const memberLookup = (id: string) => ws(id) + "/member-lookup?email=target@example.test";

const ok = (response: LightMyRequestResponse) => expect(response.statusCode, response.body).toBe(200);

function addUser(name: string, role: UserRole = "member", emailVerified = false) {
  const email = `${name.replaceAll(" ", "-")}@example.test`;
  const user = app.db.transaction((tx) => insertUser(tx, { name, email, passwordHash: "fixture", role, emailVerified, locale: "fr" }));
  const browser = new Client(app);
  browser.cookie = `${SESSION_COOKIE}=${createSession(app.db, user.id).token}`;
  return { id: user.id, email, browser };
}

function addSpace(label = "Shared space") {
  const id = `space-${++sequence}`;
  app.db
    .insert(workspaces)
    .values({ id, name: label, kind: "shared", createdBy: actor("owner").id })
    .run();
  grant(id, actor("owner").id, "owner");
  return id;
}

function grant(workspaceId: string, userId: string, role: WorkspaceRole) {
  app.db.insert(workspaceMembers).values({ workspaceId, userId, role }).run();
}

function setGroup(workspaceId: string) {
  app.db.insert(workspaceGroupMembers).values({ workspaceId, groupId, role: "viewer" }).run();
}

function setSetupPending() {
  saveInstanceSettings(app.db, { ...getInstanceSettings(app.db), setupPending: true });
}

function send(access: string, request: Request, key = timeOrderedId(), headers: Record<string, string> = {}) {
  const { method, path, body } = request;
  return anon.request(method, path, body, {
    ...bearer(access),
    "idempotency-key": key,
    "x-nibloft-generation": incarnation,
    ...headers,
  });
}

function receiptCount(userId?: string) {
  return userId
    ? app.db.$client.prepare("SELECT count(*) FROM mobile_space_admin_receipts WHERE user_id = ?").pluck().get(userId)
    : app.db.$client.prepare("SELECT count(*) FROM mobile_space_admin_receipts").pluck().get();
}

function workspaceAudit() {
  return app.db.$client.prepare("SELECT action, actor_id, target_label, details FROM audit_events WHERE action LIKE 'workspace.%' ORDER BY id").all();
}

beforeAll(async () => {
  app = await makeApp();
  first = await setupAdmin(app);
  ok(await first.patch("/api/admin/plugins/product_management", { enabled: true }));
  anon = new Client(app);
  for (const role of roles) {
    const user = addUser(role, role === "administrator" ? "admin" : role === "guest" ? "guest" : "member");
    const { access_token: access } = await signInDevice(anon, user.browser, { deviceName: `iPad of ${role}` });
    actors.set(role, { ...user, access });
  }
  app.db
    .update(users)
    .set({ disabled: true })
    .where(eq(users.id, actor("disabled").id))
    .run();
  targetId = addUser("target", "member", true).id;
  groupId = "test-group";
  app.db.insert(groups).values({ id: groupId, name: "Group A" }).run();
  app.db
    .insert(groupMembers)
    .values({ groupId, userId: actor("second space").id })
    .run();
  grant(addSpace(), actor("second space").id, "editor");
  incarnation = app.db.$client.prepare<[], string>("SELECT incarnation FROM sync_instance WHERE id = 1").pluck().get()!;
});

afterAll(async () => {
  await app.close();
  app.db.$client.close();
});

type RouteCase = { key: string; allowed: Role[]; request: (id: string, who: Actor) => Request; write?: true };
const matrix: RouteCase[] = [
  {
    key: "POST /api/workspaces",
    allowed: ["owner", "administrator", "member", "removed", "second space"],
    write: true,
    request: () => ({ method: "POST", path: "/api/workspaces", body: { name: "Matrix" } }),
  },
  {
    key: "PATCH /api/workspaces/:id",
    allowed: ["owner"],
    write: true,
    request: (id) => ({ method: "PATCH", path: ws(id), body: { name: "Renamed", icon: "💡" } }),
  },
  { key: "DELETE /api/workspaces/:id", allowed: ["owner"], write: true, request: (id) => ({ method: "DELETE", path: ws(id) }) },
  { key: "GET /api/workspaces/:id/members", allowed: ["owner", "member"], request: (id) => ({ method: "GET", path: ws(id) + "/members" }) },
  { key: "GET /api/groups", allowed: ["owner", "administrator", "member", "removed", "second space"], request: () => ({ method: "GET", path: "/api/groups" }) },
  {
    key: "PUT /api/workspaces/:id/members",
    allowed: ["owner"],
    write: true,
    request: (id) => ({ method: "PUT", path: ws(id) + "/members", body: { userId: targetId, role: "editor" } }),
  },
  {
    key: "DELETE /api/workspaces/:id/members/:userId",
    allowed: ["owner", "member"],
    write: true,
    request: (id, who) => ({ method: "DELETE", path: ws(id) + "/members/" + (who.id === actor("member").id ? who.id : targetId) }),
  },
  {
    key: "PUT /api/workspaces/:id/groups",
    allowed: ["owner"],
    write: true,
    request: (id) => ({ method: "PUT", path: ws(id) + "/groups", body: { groupId, role: "commenter" } }),
  },
  {
    key: "DELETE /api/workspaces/:id/groups/:groupId",
    allowed: ["owner"],
    write: true,
    request: (id) => ({ method: "DELETE", path: ws(id) + "/groups/" + groupId }),
  },
  { key: "GET /api/workspaces/:id/features", allowed: ["owner"], request: (id) => ({ method: "GET", path: ws(id) + "/features" }) },
  {
    // No `write`: it takes no receipt, because the same switch again changes nothing.
    key: "PATCH /api/workspaces/:id/features/:feature",
    allowed: ["owner"],
    request: (id) => ({ method: "PATCH", path: ws(id) + "/features/product_management", body: { enabled: true } }),
  },
  { key: "GET /api/onboarding", allowed: roles.filter((role) => role !== "disabled"), request: () => ({ method: "GET", path: "/api/onboarding" }) },
  {
    key: "POST /api/onboarding/tour/done",
    allowed: roles.filter((role) => role !== "disabled"),
    write: true,
    request: () => ({ method: "POST", path: "/api/onboarding/tour/done" }),
  },
  { key: "GET /api/admin/setup", allowed: ["administrator"], request: () => ({ method: "GET", path: "/api/admin/setup" }) },
  { key: "POST /api/admin/setup/done", allowed: ["administrator"], write: true, request: () => ({ method: "POST", path: "/api/admin/setup/done" }) },
];

function matrixSpace() {
  const id = addSpace();
  grant(id, actor("member").id, "editor");
  grant(id, actor("removed").id, "viewer");
  grant(id, targetId, "viewer");
  app.db.$client.prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?").run(id, actor("removed").id);
  return id;
}

it("covers every authenticated route in the advertised space administration inventory", () => {
  const separatelyTested = ["GET /api/workspaces/:id/member-lookup", "POST /api/teams/:teamId/workspaces"];
  expect([...matrix.map(({ key }) => key), ...separatelyTested].sort()).toEqual(
    spaceAdminInventory
      .filter(({ mode }) => mode === "Device")
      .map(({ key }) => key)
      .sort(),
  );
});

it.each(matrix)("matches the browser role matrix for $key", async ({ key, allowed, request }) => {
  for (const role of roles) {
    const who = actor(role);
    const browserSpace = matrixSpace();
    const deviceSpace = matrixSpace();
    // A group unrelated to the second-space actor, so this retains the cross-space denial.
    const separateGroup = "fixture-" + browserSpace;
    app.db.insert(groups).values({ id: separateGroup, name: separateGroup }).run();
    app.db
      .insert(workspaceGroupMembers)
      .values([
        { workspaceId: browserSpace, groupId: separateGroup, role: "viewer" },
        { workspaceId: deviceSpace, groupId: separateGroup, role: "viewer" },
      ])
      .run();
    const before = workspaceAudit().length;
    const browserRequest = request(browserSpace, who);
    const browser = await who.browser.request(browserRequest.method, browserRequest.path, browserRequest.body);
    const middle = workspaceAudit().length;
    if (key === "POST /api/admin/setup/done") setSetupPending();
    const native = await send(who.access, request(deviceSpace, who));
    const message = `${role} ${key}: ${browser.body} / ${native.body}`;
    expect(native.statusCode, message).toBe(browser.statusCode);
    expect(native.statusCode === 200, message).toBe(allowed.includes(role));
    if (role === "disabled") {
      expect(browser.json().error).toBe("unauthorized");
      expect(native.json().error).toBe("session_revoked");
    } else if (key === "POST /api/workspaces" && allowed.includes(role)) {
      expect(native.json().workspace).toEqual({ ...browser.json().workspace, id: expect.any(String) });
    } else {
      expect(native.json(), message).toEqual(browser.json());
    }
    const after = workspaceAudit();
    expect(after.slice(middle), message).toEqual(after.slice(before, middle));
  }
});

it.each(["browser cookie", "API token"] as const)("refuses member lookup with the owner's %s", async (credential) => {
  const owner = actor("owner");
  const space = addSpace();
  const path = memberLookup(space);
  let response;
  if (credential === "browser cookie") {
    response = await owner.browser.get(path);
  } else {
    const issued = await owner.browser.post("/api/tokens", { name: "Lookup token", workspaceIds: [space], readOnly: true, expiresInDays: null });
    ok(issued);
    response = await anon.request("GET", path, undefined, bearer(issued.json().token));
  }
  expect(response.statusCode, response.body).toBe(401);
  expect(response.json().error).toBe("unauthorized");
});

it.each([
  ["administrator", 404, "not_found"],
  ["member", 404, "not_found"],
  ["guest", 403, "guest_forbidden"],
  ["removed", 404, "not_found"],
  ["disabled", 401, "session_revoked"],
  ["second space", 404, "not_found"],
] as const)("refuses member lookup from a %s device with %s %s", async (role, status, code) => {
  const response = await send(actor(role).access, { method: "GET", path: memberLookup(matrixSpace()) });
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json().error).toBe(code);
});

it.each(roles)("matches the browser for an icon-only update by %s", async (role) => {
  const who = actor(role);
  const target = matrixSpace();
  const body = { icon: "💡" };
  const path = ws(target);
  const browser = await who.browser.patch(path, body);
  const native = await send(who.access, { method: "PATCH", path, body });
  const expected = role === "owner" ? 200 : role === "disabled" ? 401 : 404;
  expect(browser.statusCode, browser.body).toBe(expected);
  expect(native.statusCode, native.body).toBe(expected);
  if (role !== "disabled") expect(native.json()).toEqual(browser.json());
});

it("limits exact lookup to people visible in the picker and eligible for a space", async () => {
  const owner = actor("owner");
  const space = addSpace();
  const url = ws(space) + "/member-lookup";
  const lookup = (query: string) => app.inject({ url: url + query, remoteAddress: "198.51.100.27", headers: bearer(owner.access) });
  const hidden = addUser("hidden");
  const visible = addUser("visible");
  const guest = addUser("lookup guest", "guest", true);
  const disabled = addUser("lookup disabled", "member", true);
  app.db.update(users).set({ disabled: true }).where(eq(users.id, disabled.id)).run();
  grant(space, visible.id, "viewer");
  const directory = (await owner.browser.get("/api/users")).json().users;
  expect(directory).toContainEqual(expect.objectContaining({ id: visible.id }));
  expect(directory).not.toContainEqual(expect.objectContaining({ id: hidden.id }));
  const find = (email: string) => lookup(`?email=${encodeURIComponent(email)}`);
  expect((await find(visible.email)).json().user.id).toBe(visible.id);
  for (const email of [hidden.email, "unknown@example.test", disabled.email, guest.email]) {
    expect((await find(email)).json().error).toBe("unknown_person");
  }
  const exact = await owner.browser.get("/api/users/lookup?email=target@example.test");
  expect((await find(" TARGET@example.test ")).json()).toEqual(exact.json());
  for (const email of ["", "not-an-email"]) {
    const browser = await owner.browser.get("/api/users/lookup?email=" + encodeURIComponent(email));
    expect((await find(email)).json()).toEqual(browser.json());
  }
  expect((await lookup("?email=x&email=y")).json().error).toBe("invalid_input");
  expect((await send(owner.access, { method: "GET", path: "/api/users" })).json().error).toBe("mobile_route_not_allowed");
});

it("enforces last direct owner, guest targets and group-only leave, and treats the starter space like any other", async () => {
  const owner = actor("owner");
  const space = addSpace();
  setGroup(space);
  const role = (userId: string, desired: WorkspaceRole) => ({ method: "PUT", path: ws(space) + "/members", body: { userId, role: desired } });
  const remove = (userId: string) => ({ method: "DELETE", path: ws(space) + "/members/" + userId });
  expect((await send(owner.access, role(owner.id, "editor"))).json().error).toBe("last_owner");
  expect((await send(owner.access, remove(owner.id))).json().error).toBe("last_owner");
  expect((await send(owner.access, role(actor("guest").id, "viewer"))).json().error).toBe("guest_not_member");
  expect((await send(owner.access, role(actor("disabled").id, "viewer"))).json().error).toBe("user_not_found");
  expect((await send(owner.access, { method: "PUT", path: ws(space) + "/groups", body: { groupId, role: "owner" } })).json().error).toBe("invalid_input");
  const grouped = actor("second space");
  expect((await send(grouped.access, remove(grouped.id))).json().error).toBe("member_through_group");
  grant(space, grouped.id, "editor");
  ok(await send(grouped.access, remove(grouped.id)));
  expect((await send(grouped.access, remove(grouped.id))).json().error).toBe("member_through_group");
  const personal = await owner.browser.personalWorkspace();
  ok(await send(owner.access, { method: "PATCH", path: ws(personal), body: { name: "Notes" } }));
  ok(await send(owner.access, { method: "PATCH", path: ws(personal), body: { icon: "⭐" } }));
  expect((await send(owner.access, { method: "DELETE", path: ws(personal) + "/members/" + owner.id })).json().error).toBe("last_owner");
  ok(await send(owner.access, { method: "DELETE", path: ws(personal) }));
});

function seedQuota(who: Actor, sessionName: string, count: number) {
  const deviceId = app.db.$client.prepare<[string, string], string>("SELECT id FROM mobile_device_sessions WHERE user_id = ? AND device_name = ?").pluck();
  const sessionId = deviceId.get(who.id, sessionName) ?? sessionName;
  app.db.$client
    .prepare(
      `
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO mobile_space_admin_receipts
    SELECT ?, ?, ?, 'quota-' || i, 'fixture', ?, 'fixture' FROM n
  `,
    )
    .run(count, who.id, sessionId, incarnation, Date.now());
}

function clearQuota() {
  app.db.$client.prepare("DELETE FROM mobile_space_admin_receipts WHERE receipt_id GLOB 'quota-*'").run();
}

it.each(matrix.filter(({ write }) => write))("serializes concurrent $key retries and enforces both caps", async ({ key, request }) => {
  const who = actor(key.includes("/admin/setup") ? "administrator" : "owner");
  const second = await signInDevice(anon, who.browser, { deviceName: "second iPad" });
  const space = matrixSpace();
  setGroup(space);
  if (key.includes("/admin/setup")) setSetupPending();
  const command = request(space, who);
  const receipt = timeOrderedId();
  const before = receiptCount(who.id) as number;
  const [a, b] = await Promise.all([send(who.access, command, receipt), send(second.access_token, command, receipt)]);
  ok(a);
  expect(b.body).toBe(a.body);
  expect(receiptCount(who.id)).toBe(before + 1);
  const changed = { ...command, body: { ...command.body, extra: true } };
  expect((await send(second.access_token, changed, receipt)).json().error).toBe("idempotency_key_reused");
  const newReceipt = timeOrderedId();
  try {
    seedQuota(who, "iPad of " + (key.includes("/admin/setup") ? "administrator" : "owner"), MAX_ONLINE_RECEIPTS_PER_SESSION);
    const limited = await send(who.access, command, newReceipt);
    expect(limited.statusCode, limited.body).toBe(429);
    expect(limited.headers["retry-after"]).toBeDefined();
    expect((await send(who.access, command, receipt)).body).toBe(a.body);
    clearQuota();
    seedQuota(who, "other device", MAX_ONLINE_RECEIPTS_PER_ACCOUNT);
    expect((await send(second.access_token, command, newReceipt)).statusCode).toBe(429);
    expect((await send(second.access_token, command, receipt)).body).toBe(a.body);
  } finally {
    clearQuota();
  }
});

it("uses the current direct roles across competing owner changes and replays conflicts", async () => {
  const owner = actor("owner");
  const coOwner = actor("member");
  const space = addSpace();
  grant(space, coOwner.id, "owner");
  const removeSelf = (who: Actor) => send(who.access, { method: "DELETE", path: ws(space) + "/members/" + who.id, body: { expectedRole: "owner" } });
  const attempts = await Promise.all([removeSelf(owner), removeSelf(coOwner)]);
  expect(attempts.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
  expect(attempts.find(({ statusCode }) => statusCode === 409)!.json().error).toBe("last_owner");

  const liveSpace = addSpace();
  const set = (path: string, body: object) => ({ method: "PUT", path: ws(liveSpace) + path, body });
  for (const [kind, field, id] of [
    ["members", "userId", targetId],
    ["groups", "groupId", groupId],
  ] as const) {
    const a = set("/" + kind, { [field]: id, expectedRole: null, role: "viewer" });
    const b = set("/" + kind, { [field]: id, expectedRole: null, role: "editor" });
    const firstKey = timeOrderedId();
    const secondKey = timeOrderedId();
    const [first, second] = await Promise.all([send(owner.access, a, firstKey), send(owner.access, b, secondKey)]);
    const [refusal, refused, refusedKey, winner] = first.statusCode === 409 ? [first, a, firstKey, "editor"] : [second, b, secondKey, "viewer"];
    expect(refusal.statusCode, refusal.body).toBe(409);
    expect(refusal.json()).toMatchObject({ error: "sharing_role_conflict", currentRole: winner });
    const path = ws(liveSpace) + "/" + kind + "/" + id;
    const stale = await send(owner.access, { method: "DELETE", path, body: { expectedRole: null } });
    expect(stale.json()).toMatchObject({ error: "sharing_role_conflict", currentRole: winner });
    ok(await send(owner.access, { method: "DELETE", path, body: { expectedRole: winner } }));
    expect((await send(owner.access, refused, refusedKey)).body).toBe(refusal.body);
  }
});

it("preserves receipts after revocation, refuses stale generations, and expires old keys", async () => {
  const who = addUser("receipt owner");
  const a = await signInDevice(anon, who.browser);
  const b = await signInDevice(anon, who.browser);
  const command = { method: "POST", path: "/api/workspaces", body: { name: "Encrypted workspace label" } };
  const id = timeOrderedId();
  const stale = await send(a.access_token, command, id, { "x-nibloft-generation": "a".repeat(32) });
  expect(stale.json().error).toBe("mobile_generation_changed");
  expect(receiptCount(who.id)).toBe(0);
  const created = await send(a.access_token, command, id);
  ok(created);
  const raw = app.db.$client.prepare("SELECT outcome FROM mobile_space_admin_receipts WHERE receipt_id = ?").pluck().get(id);
  expect(raw).toMatch(/^enc:v1:/);
  expect(raw).not.toContain("Encrypted workspace label");
  const sessionId = (await send(a.access_token, { method: "GET", path: "/api/mobile/v1/sessions/current" })).json().session.id;
  revokeDevices(app.db, null, { userId: who.id, sessionId }, "user_revoked");
  expect((await send(a.access_token, command, id)).json().error).toBe("session_revoked");
  expect((await send(b.access_token, command, id)).body).toBe(created.body);
  expect((await send(actor("second space").access, command, id)).json().workspace.id).not.toBe(created.json().workspace.id);
  const expiredAt = Date.now() + 31 * 24 * 60 * 60_000;
  app.db.transaction((tx) => advanceCommandRetention(tx, expiredAt));
  try {
    expect(app.db.$client.prepare("SELECT count(*) FROM mobile_space_admin_receipts WHERE receipt_id = ?").pluck().get(id)).toBe(0);
    expect((await send(b.access_token, command, id)).json().error).toBe("expired");
  } finally {
    app.db.$client.prepare("UPDATE mobile_command_retention SET cutoff = 0").run();
  }
});

it("acknowledges a committed space creation without returning details after access is lost", async () => {
  const creator = actor("second space");
  const coOwner = actor("owner");
  const request = { method: "POST", path: "/api/workspaces", body: { name: "Lost creation reply" } };
  const key = timeOrderedId();
  const replay = () => send(creator.access, request, key);
  const created = await replay();
  ok(created);
  const { id } = created.json().workspace;
  expect((await replay()).body).toBe(created.body);

  ok(await creator.browser.put(ws(id) + "/members", { userId: coOwner.id, role: "owner" }));
  ok(await coOwner.browser.put(ws(id) + "/groups", { groupId, role: "viewer" }));
  ok(await coOwner.browser.delete(ws(id) + "/members/" + creator.id));
  expect((await replay()).body).toBe(created.body);

  ok(await coOwner.browser.delete(ws(id) + "/groups/" + groupId));
  const receipts = receiptCount(creator.id);
  const audit = workspaceAudit();
  const lost = await replay();
  ok(lost);
  expect(lost.json()).toEqual({ workspace: { id }, accessLost: true });
  expect(receiptCount(creator.id)).toBe(receipts);
  expect(workspaceAudit()).toEqual(audit);
});

it("rolls back the grant and audit if recording the receipt fails", async () => {
  const owner = actor("owner");
  const space = addSpace();
  const before = workspaceAudit();
  app.db.$client.exec(`
    CREATE TEMP TRIGGER fail_space_receipt BEFORE INSERT ON mobile_space_admin_receipts
    BEGIN SELECT RAISE(ABORT, 'fixture failure'); END
  `);
  const request = { method: "PUT", path: ws(space) + "/members", body: { userId: targetId, ...MODIFIED_ROLE } };
  const key = timeOrderedId();
  try {
    expect((await send(owner.access, request, key)).statusCode).toBe(500);
    expect((await owner.browser.get(ws(space) + "/members")).json().members.map(({ userId }: { userId: string }) => userId)).toEqual([owner.id]);
    expect(workspaceAudit()).toEqual(before);
  } finally {
    app.db.$client.exec("DROP TRIGGER fail_space_receipt");
  }
  ok(await send(owner.access, request, key));
});

it("emits the browser access event once for device grants and cascades space deletion", async () => {
  const owner = actor("owner");
  const id = addSpace();
  const page = await owner.browser.createPage(id, "Delete with parent");
  app.liveEvents.flush();
  const events: string[] = [];
  app.liveEvents.connect(targetId, { write: (chunk: string) => void events.push(chunk), end() {} } as unknown as ServerResponse);
  const revalidate = vi.spyOn(app.collab, "revalidateAll");
  try {
    const request = { method: "PUT", path: ws(id) + "/members", body: { userId: targetId, role: "viewer" } };
    const key = timeOrderedId();
    ok(await send(owner.access, request, key));
    app.liveEvents.flush();
    expect(events.join("")).toContain('"type":"access"');
    const before = events.length;
    expect(revalidate).toHaveBeenCalledTimes(1);
    ok(await send(owner.access, request, key));
    app.liveEvents.flush();
    expect(events.length).toBe(before);
    expect(revalidate).toHaveBeenCalledTimes(1);
    ok(await send(owner.access, { method: "DELETE", path: ws(id) }));
    expect((await owner.browser.get("/api/pages/" + page)).statusCode).toBe(404);
  } finally {
    revalidate.mockRestore();
  }
});

it("rechecks the instance guest policy and refuses an administrator write after demotion", async () => {
  const guest = actor("guest");
  const admin = actor("administrator");
  ok(await first.put("/api/admin/settings", { allowGuests: false }));
  try {
    expect((await send(guest.access, { method: "GET", path: "/api/onboarding" })).json().error).toBe("session_revoked");
    expect((await guest.browser.get("/api/onboarding")).statusCode).toBe(401);
  } finally {
    ok(await first.put("/api/admin/settings", { allowGuests: true }));
  }
  setSetupPending();
  app.db.update(users).set({ role: "member" }).where(eq(users.id, admin.id)).run();
  try {
    expect((await send(admin.access, { method: "POST", path: "/api/admin/setup/done" })).json().error).toBe("forbidden");
    expect(getInstanceSettings(app.db).setupPending).toBe(true);
  } finally {
    app.db.update(users).set({ role: "admin" }).where(eq(users.id, admin.id)).run();
  }
});

it("rechecks credentials and ownership after the request passes admission", async () => {
  const who = addUser("transaction actor");
  const { access_token: access } = await signInDevice(anon, who.browser);
  const space = addSpace();
  grant(space, who.id, "owner");
  const rename = { method: "PATCH", path: ws(space), body: { name: "Do not apply" } };
  const transaction = app.db.transaction.bind(app.db);
  const spy = vi.spyOn(app.db, "transaction");
  try {
    spy.mockImplementationOnce((work, config) => {
      app.db.update(users).set({ disabled: true }).where(eq(users.id, who.id)).run();
      return transaction(work, config);
    });
    expect((await send(access, rename)).json().error).toBe("session_revoked");
    app.db.update(users).set({ disabled: false }).where(eq(users.id, who.id)).run();
    spy.mockImplementationOnce((work, config) => {
      app.db.$client.prepare("UPDATE workspace_members SET role = 'editor' WHERE workspace_id = ? AND user_id = ?").run(space, who.id);
      return transaction(work, config);
    });
    expect((await send(access, rename)).json().error).toBe("not_found");
    expect(app.db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, space)).get()).toEqual({ name: "Shared space" });
  } finally {
    spy.mockRestore();
  }
});

it("rolls back a mobile member write if the audit cannot commit", async () => {
  const owner = actor("owner");
  const space = addSpace();
  const before = receiptCount(owner.id);
  app.db.$client.exec(`
    CREATE TEMP TRIGGER fail_workspace_audit BEFORE INSERT ON audit_events WHEN NEW.action = 'workspace.member_set'
    BEGIN SELECT RAISE(ABORT, 'fixture failure'); END
  `);
  const request = { method: "PUT", path: ws(space) + "/members", body: { userId: targetId, role: "editor" } };
  try {
    expect((await send(owner.access, request)).statusCode).toBe(500);
    expect(receiptCount(owner.id)).toBe(before);
    expect((await owner.browser.get(ws(space) + "/members")).json().members.map(({ userId }: { userId: string }) => userId)).toEqual([owner.id]);
  } finally {
    app.db.$client.exec("DROP TRIGGER fail_workspace_audit");
  }
});

it("keeps space administration outside the offline command endpoint", async () => {
  const who = actor("owner");
  const before = receiptCount(who.id);
  const response = await send(who.access, {
    method: "POST",
    path: "/api/mobile/v1/commands",
    body: {
      incarnation,
      commands: [{ id: timeOrderedId(), kind: "space.create", dependsOn: [], name: "Online only" }],
    },
  });
  expect(response.json().error).toBe("invalid_input");
  expect(receiptCount(who.id)).toBe(before);
});

it("uses the same directory lookup for an unknown email and a hidden unverified account", async () => {
  const owner = actor("owner");
  const target = addSpace();
  const hidden = addUser("Unverified hidden user");
  const directoryRead = vi.spyOn(userDirectory, "knownUserIds");
  try {
    const lookup = (email: string) =>
      app.inject({
        url: ws(target) + "/member-lookup?email=" + encodeURIComponent(email),
        remoteAddress: "198.51.100.30",
        headers: bearer(owner.access),
      });
    const unknown = await lookup("unknown@example.test");
    expect(directoryRead).toHaveBeenCalledOnce();
    directoryRead.mockClear();
    const concealed = await lookup(hidden.email);
    expect(directoryRead).toHaveBeenCalledOnce();
    expect(unknown.statusCode).toBe(404);
    expect(concealed.body).toBe(unknown.body);
  } finally {
    directoryRead.mockRestore();
  }
});

it("shares the 20-request IP budget across the two exact-email lookups", async () => {
  const owner = actor("owner");
  const spaceLookup = ws(addSpace()) + "/member-lookup";
  const userLookup = "/api/users/lookup";
  const lookup = (path: string, remoteAddress: string) =>
    app.inject({ url: path + "?email=absent@example.test", remoteAddress, headers: bearer(owner.access) });

  for (const [ip, paths] of [
    ["198.51.100.31", [spaceLookup]],
    ["198.51.100.32", [spaceLookup, userLookup]],
  ] as const) {
    for (let i = 0; i < 20; i++) expect((await lookup(paths[i % paths.length]!, ip)).statusCode).toBe(404);
    for (const route of [spaceLookup, userLookup]) {
      const limited = await lookup(route, ip);
      expect(limited.statusCode, limited.body).toBe(429);
      expect(limited.json().error).toBe("too_many_requests");
      expect(limited.headers["retry-after"]).toBeDefined();
    }
  }
  expect((await lookup(spaceLookup, "198.51.100.33")).statusCode).toBe(404);
});

it("counts device guests refused by user lookup against the shared IP budget", async () => {
  const guest = addUser("lookup budget guest", "guest");
  const { access_token } = await signInDevice(anon, guest.browser);
  const userLookup = "/api/users/lookup?email=target@example.test";
  const remoteAddress = "198.51.100.34";
  const guestLookup = () => app.inject({ url: userLookup, remoteAddress, headers: bearer(access_token) });
  for (let i = 0; i < 20; i++) {
    const forbidden = await guestLookup();
    expect(forbidden.statusCode, forbidden.body).toBe(403);
    expect(forbidden.json().error).toBe("guest_forbidden");
  }
  const limited = await guestLookup();
  expect(limited.statusCode, limited.body).toBe(429);
  expect(limited.json().error).toBe("too_many_requests");
  expect(limited.headers["retry-after"]).toBeDefined();

  const owner = actor("owner");
  const stillLimited = await app.inject({ url: memberLookup(addSpace()), remoteAddress, headers: bearer(owner.access) });
  expect(stillLimited.statusCode, stillLimited.body).toBe(429);
  expect(stillLimited.json().error).toBe("too_many_requests");
});

it("binds a space administration receipt to its route and account", async () => {
  const owner = actor("owner");
  const other = actor("second space");
  const create = { method: "POST", path: "/api/workspaces", body: { name: "Receipt binding" } };
  const key = timeOrderedId();
  const mine = await send(owner.access, create, key);
  ok(mine);
  const reused = await send(owner.access, { method: "POST", path: "/api/onboarding/tour/done" }, key);
  expect(reused.json().error).toBe("idempotency_key_reused");
  const theirs = await send(other.access, create, key);
  ok(theirs);
  expect(theirs.json().workspace.id).not.toBe(mine.json().workspace.id);
});

it("audits device space creation, group grants and deletion, and cleans deleted attachments once", async () => {
  const owner = actor("owner");
  const before = workspaceAudit().length;
  const name = "Audited device space";
  const created = await send(owner.access, { method: "POST", path: "/api/workspaces", body: { name } });
  ok(created);
  const space = created.json().workspace.id as string;
  const page = await owner.browser.createPage(space, "Page with a file");
  const boundary = "nibloft-test-upload";
  const body = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nhello files\r\n--${boundary}--\r\n`,
  );
  const upload = await owner.browser.request("POST", `/api/pages/${page}/attachments`, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
  ok(upload);
  const attachmentId = upload.json().attachment.id as string;
  const store = fileStore(app.config.dataDir);
  expect(await store.size(attachmentId)).toBeGreaterThan(0);
  ok(await send(owner.access, { method: "PUT", path: ws(space) + "/groups", body: { groupId, role: "viewer" } }));

  const cleanup = vi.spyOn(fileAttachments, "cleanOrphanFiles");
  try {
    const remove = { method: "DELETE", path: ws(space) };
    const key = timeOrderedId();
    const deleted = await send(owner.access, remove, key);
    ok(deleted);
    expect(await store.size(attachmentId)).toBeNull();
    expect((await send(owner.access, remove, key)).body).toBe(deleted.body);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(workspaceAudit().slice(before)).toEqual([
      { action: "workspace.created", actor_id: owner.id, target_label: name, details: null },
      { action: "workspace.member_set", actor_id: owner.id, target_label: name, details: '{"group":"Group A","role":"viewer"}' },
      { action: "workspace.deleted", actor_id: owner.id, target_label: name, details: null },
    ]);
  } finally {
    cleanup.mockRestore();
  }
});
