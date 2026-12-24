import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as passwords from "../src/auth/password.js";
import { auditEvents, invitations, pagePermissions, publicForms, publicLinks, users } from "../src/db/schema.js";
import type { MailSender } from "../src/mail.js";
import * as protection from "../src/public-access.js";
import { advanceCatalogDigestWindow, pull, snapshot, ordered } from "./fixtures/mobile-changes.js";
import { catalogGuest, catalogMember, ok } from "./fixtures/mobile-catalog.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, PATH, signInDevice } from "./mobile-session-helpers.js";
import { formFixture, formSource, pauseAfter, sharingHeaders } from "./mobile-sharing-fixtures.js";
import { admittedSharing } from "./mobile-sharing-inventory.js";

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
const writeHeaders = (auth: Record<string, string>) => sharingHeaders(app, auth);
const pagePath = (page: string) => `/api/pages/${page}`;
const newPage = async (title: string, parent?: string) => admin.createPage(await admin.personalWorkspace(), title, parent);

function expectError(response: LightMyRequestResponse, status: number, error: string) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json()).toMatchObject({ error, message: expect.any(String) });
}

async function samePublicAnswer(method: string, path: string, credential: Record<string, string>, body?: object, headers = {}) {
  const anonymous = await anon.request(method, path, body, headers);
  const withDevice = await anon.request(method, path, body, { ...headers, ...credential });
  expect(withDevice.statusCode).toBe(anonymous.statusCode);
  expect(withDevice.body).toBe(anonymous.body);
  expect(withDevice.headers["cache-control"]).toBe(anonymous.headers["cache-control"]);
  return withDevice;
}

it("keeps the public page password, expiry, link scope and origin checks independent of device credentials", async () => {
  const page = await newPage("Published page");
  const child = await newPage("Child", page);
  const outsider = await catalogMember(app, admin, "Outsider");
  const owner = await device();
  const visitor = await device(outsider);
  const linkPath = pagePath(page) + "/public-link";
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const password = "only-the-visitor-knows";
  const { link } = ok(await anon.request("PUT", linkPath, { password, expiresAt, includeSubpages: false }, writeHeaders(owner)));
  expect(link).toEqual({
    token: expect.any(String),
    url: `http://localhost:3000/p/${link.token}`,
    wholeDatabases: false,
    databases: [],
    includeSubpages: false,
    hasPassword: true,
    expiresAt,
    expired: false,
  });
  expect(ok(await anon.request("GET", linkPath, undefined, owner))).toEqual({ link });
  const published = `/api/public/${link.token}`;
  expectError(await samePublicAnswer("GET", published, owner), 401, "password_required");
  expectError(await samePublicAnswer("GET", published, bearer("nm_at_invalid")), 401, "password_required");
  const lockedHead = await samePublicAnswer("HEAD", published, visitor);
  expect(lockedHead.statusCode).toBe(401);
  expectError(await samePublicAnswer("POST", published + "/unlock", owner, { password: "wrong-password" }), 403, "bad_password");
  expectError(await samePublicAnswer("POST", published + "/unlock", owner, { password }, { origin: "https://other.example" }), 403, "bad_origin");

  const unlock = await samePublicAnswer("POST", published + "/unlock", visitor, { password });
  const cookie = unlock.cookies.find((item) => item.name === "nibloft_unlock")!;
  expect(cookie).toMatchObject({ path: published, httpOnly: true });
  const unlocked = { cookie: `${cookie.name}=${cookie.value}` };
  expect(ok(await samePublicAnswer("GET", published, visitor, undefined, unlocked)).root.title).toBe("Published page");
  expectError(await samePublicAnswer("GET", published + "/pages/" + child, owner, undefined, unlocked), 404, "not_found");
  expectError(await anon.request("GET", pagePath(page) + "/shares", undefined, { ...visitor, cookie: admin.cookie }), 404, "not_found");

  const past = new Date(Date.now() - 1000).toISOString();
  expect(ok(await anon.request("PUT", linkPath, { expiresAt: past }, writeHeaders(owner))).link).toMatchObject({
    token: link.token,
    expired: true,
    hasPassword: true,
  });
  expectError(await samePublicAnswer("GET", published, owner, undefined, unlocked), 410, "link_expired");
  expect(ok(await anon.request("PUT", linkPath, { password: null, expiresAt: null }, writeHeaders(owner))).link).toMatchObject({
    token: link.token,
    expiresAt: null,
    hasPassword: false,
  });
  expect((await samePublicAnswer("GET", published, visitor)).statusCode).toBe(200);
  expect(ok(await anon.request("DELETE", linkPath, undefined, writeHeaders(owner)))).toEqual({ ok: true });
  expectError(await samePublicAnswer("GET", published, visitor), 404, "not_found");
  expect(ok(await anon.request("GET", linkPath, undefined, owner))).toEqual({ link: null });
  const audit = app.db.select().from(auditEvents).where(eq(auditEvents.targetId, page)).all();
  expect(audit.filter((event) => event.action.startsWith("page.public_link_")).map(({ action }) => action)).toEqual([
    "page.public_link_created",
    "page.public_link_changed",
    "page.public_link_changed",
    "page.public_link_removed",
  ]);
  expect(JSON.stringify(audit)).not.toContain(password);
  expect(JSON.stringify(audit)).not.toContain(link.token);
});

