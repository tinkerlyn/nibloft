import { MOBILE_COMMAND_RETENTION_MS, mobileSharingConflictSchema, type PageRole } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { timeOrderedId } from "../src/audit.js";
import { invitations, pageGroupPermissions, pagePermissions, users } from "../src/db/schema.js";
import type { MailSender } from "../src/mail.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { advanceCommandRetention } from "../src/mobile/commands/store.js";
import { MAX_SHARING_RECEIPTS_PER_ACCOUNT, MAX_SHARING_RECEIPTS_PER_SESSION } from "../src/mobile/parity/sharing/write.js";
import { canonicalPayloadHash } from "../src/page-creation.js";
import * as protection from "../src/public-access.js";
import { decryptSecret, secretKey } from "../src/secrets.js";
import { catalogGuest, catalogMember, ok } from "./fixtures/mobile-catalog.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, PATH, signInDevice } from "./mobile-session-helpers.js";
import { formFixture, formSource, pauseAfter, sharingHeaders } from "./mobile-sharing-fixtures.js";

const sender = vi.fn<MailSender>();
let app: FastifyInstance;
let admin: Client;
let anon: Client;

beforeEach(async () => {
  sender.mockReset();
  app = await makeApp(undefined, {}, { mailSender: sender });
  admin = await setupAdmin(app);
  anon = new Client(app);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
});

const device = async (browser = admin) => bearer((await signInDevice(anon, browser)).access_token);
const headers = (auth: Record<string, string>, id?: string) => sharingHeaders(app, auth, id);
const page = async (owner = admin) => owner.createPage(await owner.personalWorkspace(), "Sharing receipts");
const pagePath = (id: string) => `/api/pages/${id}`;
const receipts = () =>
  app.db.$client.prepare("SELECT * FROM mobile_command_receipts WHERE command_id GLOB 'sharing:*'").all() as { outcome: string; payload_hash: string }[];
const auditCount = (action: string, target: string) =>
  app.db.$client.prepare("SELECT count(*) FROM audit_events WHERE action = ? AND target_id = ?").pluck().get(action, target);

function error(response: LightMyRequestResponse, status: number, code: string) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json()).toMatchObject({ error: code, message: expect.any(String) });
}

function conflict(response: LightMyRequestResponse, currentRole: PageRole | null) {
  error(response, 409, "sharing_role_conflict");
  expect(mobileSharingConflictSchema.parse(response.json()).currentRole).toBe(currentRole);
}

async function enableMail() {
  ok(
    await admin.put("/api/admin/mail", { provider: "smtp", from: "nibloft@example.com", smtp: { host: "smtp.example.com", port: 587, security: "starttls" } }),
  );
}

const formPath = "/api/buttons/public-link";