it("uses the reviewed public form and its author for anonymous and device-bearing submissions", async () => {
  const { page, publish, databaseId } = await formFixture(admin);
  const editor = await catalogMember(app, admin, "Editor");
  const editorId = await editor.id();
  ok(await admin.put(pagePath(page) + "/shares", { userId: editorId, role: "editor" }));
  const owner = await device();
  const other = await device(editor);
  const management = "/api/buttons/public-link";
  const source = { pageId: page, ...formSource };
  const password = "form-password";
  expectError(await anon.request("PUT", management, source, writeHeaders(owner)), 409, "form_review_required");
  expectError(await anon.request("PUT", management, { ...source, publish }, writeHeaders(other)), 404, "not_found");
  const { link } = ok(await anon.request("PUT", management, { ...source, publish, password }, writeHeaders(owner)));
  expect(link).toEqual({
    token: expect.any(String),
    url: `http://localhost:3000/f/${link.token}`,
    hasPassword: true,
    expiresAt: null,
    expired: false,
    stale: false,
    canRepublish: true,
  });
  const settings = `${management}?pageId=${page}&blockId=${formSource.blockId}`;
  expect(ok(await anon.request("GET", settings, undefined, other)).link).toEqual({ ...link, canRepublish: false });
  expectError(await anon.request("PUT", management, { ...source, publish }, writeHeaders(other)), 403, "forbidden");

  const url = `/api/forms/${link.token}`;
  expectError(await samePublicAnswer("GET", url, owner), 401, "password_required");
  const submitted = { now: "2026-12-10T10:00", form: { answer: "Test suggestion" } };
  expectError(await samePublicAnswer("POST", url, owner, submitted), 401, "password_required");
  const unlocked = await samePublicAnswer("POST", url + "/unlock", other, { password });
  const cookie = unlocked.cookies.find((item) => item.name === "nibloft_unlock")!;
  const headers = { cookie: `${cookie.name}=${cookie.value}` };
  const { revision } = ok(await samePublicAnswer("GET", url, other, undefined, headers));
  expectError(await samePublicAnswer("POST", url, other, submitted, headers), 409, "form_changed");
  expect(ok(await samePublicAnswer("POST", url, other, { ...submitted, revision }, headers))).toEqual({ ok: true });
  const { rows } = ok(await admin.post(`/api/databases/${databaseId}/query`, {}));
  expect(rows).toHaveLength(2);
  const adminId = await admin.id();
  for (const row of rows) expect(row).toMatchObject({ title: "Test suggestion", createdBy: adminId });
  expect(
    ok(await anon.request("PUT", management, { ...source, password: null, expiresAt: "2000-01-01T00:00:00.000Z" }, writeHeaders(other))).link,
  ).toMatchObject({
    hasPassword: false,
    expired: true,
  });
  expectError(await samePublicAnswer("POST", url, other, { ...submitted, revision }), 410, "link_expired");
  expect(ok(await anon.request("DELETE", management, source, writeHeaders(other)))).toEqual({ ok: true });
  expectError(await samePublicAnswer("GET", url, other), 404, "not_found");
});

it("sends and withdraws a page invitation with the web mailer, page binding and audit events", async () => {
  ok(
    await admin.put("/api/admin/mail", {
      provider: "smtp",
      from: "nibloft@example.com",
      smtp: { host: "smtp.example.com", port: 587, security: "starttls" },
    }),
  );
  const page = await newPage("Guest page");
  const otherPage = await newPage("Other page");
  const auth = await device();
  sender.mockClear();
  const routes = pagePath(page);
  const invited = ok(await anon.post(routes + "/guests", { email: "new@example.com", role: "commenter" }, writeHeaders(auth)));
  expect(invited).toEqual({
    shared: false,
    invitation: { id: expect.any(String), email: "new@example.com", role: "commenter", expiresAt: expect.any(String) },
    url: expect.stringMatching(/^http:\/\/localhost:3000\/invite\//),
    emailed: true,
  });
  const invitationPath = "/api/invitations/" + invited.url.split("/invite/")[1];
  expect(ok(await anon.get(invitationPath))).toMatchObject({ guest: true, pageTitle: "Guest page" });
  expectError(await anon.request("GET", invitationPath, undefined, auth), 403, "mobile_route_not_allowed");
  const invitations = sender.mock.calls.map(([mail]) => mail).filter((mail) => mail.to === "new@example.com");
  expect(invitations).toHaveLength(1);
  expect(ok(await anon.request("GET", routes + "/shares", undefined, auth)).pendingGuests).toEqual([invited.invitation]);
  const wrongPage = pagePath(otherPage) + "/guests/" + invited.invitation.id;
  expect(ok(await anon.request("DELETE", wrongPage, undefined, writeHeaders(auth)))).toEqual({ ok: true });
  expect((await anon.get(invitationPath)).statusCode).toBe(200);
  const withdrawal = routes + "/guests/" + invited.invitation.id;
  expect(ok(await anon.request("DELETE", withdrawal, undefined, writeHeaders(auth)))).toEqual({ ok: true });
  expectError(await anon.get(invitationPath), 404, "invalid_invitation");
  expect(ok(await anon.request("GET", routes + "/shares", undefined, auth)).pendingGuests).toEqual([]);
  const audit = app.db.select().from(auditEvents).all();
  expect(audit.filter((event) => event.targetId === page && event.action === "page.guest_invited")).toHaveLength(1);
  expect(audit.filter((event) => event.targetId === invited.invitation.id && event.action === "user.invitation_revoked")).toHaveLength(1);
  expect(JSON.stringify(audit)).not.toContain(invited.url);
});

const invitee = { email: "late@example.com", name: "Late", password: "catalog-password" };

it.each(["member", "administrator", "owner"] as const)("redeems a guest invitation from a %s who still has full page access", async (role) => {
  const owner = await catalogMember(app, admin, "Pageowner");
  const page = await owner.createPage(await owner.personalWorkspace(), "Invitation");
  const inviter = role === "owner" ? owner : role === "administrator" ? admin : await catalogMember(app, admin, "Inviter");
  const inviterId = await inviter.id();
  if (role !== "owner") ok(await owner.put(pagePath(page) + "/shares", { userId: inviterId, role: "full" }));
  const invite = ok(await anon.post(pagePath(page) + "/guests", { email: invitee.email, role: "editor" }, writeHeaders(await device(inviter))));
  const path = "/api/invitations/" + invite.url.split("/invite/")[1];
  const guest = new Client(app);
  const { user } = ok(await guest.post(path + "/accept", invitee));
  expect(user.role).toBe("guest");
  expect(ok(await guest.get(pagePath(page))).page.role).toBe("editor");
  expect(app.db.select().from(pagePermissions).where(eq(pagePermissions.userId, user.id)).get()).toMatchObject({
    pageId: page,
    role: "editor",
    grantedBy: inviterId,
  });
  expect(app.db.select().from(invitations).where(eq(invitations.id, invite.invitation.id)).get()).toMatchObject({ usedBy: user.id });
});

it.each(["member", "administrator"] as const)("removes an invitation when its %s inviter loses full page access", async (role) => {
  const owner = await catalogMember(app, admin, "Pageowner");
  const page = await owner.createPage(await owner.personalWorkspace(), "Invitation");
  const inviter = role === "administrator" ? admin : await catalogMember(app, admin, "Inviter");
  const inviterId = await inviter.id();
  ok(await owner.put(pagePath(page) + "/shares", { userId: inviterId, role: "full" }));
  const payload = { email: invitee.email, role: "editor" };
  const route = pagePath(page) + "/guests";
  const invite = ok(await (role === "member" ? anon.post(route, payload, writeHeaders(await device(inviter))) : inviter.post(route, payload)));
  ok(await owner.delete(pagePath(page) + "/shares/" + inviterId));
  const path = "/api/invitations/" + invite.url.split("/invite/")[1];
  const guest = new Client(app);
  expectError(await guest.get(path), 404, "invalid_invitation");
  expectError(await guest.post(path + "/accept", invitee), 404, "invalid_invitation");
  expect(app.db.select().from(invitations).where(eq(invitations.id, invite.invitation.id)).get()).toBeUndefined();
  expect(app.db.select().from(users).where(eq(users.email, invitee.email)).get()).toBeUndefined();
  expect(app.db.select().from(pagePermissions).where(eq(pagePermissions.pageId, page)).all()).toEqual([]);
});

it.each(["disabled", "deleted"] as const)("refuses guest enrollment when the inviter is %s after issuing the invitation", async (state) => {
  const page = await newPage("Invitation");
  const inviter = await catalogMember(app, admin, "Inviter");
  const inviterId = await inviter.id();
  ok(await admin.put(pagePath(page) + "/shares", { userId: inviterId, role: "full" }));
  const { invitation, url } = ok(await inviter.post(pagePath(page) + "/guests", { email: invitee.email, role: "editor" }));
  const grants = () => app.db.select().from(pagePermissions).where(eq(pagePermissions.pageId, page)).all();
  if (state === "disabled") {
    ok(await admin.patch(`/api/admin/users/${inviterId}`, { disabled: true }));
    expect(grants()).toMatchObject([{ userId: inviterId, role: "full" }]);
  } else {
    ok(await inviter.request("DELETE", "/api/auth/me", { password: "catalog-password" }));
    expect(app.db.select().from(users).where(eq(users.id, inviterId)).get()).toBeUndefined();
    expect(grants()).toEqual([]);
  }
  const before = grants();
  const guest = new Client(app);
  const path = "/api/invitations/" + url.split("/invite/")[1] + "/accept";
  expectError(await guest.post(path, invitee), 404, "invalid_invitation");
  expect(guest.cookie).toBe("");
  expect(app.db.select().from(invitations).where(eq(invitations.id, invitation.id)).get()).toBeUndefined();
  expect(app.db.select().from(users).where(eq(users.email, invitee.email)).get()).toBeUndefined();
  expect(grants()).toEqual(before);
});

it.each(["member", "group", "guest"] as const)("sends new grants and removals to both devices of an affected %s", async (kind) => {
  const root = await newPage("Shared root");
  const child = await newPage("Shared child", root);
  const starter = await newPage("Existing guest invitation");
  const receiver = kind === "guest" ? await catalogGuest(app, admin, starter) : await catalogMember(app, admin, "Receiver");
  const recipient = await receiver.id();
  const writer = await device();
  const devices = [await device(receiver), await device(receiver)];
  const bases = await Promise.all(devices.map((auth) => snapshot(anon, auth)));
  const parent = pagePath(root);
  const group = ok(await admin.post("/api/admin/groups", { name: "Team reviewers" })).group.id;
  const changes = () => Promise.all(devices.map((auth, index) => pull(anon, auth, bases[index]!, () => 1)));
  const retake = (entries: (typeof bases)[number]["entries"]) => entries.filter((entry) => entry.type === "page" && [root, child].includes(entry.id));
  expect(bases.map((base) => retake(base.entries))).toEqual([[], []]);

  if (kind === "group") {
    ok(await admin.put(`/api/admin/groups/${group}/members`, { userId: recipient }));
    ok(await anon.request("PUT", parent + "/group-shares", { groupId: group, role: "commenter" }, writeHeaders(writer)));
  } else if (kind === "guest") {
    expectError(await anon.request("PUT", parent + "/shares", { userId: recipient, role: "full" }, writeHeaders(writer)), 400, "guest_role");
    app.db.update(users).set({ emailVerified: true }).where(eq(users.id, recipient)).run();
    expect(ok(await anon.post(parent + "/guests", { email: "guest@example.com", role: "commenter" }, writeHeaders(writer)))).toEqual({ shared: true });
  } else {
    ok(await anon.request("PUT", parent + "/shares", { userId: recipient, role: "commenter" }, writeHeaders(writer)));
  }

  for (const [index, added] of (await changes()).entries()) {
    expect(retake(added.entries)).toHaveLength(2);
    expect(added.changes.filter((change) => change.type === "upsert")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entry: expect.objectContaining({ id: root, role: "commenter" }) }),
        expect.objectContaining({ entry: expect.objectContaining({ id: child, role: "commenter" }) }),
      ]),
    );
    expect((await anon.request("GET", pagePath(child) + "/shares", undefined, devices[index])).statusCode).toBe(200);
    bases[index] = added;
  }
  const removal = kind === "group" ? `group-shares/${group}` : `shares/${recipient}`;
  ok(await anon.request("DELETE", parent + "/" + removal, undefined, writeHeaders(writer)));
  advanceCatalogDigestWindow();
  for (const [index, gone] of (await changes()).entries()) {
    expect(gone.changes[0]?.type).toBe("remove");
    expect(retake(gone.entries)).toEqual([]);
    expect(gone.responses.join("")).not.toContain(root);
    expect(gone.responses.join("")).not.toContain(child);
    const auth = devices[index]!;
    expect(ordered(gone.entries)).toEqual(ordered((await snapshot(anon, auth)).entries));
    expectError(await anon.request("GET", pagePath(child) + "/shares", undefined, auth), 404, "not_found");
  }
});