it.each([
  "person grant",
  "person removal",
  "group grant",
  "group removal",
  "existing account by email",
  "guest invitation",
  "invitation withdrawal",
  "page publish",
  "page protection edit",
  "page unpublish",
  "form publish",
  "form protection edit",
  "form unpublish",
] as const)("receipts %s and rejects changed input without another effect", async (operation) => {
  const form = operation.startsWith("form") ? await formFixture(admin) : undefined;
  const pageId = form?.page ?? (await page());
  const path = pagePath(pageId);
  let url: string;
  let method = "PUT";
  let body: object | undefined;
  let changed: object;
  let action: string;
  let auditTarget = pageId;
  if (operation === "person grant" || operation === "person removal" || operation === "existing account by email") {
    const member = await catalogMember(app, admin, "Recipient");
    const userId = await member.id();
    app.db.update(users).set({ emailVerified: true }).where(eq(users.id, userId)).run();
    if (operation === "existing account by email") {
      method = "POST";
      url = path + "/guests";
      body = { email: "recipient@example.com", role: "viewer" };
      changed = { ...body, role: "editor" };
      action = "page.shared";
    } else if (operation === "person grant") {
      url = path + "/shares";
      body = { userId, role: "viewer" };
      changed = { ...body, role: "editor" };
      action = "page.shared";
    } else {
      ok(await admin.put(path + "/shares", { userId, role: "viewer" }));
      method = "DELETE";
      url = path + "/shares/" + userId;
      changed = { expectedRole: "viewer" };
      action = "page.unshared";
    }
  } else if (operation === "group grant" || operation === "group removal") {
    const { group } = ok(await admin.post("/api/admin/groups", { name: "Team readers" }));
    if (operation === "group grant") {
      url = path + "/group-shares";
      body = { groupId: group.id, role: "viewer" };
      changed = { ...body, role: "editor" };
      action = "page.shared";
    } else {
      ok(await admin.put(path + "/group-shares", { groupId: group.id, role: "viewer" }));
      method = "DELETE";
      url = path + "/group-shares/" + group.id;
      changed = { expectedRole: "viewer" };
      action = "page.unshared";
    }
  } else if (operation === "guest invitation") {
    await enableMail();
    method = "POST";
    url = path + "/guests";
    body = { email: "new@example.com", role: "viewer" };
    changed = { ...body, role: "editor" };
    action = "page.guest_invited";
  } else if (operation === "invitation withdrawal") {
    const { invitation } = ok(await admin.post(path + "/guests", { email: "new@example.com", role: "viewer" }));
    method = "DELETE";
    url = path + "/guests/" + invitation.id;
    changed = {};
    action = "user.invitation_revoked";
    auditTarget = invitation.id;
  } else if (form) {
    const source = { pageId, ...formSource };
    url = formPath;
    if (operation !== "form publish") ok(await admin.put(url, { ...source, publish: form.publish }));
    if (operation === "form unpublish") {
      method = "DELETE";
      body = source;
      changed = { ...source, blockId: "different" };
      action = "form.public_link_removed";
    } else {
      body = { ...source, ...(operation === "form publish" && { publish: form.publish }), password: "form-secret" };
      changed = { ...body, password: "other-password" };
      action = operation === "form publish" ? "form.public_link_created" : "form.public_link_changed";
    }
  } else {
    url = path + "/public-link";
    if (operation !== "page publish") ok(await admin.put(url, {}));
    if (operation === "page unpublish") {
      method = "DELETE";
      changed = {};
      action = "page.public_link_removed";
    } else {
      body = { includeSubpages: false, password: "page-secret" };
      changed = { ...body, includeSubpages: true };
      action = operation === "page publish" ? "page.public_link_created" : "page.public_link_changed";
    }
  }

  const auth = await device();
  await app.mailer.idle();
  sender.mockClear();
  const request = (requestHeaders: Record<string, string>, input = body) => anon.request(method, url, input, requestHeaders);
  const retry = headers(auth);
  error(await request(auth), 400, "invalid_input");
  error(await request({ ...retry, "x-nibloft-generation": "0".repeat(32) }), 409, "mobile_generation_changed");
  expect(auditCount(action, auditTarget)).toBe(0);
  expect(receipts()).toHaveLength(0);

  const first = ok(await request(retry));
  expect(ok(await request(retry))).toEqual(first);
  error(await request(retry, changed), 409, "idempotency_key_reused");
  expect(receipts()).toHaveLength(1);
  expect(auditCount(action, auditTarget)).toBe(1);
  if (operation === "guest invitation") {
    expect(first).toMatchObject({ shared: false, emailed: true });
    expect(app.db.select().from(invitations).where(eq(invitations.pageId, pageId)).all()).toMatchObject([{ id: first.invitation.id }]);
    expect(sender).toHaveBeenCalledTimes(1);
    expect(ok(await anon.get("/api/invitations/" + first.url.split("/invite/")[1]))).toMatchObject({ guest: true });
  }
});

it("replays the lost reply after another device changes the grant and stores conflicts in both directions", async () => {
  const path = pagePath(await page());
  const member = await catalogMember(app, admin, "Recipient");
  const userId = await member.id();
  const add = { userId, role: "viewer", expectedRole: null };
  const secondWriter = await catalogMember(app, admin, "Otherwriter");
  ok(await admin.put(path + "/shares", { userId: await secondWriter.id(), role: "full" }));
  const writer1 = await device();
  const writer2 = await device(secondWriter);
  const first = headers(writer1);
  const other = headers(writer2, first["idempotency-key"]);
  const put = (body: object, auth: Record<string, string>) => anon.request("PUT", path + "/shares", body, auth);
  const remove = (expectedRole: unknown, auth = headers(writer2)) => anon.request("DELETE", path + "/shares/" + userId, { expectedRole }, auth);
  const current = () => app.db.select().from(pagePermissions).where(eq(pagePermissions.userId, userId)).get()?.role;

  ok(await put(add, first));
  ok(await put({ userId, role: "editor", expectedRole: "viewer" }, other));
  expect(ok(await put(add, first))).toEqual({ ok: true });
  expect(current()).toBe("editor");
  error(await put({ ...add, expectedRole: "editor" }, first), 409, "idempotency_key_reused");

  const staleAdd = headers(writer1);
  conflict(await put(add, staleAdd), "editor");
  error(await put({ ...add, expectedRole: "editor" }, staleAdd), 409, "idempotency_key_reused");
  conflict(await remove("viewer"), "editor");
  error(await remove("owner"), 400, "invalid_input");
  ok(await remove("editor"));
  conflict(await put(add, staleAdd), "editor");
  conflict(await remove("editor"), null);
  conflict(await put({ ...add, expectedRole: "editor" }, headers(writer1)), null);
  expect(current()).toBeUndefined();
  expect(auditCount("page.shared", path.split("/").at(-1)!)).toBe(3);
  expect(auditCount("page.unshared", path.split("/").at(-1)!)).toBe(1);
});