it("refuses queued sharing writes at the command boundary", async () => {
  const auth = await device();
  const { watermark } = await snapshot(anon, auth);
  const onlineWrites = admittedSharing.filter(({ method }) => method !== "GET");
  const result = await anon.post(
    "/api/mobile/v1/commands",
    {
      incarnation: watermark.incarnation,
      commands: [
        {
          id: "019b06c9-bc00-7c00-8000-012345678901",
          type: "preferences.set",
          base: {},
          dependsOn: [],
          payload: { id: "preferences", sharing: { password: "queued-secret" } },
        },
      ],
    },
    auth,
  );
  expectError(result, 400, "invalid_input");
  for (const { key } of onlineWrites) {
    expectError(
      await anon.post(
        "/api/mobile/v1/commands",
        {
          incarnation: watermark.incarnation,
          commands: [{ id: "019b06c9-bc00-7c00-8000-012345678901", type: key, base: {}, dependsOn: [], payload: {} }],
        },
        auth,
      ),
      400,
      "invalid_input",
    );
  }
  expect(app.db.$client.prepare("SELECT count(*) FROM mobile_command_receipts").pluck().get()).toBe(0);
});

function pauseProtectionUpdate() {
  const stage = pauseAfter(protection.protectionUpdate);
  vi.spyOn(protection, "protectionUpdate").mockImplementationOnce(stage.run);
  return stage;
}

it("redeems a guest invitation only once when two password accepts finish hashing together", async () => {
  const page = await newPage("Invitation");
  const { invitation, url } = ok(await admin.post(pagePath(page) + "/guests", { email: invitee.email, role: "editor" }));
  const path = "/api/invitations/" + url.split("/invite/")[1] + "/accept";
  const stage = pauseAfter(passwords.hashPassword, 2);
  vi.spyOn(passwords, "hashPassword").mockImplementationOnce(stage.run).mockImplementationOnce(stage.run);
  const accept = () => new Client(app).post(path, invitee);
  const first = accept();
  const second = accept();
  const invited = () => app.db.select().from(invitations).where(eq(invitations.id, invitation.id)).get();
  const accounts = () => app.db.select().from(users).where(eq(users.email, invitee.email)).all();
  try {
    expect(await Promise.race([stage.started.then(() => "hashed"), first.then(() => "first returned"), second.then(() => "second returned")])).toBe("hashed");
    expect(invited()?.usedAt).toBeNull();
    expect(accounts()).toEqual([]);
  } finally {
    stage.resume();
  }
  const [accepted, refused] = (await Promise.all([first, second])).sort((a, b) => a.statusCode - b.statusCode);
  const { user } = ok(accepted!);
  expect(user.role).toBe("guest");
  expectError(refused!, 404, "invalid_invitation");
  expectError(await accept(), 404, "invalid_invitation");
  expect(accounts()).toMatchObject([{ id: user.id, role: "guest" }]);
  expect(invited()).toMatchObject({ usedBy: user.id });
  expect(app.db.select().from(pagePermissions).where(eq(pagePermissions.pageId, page)).all()).toMatchObject([{ userId: user.id, role: "editor" }]);
});