it("lets only one of two simultaneous device writes claim an absent grant", async () => {
  const id = await page();
  const path = pagePath(id) + "/shares";
  const member = await catalogMember(app, admin, "Recipient");
  const userId = await member.id();
  const writers = [headers(await device()), headers(await device())];
  const responses = await Promise.all(
    writers.map((auth, index) => anon.request("PUT", path, { userId, role: index ? "editor" : "viewer", expectedRole: null }, auth)),
  );
  const current = app.db.select().from(pagePermissions).where(eq(pagePermissions.userId, userId)).get()!.role;
  expect(responses.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
  conflict(
    responses.find(({ statusCode }) => statusCode === 409)!,
    current,
  );
  expect(auditCount("page.shared", id)).toBe(1);
});

it("ignores mismatching expected roles on browser person and group writes", async () => {
  const pageId = await page();
  const path = pagePath(pageId);
  const userId = await (await catalogMember(app, admin, "Recipient")).id();
  const { group } = ok(await admin.post("/api/admin/groups", { name: "Team readers" }));
  const currentPerson = () => app.db.select().from(pagePermissions).where(eq(pagePermissions.userId, userId)).get();
  const currentGroup = () => app.db.select().from(pageGroupPermissions).where(eq(pageGroupPermissions.groupId, group.id)).get();
  const stale = { role: "editor", expectedRole: "viewer" };

  expect(ok(await admin.put(path + "/shares", { userId, ...stale }))).toEqual({ ok: true });
  expect(currentPerson()?.role).toBe("editor");
  expect(ok(await admin.put(path + "/group-shares", { groupId: group.id, ...stale }))).toEqual({ ok: true });
  expect(currentGroup()?.role).toBe("editor");
  expect(ok(await admin.request("DELETE", path + "/shares/" + userId, { expectedRole: "viewer" }))).toEqual({ ok: true });
  expect(currentPerson()).toBeUndefined();
  expect(receipts()).toHaveLength(0);
});

it.each([
  { route: "shares", recipientField: "userId", missing: "user_not_found" },
  { route: "group-shares", recipientField: "groupId", missing: "group_not_found" },
])("returns a missing recipient for $route before comparing expected roles", async ({ route, recipientField, missing }) => {
  const path = pagePath(await page()) + "/" + route;
  const auth = await device();
  const body = { [recipientField]: "missing-recipient", role: "editor" };
  for (const expectedRole of ["viewer", null]) {
    error(await anon.request("PUT", path, { ...body, expectedRole }, headers(auth)), 404, missing);
  }
  expect(receipts()).toHaveLength(0);
});

it("compares direct group roles and distinguishes inherited access from a direct grant", async () => {
  const parent = await page();
  const child = await admin.createPage(await admin.personalWorkspace(), "Child", parent);
  const { group } = ok(await admin.post("/api/admin/groups", { name: "Team readers" }));
  ok(await admin.put(pagePath(parent) + "/group-shares", { groupId: group.id, role: "editor" }));
  const auth = await device();
  const path = pagePath(child) + "/group-shares";
  const put = (expectedRole: PageRole | null) => anon.request("PUT", path, { groupId: group.id, role: "viewer", expectedRole }, headers(auth));
  const remove = (expectedRole: PageRole) => anon.request("DELETE", path + "/" + group.id, { expectedRole }, headers(auth));

  ok(await put(null));
  conflict(await put(null), "viewer");
  conflict(await remove("editor"), "viewer");
  ok(await remove("viewer"));
  conflict(await put("viewer"), null);
  conflict(await remove("viewer"), null);
  expect(app.db.select().from(pageGroupPermissions).all()).toMatchObject([{ pageId: parent, role: "editor" }]);
  expect(auditCount("page.shared", child)).toBe(1);
  expect(auditCount("page.unshared", child)).toBe(1);
});

it("checks the expected direct role when inviting a verified account by email", async () => {
  const pageId = await page();
  const path = pagePath(pageId);
  const member = await catalogMember(app, admin, "Recipient");
  const userId = await member.id();
  app.db.update(users).set({ emailVerified: true }).where(eq(users.id, userId)).run();
  const auth = await device();
  const invite = (expectedRole: PageRole | null, email = "recipient@example.com") =>
    anon.post(path + "/guests", { email, role: "editor", expectedRole }, headers(auth));
  ok(await admin.put(path + "/shares", { userId, role: "viewer" }));
  conflict(await invite(null), "viewer");
  ok(await admin.delete(path + "/shares/" + userId));
  conflict(await invite("viewer"), null);
  conflict(await invite("viewer", "no-account@example.com"), null);
  expect(ok(await invite(null))).toEqual({ shared: true });
  expect(app.db.select().from(invitations).where(eq(invitations.pageId, pageId)).all()).toEqual([]);
  expect(auditCount("page.shared", pageId)).toBe(2);
});

it("binds keys to the method, route and bound page or recipient", async () => {
  const path = pagePath(await page());
  const other = pagePath(await page());
  const auth = headers(await device());
  ok(await anon.request("PUT", path + "/public-link", {}, auth));
  error(await anon.request("PUT", other + "/public-link", {}, auth), 409, "idempotency_key_reused");
  error(await anon.request("DELETE", path + "/public-link", {}, auth), 409, "idempotency_key_reused");
  error(await anon.request("DELETE", path + "/shares/recipient", {}, auth), 409, "idempotency_key_reused");
  const removal = headers(auth);
  ok(await anon.request("DELETE", path + "/shares/recipient", undefined, removal));
  error(await anon.request("DELETE", path + "/shares/another-recipient", undefined, removal), 409, "idempotency_key_reused");
});

it("requires both well-formed headers and gives stale generation precedence over a prior reply", async () => {
  const path = pagePath(await page()) + "/public-link";
  const auth = await device();
  const send = (requestHeaders: Record<string, string>) => anon.request("PUT", path, {}, requestHeaders);
  const receipt = headers(auth);
  error(await send({ ...auth, "idempotency-key": receipt["idempotency-key"]! }), 400, "invalid_input");
  error(await send({ ...auth, "x-nibloft-generation": receipt["x-nibloft-generation"]! }), 400, "invalid_input");
  error(await send({ ...receipt, "idempotency-key": "not-a-uuid" }), 400, "invalid_input");
  error(await send({ ...receipt, "idempotency-key": receipt["idempotency-key"]!.toUpperCase() }), 400, "invalid_input");
  error(await send({ ...receipt, "x-nibloft-generation": "not-a-generation" }), 400, "invalid_input");
  ok(await send(receipt));
  app.db.$client.prepare("UPDATE sync_instance SET incarnation = ? WHERE id = 1").run("1".repeat(32));
  error(await send(receipt), 409, "mobile_generation_changed");
  ok(await send(headers(auth, receipt["idempotency-key"])));
  expect(receipts()).toHaveLength(2);
});

it("rejects a valid version 4 UUID with an otherwise admissible key timestamp", async () => {
  const path = pagePath(await page()) + "/public-link";
  const key = timeOrderedId();
  const v4 = key.slice(0, 14) + "4" + key.slice(15);
  error(await anon.request("PUT", path, {}, headers(await device(), v4)), 400, "invalid_input");
  expect(receipts()).toHaveLength(0);
});

it("returns a typed 400 for a body nested too deeply to fingerprint", async () => {
  const path = pagePath(await page()) + "/public-link";
  const deep = '{"extra":' + "[".repeat(16_000) + "0" + "]".repeat(16_000) + "}";
  const auth = headers(await device());
  error(await anon.request("PUT", path, deep, { ...auth, "content-type": "application/json" }), 400, "invalid_input");
  expect(receipts()).toHaveLength(0);
});

it("checks the generation again after hashing and replays without hashing a second time", async () => {
  const pageId = await page();
  const path = pagePath(pageId) + "/public-link";
  const auth = await device();
  const stage = pauseAfter(protection.protectionUpdate);
  const update = vi.spyOn(protection, "protectionUpdate").mockImplementationOnce(stage.run);
  const body = { password: "secret-before-restore" };
  const old = anon.request("PUT", path, body, headers(auth));
  await stage.started;
  try {
    app.db.$client.prepare("UPDATE sync_instance SET incarnation = ? WHERE id = 1").run("1".repeat(32));
  } finally {
    stage.resume();
  }
  error(await old, 409, "mobile_generation_changed");
  expect(receipts()).toHaveLength(0);
  const current = headers(auth);
  const first = ok(await anon.request("PUT", path, body, current));
  expect(ok(await anon.request("PUT", path, body, current))).toEqual(first);
  expect(update).toHaveBeenCalledTimes(2);
  expect(auditCount("page.public_link_created", pageId)).toBe(1);
});

it("replays form publication without hashing the password a second time", async () => {
  const fixture = await formFixture(admin);
  const auth = headers(await device());
  const update = vi.spyOn(protection, "protectionUpdate");
  const body = { pageId: fixture.page, ...formSource, publish: fixture.publish, password: "form-secret" };
  const send = () => anon.request("PUT", formPath, body, auth);
  const result = ok(await send());
  expect(ok(await send())).toEqual(result);
  expect(update).toHaveBeenCalledTimes(1);
});

it.each(["changed APP_SECRET", "damaged ciphertext", "damaged format", "damaged fingerprint"] as const)(
  "expires a receipt with %s without applying again",
  async (damage) => {
    const pageId = await page();
    const path = pagePath(pageId) + "/public-link";
    const auth = await device();
    const key = headers(auth);
    const body = { includeSubpages: true };
    const send = (requestHeaders = key) => anon.request("PUT", path, body, requestHeaders);
    ok(await send());
    ok(await admin.put(path, { includeSubpages: false }));
    if (damage === "changed APP_SECRET") app.config.appSecret = "rotated-test-secret-0123456789";
    if (damage === "damaged ciphertext") {
      app.db.$client.prepare("UPDATE mobile_command_receipts SET outcome = ?").run(JSON.stringify("enc:v1:bad"));
    }
    if (damage === "damaged format") {
      const stored = JSON.parse(receipts()[0]!.outcome) as string;
      app.db.$client.prepare("UPDATE mobile_command_receipts SET outcome = ?").run(JSON.stringify(stored.replace("enc:v1:", "enc:v2:")));
    }
    if (damage === "damaged fingerprint") {
      app.db.$client.prepare("UPDATE mobile_command_receipts SET payload_hash = ?").run("0".repeat(64));
    }
    const expired = await send(headers(auth, keyAt(Date.now() - MOBILE_COMMAND_RETENTION_MS - 1000)));
    error(expired, 409, "expired");
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await send();
      error(response, 409, "expired");
      expect(response.json()).toEqual(expired.json());
    }
    expect(ok(await admin.get(path)).link.includeSubpages).toBe(false);
    expect(auditCount("page.public_link_changed", pageId)).toBe(1);
    expect(receipts()).toHaveLength(1);
  },
);