it("refuses password redemption when an invitation expires after lookup", async () => {
  const page = await newPage("Invitation");
  const { invitation, url } = ok(await admin.post(pagePath(page) + "/guests", { email: invitee.email, role: "editor" }));
  const path = "/api/invitations/" + url.split("/invite/")[1] + "/accept";
  const stage = pauseAfter(passwords.hashPassword);
  vi.spyOn(passwords, "hashPassword").mockImplementationOnce(stage.run);
  const guest = new Client(app);
  const pending = guest.post(path, invitee);
  await stage.started;
  try {
    app.db
      .update(invitations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(invitations.id, invitation.id))
      .run();
  } finally {
    stage.resume();
  }
  expectError(await pending, 404, "invalid_invitation");
  expect(guest.cookie).toBe("");
  expect(app.db.select().from(invitations).where(eq(invitations.id, invitation.id)).get()).toMatchObject({ usedAt: null, usedBy: null });
  expect(app.db.select().from(users).where(eq(users.email, invitee.email)).get()).toBeUndefined();
  expect(app.db.select().from(pagePermissions).where(eq(pagePermissions.pageId, page)).all()).toEqual([]);
});

it("rechecks the inviter's full grant after hashing the guest's password", async () => {
  const page = await newPage("Invitation");
  const inviter = await catalogMember(app, admin, "Inviter");
  const id = await inviter.id();
  ok(await admin.put(pagePath(page) + "/shares", { userId: id, role: "full" }));
  const invite = ok(await inviter.post(pagePath(page) + "/guests", { email: invitee.email, role: "editor" }));
  const stage = pauseAfter(passwords.hashPassword);
  vi.spyOn(passwords, "hashPassword").mockImplementationOnce(stage.run);
  const guest = new Client(app);
  const path = "/api/invitations/" + invite.url.split("/invite/")[1];
  const pending = guest.post(path + "/accept", invitee);
  await stage.started;
  try {
    ok(await admin.put(pagePath(page) + "/shares", { userId: id, role: "editor" }));
  } finally {
    stage.resume();
  }
  const denied = await pending;
  expectError(denied, 404, "invalid_invitation");
  expect(guest.cookie).toBe("");
  expect(app.db.select().from(invitations).where(eq(invitations.id, invite.invitation.id)).get()).toBeUndefined();
  expect(app.db.select().from(users).where(eq(users.email, invitee.email)).get()).toBeUndefined();
  expect(app.db.select().from(pagePermissions).where(eq(pagePermissions.pageId, page)).all()).toMatchObject([{ userId: id, role: "editor" }]);
});

it("checks the device again inside the form write after hashing the password", async () => {
  const { page, publish } = await formFixture(admin);
  const auth = await device();
  const { session } = ok(await anon.request("GET", PATH + "/current", undefined, auth));
  const stage = pauseProtectionUpdate();
  const pending = anon.request("PUT", "/api/buttons/public-link", { pageId: page, ...formSource, publish, password: "will-not-commit" }, writeHeaders(auth));
  await stage.started;
  try {
    expect((await anon.request("DELETE", PATH + "/" + session.id, undefined, auth)).statusCode).toBe(204);
  } finally {
    stage.resume();
  }
  expectError(await pending, 401, "session_revoked");
  expect(app.db.select().from(publicForms).all()).toEqual([]);
});

it.each(["browser", "device"] as const)("refuses a %s form publish if the editor grant is removed during password hashing", async (channel) => {
  const { page, publish, databaseId } = await formFixture(admin);
  const editor = await catalogMember(app, admin, "Publisher");
  const id = await editor.id();
  ok(await admin.put(pagePath(page) + "/shares", { userId: id, role: "editor" }));
  ok(await admin.put(pagePath(databaseId) + "/shares", { userId: id, role: "editor" }));
  const headers = channel === "device" ? writeHeaders(await device(editor)) : { cookie: editor.cookie };
  const stage = pauseProtectionUpdate();
  const pending = anon.request("PUT", "/api/buttons/public-link", { pageId: page, ...formSource, publish, password: "will-not-commit" }, headers);
  await stage.started;
  try {
    ok(await admin.delete(pagePath(page) + "/shares/" + id));
  } finally {
    stage.resume();
  }
  expectError(await pending, 404, "not_found");
  expect(app.db.select().from(publicForms).all()).toEqual([]);
  expect(app.db.select().from(auditEvents).where(eq(auditEvents.action, "form.public_link_created")).all()).toEqual([]);
});

it("audits overlapping browser page publishes as one creation and one update", async () => {
  const page = await newPage("Concurrent publishing");
  const route = pagePath(page) + "/public-link";
  const stage = pauseProtectionUpdate();
  const first = admin.put(route, { password: "first-password" });
  await stage.started;
  let token: string;
  try {
    token = ok(await admin.put(route, { password: "second-password" })).link.token;
  } finally {
    stage.resume();
  }
  expect(ok(await first).link.token).toBe(token);
  const events = app.db.select().from(auditEvents).where(eq(auditEvents.targetId, page)).all();
  expect(events.filter(({ action }) => action.startsWith("page.public_link_")).map(({ action }) => action)).toEqual([
    "page.public_link_created",
    "page.public_link_changed",
  ]);
});

it("checks the live full grant again inside the page link write after password hashing", async () => {
  const page = await newPage("Owner only");
  const editor = await catalogMember(app, admin, "Publisher");
  const id = await editor.id();
  ok(await admin.put(pagePath(page) + "/shares", { userId: id, role: "full" }));
  const auth = await device(editor);
  const stage = pauseProtectionUpdate();
  const pending = anon.request("PUT", pagePath(page) + "/public-link", { password: "will-not-commit" }, writeHeaders(auth));
  await stage.started;
  try {
    ok(await admin.delete(pagePath(page) + "/shares/" + id));
  } finally {
    stage.resume();
  }
  expectError(await pending, 404, "not_found");
  expect(app.db.select().from(publicLinks).all()).toEqual([]);
});

it("rolls the mobile grant back if its atomic audit cannot be saved", async () => {
  const receiver = await catalogMember(app, admin, "Receiver");
  const page = await newPage("Rollback");
  const auth = await device();
  app.db.$client.exec(`
    CREATE TRIGGER reject_share_audit BEFORE INSERT ON audit_events WHEN NEW.action = 'page.shared'
    BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END;
  `);
  const body = { userId: await receiver.id(), role: "viewer" };
  expectError(await anon.request("PUT", pagePath(page) + "/shares", body, writeHeaders(auth)), 500, "internal");
  expect(app.db.select().from(pagePermissions).where(eq(pagePermissions.pageId, page)).all()).toEqual([]);
  expect(ok(await admin.put(pagePath(page) + "/shares", body))).toEqual({ ok: true });
});

it("applies request size, invite IP and device session limits with typed mobile errors", async () => {
  const page = await newPage("Limits");
  const auth = await device();
  const second = await device();
  expectError(
    await anon.request("PUT", pagePath(page) + "/public-link", { password: "x".repeat(5 * 1024 * 1024) }, writeHeaders(auth)),
    413,
    "payload_too_large",
  );
  for (let i = 0; i < 20; i++) {
    ok(await anon.post(pagePath(page) + "/guests", { email: "waiting@example.com", role: "viewer" }, writeHeaders(auth)));
  }
  const blockedInvite = await anon.post(pagePath(page) + "/guests", { email: "waiting@example.com", role: "viewer" }, writeHeaders(auth));
  expectError(blockedInvite, 429, "too_many_requests");
  expect(Number(blockedInvite.headers["retry-after"])).toBeGreaterThan(0);
  expectError(await admin.post(pagePath(page) + "/guests", { email: "waiting@example.com", role: "viewer" }), 429, "request_error");
  const cap = Number(process.env.API_RATE_LIMIT ?? 300);
  let stop: LightMyRequestResponse | undefined;
  for (let i = 22; i <= cap; i++) stop = await anon.request("GET", "/api/groups", undefined, auth);
  expectError(stop!, 429, "too_many_requests");
  expect(stop?.headers["retry-after"]).toBe("60");
  expect((await anon.request("GET", "/api/groups", undefined, second)).statusCode).toBe(200);
}, 30_000);