it("coalesces overlapping invitation replies, with one mail attempt and no clear secret or recipient in the receipt", async () => {
  const pageId = await page();
  const path = pagePath(pageId) + "/guests";
  const auth = headers(await device());
  await enableMail();
  const stage = pauseAfter<Parameters<MailSender>[0], void>(async () => {});
  sender.mockImplementationOnce(stage.run);
  const body = { email: "private-recipient@example.com", role: "viewer" };
  const send = () => anon.post(path, body, auth);
  const first = send();
  await stage.started;
  const replay = send();
  try {
    error(await anon.post(path, { ...body, role: "editor" }, auth), 409, "idempotency_key_reused");
    expect(sender).toHaveBeenCalledTimes(1);
  } finally {
    stage.resume();
  }
  const result = ok(await first);
  expect(result.emailed).toBe(true);
  expect(ok(await replay)).toEqual(result);
  expect(ok(await send())).toEqual(result);
  expect(auditCount("page.guest_invited", pageId)).toBe(1);
  const [stored] = receipts();
  expect(stored?.outcome).not.toContain(result.url.split("/invite/")[1]);
  expect(stored?.outcome).not.toContain(body.email);
  expect(stored?.payload_hash).not.toBe(canonicalPayloadHash({ method: "POST", route: "/api/pages/:id/guests", params: { id: pageId }, query: {}, body }));
  const decoded = decryptSecret(secretKey(app.config.appSecret, "mobile-sharing-receipt"), JSON.parse(stored!.outcome))!;
  expect(decoded).not.toContain(body.email);
  expect(decoded).not.toContain(sender.mock.calls[0]![0].text);
  expect(decoded).not.toContain(sender.mock.calls[0]![0].html);
  expect(decoded).toContain(result.invitation.id);
});

it("replays a failed mail attempt and leaves the original invitation usable", async () => {
  const path = pagePath(await page()) + "/guests";
  const auth = headers(await device());
  await enableMail();
  sender.mockRejectedValueOnce(new Error("Fixture delivery failure"));
  const send = () => anon.post(path, { email: "waiting@example.com", role: "viewer" }, auth);
  const result = ok(await send());
  expect(result.emailed).toBe(false);
  expect(ok(await send())).toEqual(result);
  expect(sender).toHaveBeenCalledTimes(1);
  expect(ok(await anon.get("/api/invitations/" + result.url.split("/invite/")[1]))).toMatchObject({ guest: true });
});

it("rechecks page permission and guest settings before replaying sensitive replies", async () => {
  const id = await page();
  const path = pagePath(id);
  const member = await catalogMember(app, admin, "Publisher");
  const userId = await member.id();
  ok(await admin.put(path + "/shares", { userId, role: "full" }));
  const auth = await device(member);
  const linkHeaders = headers(auth);
  const invitationHeaders = headers(auth);
  const link = () => anon.request("PUT", path + "/public-link", { password: "private-link-password" }, linkHeaders);
  const invite = () => anon.post(path + "/guests", { email: "private-invite@example.com", role: "viewer" }, invitationHeaders);
  ok(await link());
  ok(await invite());
  ok(await admin.put("/api/admin/settings", { allowGuests: false }));
  error(await invite(), 403, "guests_off");
  ok(await admin.put("/api/admin/settings", { allowGuests: true }));
  ok(await admin.put(path + "/shares", { userId, role: "editor" }));
  error(await link(), 404, "not_found");
  error(await invite(), 404, "not_found");
});

it("rolls back the invitation and audit if inserting the receipt fails", async () => {
  const id = await page();
  const path = pagePath(id) + "/guests";
  const auth = headers(await device());
  await enableMail();
  const send = () => anon.post(path, { email: "pending@example.com", role: "viewer" }, auth);
  app.db.$client.exec(`
    CREATE TEMP TRIGGER fail_sharing_receipt BEFORE INSERT ON mobile_command_receipts
    WHEN NEW.command_id GLOB 'sharing:*' BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END;
  `);
  error(await send(), 500, "internal");
  expect(app.db.select().from(invitations).where(eq(invitations.pageId, id)).all()).toEqual([]);
  expect(auditCount("page.guest_invited", id)).toBe(0);
  expect(sender).not.toHaveBeenCalled();
  app.db.$client.exec("DROP TRIGGER fail_sharing_receipt");
  expect(ok(await send()).emailed).toBe(true);
  expect(sender).toHaveBeenCalledTimes(1);
});

it("refuses revoked devices and cascades only the deleted account's receipts", async () => {
  const member = await catalogMember(app, admin, "Publisher");
  const memberAuth = await device(member);
  const pageId = await page(member);
  const path = pagePath(pageId) + "/public-link";
  const auth = headers(memberAuth);
  const send = () => anon.request("PUT", path, {}, auth);
  ok(await send());
  ok(await anon.request("PUT", pagePath(await page()) + "/public-link", {}, headers(await device())));
  const { session } = ok(await anon.request("GET", PATH + "/current", undefined, memberAuth));
  expect((await anon.request("DELETE", PATH + "/" + session.id, undefined, memberAuth)).statusCode).toBe(204);
  error(await send(), 401, "session_revoked");
  ok(await member.request("DELETE", "/api/auth/me", { password: "catalog-password" }));
  expect(receipts()).toHaveLength(1);
  error(await send(), 401, "session_revoked");
});

it("does not restore a receipt deleted while invitation mail was in flight", async () => {
  const senderAccount = await catalogMember(app, admin, "Publisher");
  const auth = headers(await device(senderAccount));
  const path = pagePath(await page(senderAccount)) + "/guests";
  await enableMail();
  const stage = pauseAfter<Parameters<MailSender>[0], void>(async () => {});
  sender.mockImplementationOnce(stage.run);
  const delivery = anon.post(path, { email: "pending@example.com", role: "viewer" }, auth);
  await stage.started;
  try {
    expect(receipts()).toHaveLength(1);
    ok(await senderAccount.request("DELETE", "/api/auth/me", { password: "catalog-password" }));
    expect(receipts()).toHaveLength(0);
  } finally {
    stage.resume();
  }
  expect(ok(await delivery).emailed).toBe(true);
  expect(receipts()).toHaveLength(0);
});

function keyAt(timestamp: number) {
  const time = timestamp.toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-${timeOrderedId().slice(14)}`;
}

function seedSharingReceipts(userId: string, sessionId: string, count: number, issuedAt: number) {
  const sqlite = app.db.$client;
  const incarnation = mobileGeneration(app.db);
  const insert = sqlite.prepare("INSERT INTO mobile_command_receipts VALUES (?, ?, ?, ?, ?, ?, ?)");
  sqlite.transaction(() => {
    for (let i = 0; i < count; i++) {
      insert.run(userId, sessionId, incarnation, "sharing:" + keyAt(issuedAt), "fixture", issuedAt, '"fixture"');
    }
  })();
}

it("caps each session independently and frees its receipts on revocation", async () => {
  const path = pagePath(await page()) + "/public-link";
  const first = await device();
  const second = await device();
  const saved = headers(first);
  const send = (auth: Record<string, string>) => anon.request("PUT", path, {}, auth);
  const result = ok(await send(saved));
  const { session } = ok(await anon.request("GET", PATH + "/current", undefined, first));
  const nearlyExpired = Date.now() - MOBILE_COMMAND_RETENTION_MS + 60_000;
  seedSharingReceipts(await admin.id(), session.id, MAX_SHARING_RECEIPTS_PER_SESSION - 1, nearlyExpired);

  const blocked = await send(headers(first));
  error(blocked, 429, "too_many_requests");
  expect(+blocked.headers["retry-after"]!).toBeGreaterThan(0);
  expect(+blocked.headers["retry-after"]!).toBeLessThanOrEqual(60);
  expect(ok(await send(saved))).toEqual(result);
  const secondKey = headers(second, saved["idempotency-key"]);
  const secondResult = ok(await send(secondKey));
  expect(receipts()).toHaveLength(MAX_SHARING_RECEIPTS_PER_SESSION + 1);

  expect((await anon.request("DELETE", PATH + "/" + session.id, undefined, first)).statusCode).toBe(204);
  error(await send(saved), 401, "session_revoked");
  expect(receipts()).toHaveLength(1);
  expect(ok(await send(secondKey))).toEqual(secondResult);
});

it("bounds sharing receipts by age and account across sessions without evicting valid keys", async () => {
  const pageId = await page();
  const path = pagePath(pageId) + "/public-link";
  const auth = await device();
  const saved = headers(auth);
  const send = (auth: Record<string, string>) => anon.request("PUT", path, {}, auth);
  const before = Date.now();
  error(await send(headers(auth, keyAt(before - MOBILE_COMMAND_RETENTION_MS - 1000))), 409, "expired");
  error(await send(headers(auth, keyAt(before + 6 * 60_000))), 400, "clock_skew");
  const result = ok(await send(saved));
  const ownerId = await admin.id();
  const { session } = ok(await anon.request("GET", PATH + "/current", undefined, auth));
  const nearlyExpired = before - MOBILE_COMMAND_RETENTION_MS + 60_000;
  for (let receiptsToSeed = MAX_SHARING_RECEIPTS_PER_ACCOUNT - 2; receiptsToSeed > 0; receiptsToSeed -= MAX_SHARING_RECEIPTS_PER_SESSION) {
    const { session: other } = ok(await anon.request("GET", PATH + "/current", undefined, await device()));
    seedSharingReceipts(ownerId, other.id, Math.min(MAX_SHARING_RECEIPTS_PER_SESSION, receiptsToSeed), nearlyExpired);
  }
  app.db.$client
    .prepare("INSERT INTO mobile_command_receipts VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(ownerId, session.id, mobileGeneration(app.db), timeOrderedId(), "unrelated-command", before, '"fixture"');
  ok(await send(headers(auth)));
  const blocked = await send(headers(auth));
  error(blocked, 429, "too_many_requests");
  expect(+blocked.headers["retry-after"]!).toBeGreaterThan(0);
  expect(+blocked.headers["retry-after"]!).toBeLessThanOrEqual(60);
  expect(receipts()).toHaveLength(MAX_SHARING_RECEIPTS_PER_ACCOUNT);
  expect(ok(await send(saved))).toEqual(result);

  app.db.transaction((tx) => advanceCommandRetention(tx, before + 61_000), { behavior: "immediate" });
  expect(receipts()).toHaveLength(2);
  error(await send(headers(auth, keyAt(nearlyExpired))), 409, "expired");
  ok(await send(headers(auth)));
  expect(receipts()).toHaveLength(3);
});

it("looks up one exact verified active email for members and administrators, with guests on and off", async () => {
  const pageId = await page();
  const member = await catalogMember(app, admin, "Member");
  const recipient = await catalogMember(app, admin, "Target");
  const guest = await catalogGuest(app, admin, pageId);
  const targetId = await recipient.id();
  const ownerAuth = await device();
  const memberAuth = await device(member);
  const guestAuth = await device(guest);
  const lookup = (query: string, auth: Record<string, string>) => anon.request("GET", "/api/users/lookup" + query, undefined, auth);
  const email = "?email=Target%40Example.com";
  const expected = { user: { id: targetId, name: "Target", email: "target@example.com", avatarUrl: null } };

  app.db.update(users).set({ emailVerified: false }).where(eq(users.id, targetId)).run();
  error(await lookup(email, ownerAuth), 404, "unknown_person");
  app.db.update(users).set({ emailVerified: true, disabled: true }).where(eq(users.id, targetId)).run();
  error(await lookup(email, memberAuth), 404, "unknown_person");
  app.db.update(users).set({ disabled: false }).where(eq(users.id, targetId)).run();
  error(await lookup(email, guestAuth), 403, "guest_forbidden");
  for (const allowGuests of [true, false]) {
    ok(await admin.put("/api/admin/settings", { allowGuests }));
    expect(ok(await lookup(email, ownerAuth))).toEqual(expected);
    expect(ok(await lookup("?email=%20Target%40Example.com%20", memberAuth))).toEqual(expected);
  }
  error(await lookup(email, guestAuth), 401, "session_revoked");
  error(await lookup("?email=Target", ownerAuth), 404, "unknown_person");
  error(await lookup("?email=%25%40example.com", ownerAuth), 404, "unknown_person");
  error(await lookup("", ownerAuth), 404, "unknown_person");
  error(await lookup(email + "&email=other@example.com", ownerAuth), 400, "invalid_input");
  error(await lookup("?email=" + "a".repeat(255), ownerAuth), 400, "invalid_input");
  error(await lookup(email, {}), 401, "unauthorized");
  error(await anon.request("GET", "/api/users", undefined, ownerAuth), 403, "mobile_route_not_allowed");
  expect((await anon.request("HEAD", "/api/users/lookup" + email, undefined, ownerAuth)).statusCode).toBe(403);

  const path = pagePath(pageId);
  error(await anon.post(path + "/guests", { email: "target@example.com", role: "viewer" }, headers(ownerAuth)), 403, "guests_off");
  ok(await anon.request("PUT", path + "/shares", { userId: expected.user.id, role: "viewer", expectedRole: null }, headers(ownerAuth)));
  expect(app.db.select().from(pagePermissions).where(eq(pagePermissions.userId, targetId)).get()?.role).toBe("viewer");
});

it("shares the browser lookup IP budget across devices and returns a typed 429", async () => {
  const first = await device();
  const second = await device();
  const url = "/api/users/lookup?email=missing@example.com";
  for (let i = 0; i < 10; i++) {
    error(await admin.get(url), 404, "unknown_person");
    error(await anon.request("GET", url, undefined, first), 404, "unknown_person");
  }
  const blocked = await anon.request("GET", url, undefined, second);
  error(blocked, 429, "too_many_requests");
  expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
  error(await admin.get(url), 429, "request_error");
});
