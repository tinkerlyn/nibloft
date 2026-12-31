import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { MOBILE_ACCESS_ERROR_STATUS, PAGE_ROLES, type MobileAccessError, type PageRole, type WorkspaceRole } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachments, fileAnnotations, groupMembers, pages, surfaceHeads, users } from "../src/db/schema.js";
import { recheckMobileAccess, type MobileRouteScope } from "../src/mobile/access.js";
import { mobileOperationHandler } from "../src/mobile/access/operations.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, ORIGIN, PATH, signInDevice } from "./mobile-session-helpers.js";

const CHECK = "/api/mobile/v1/access-test";
const MEMBER = { name: "Member", email: "member@example.com", password: "member-password" };
const browserRead = (route: string) => ({ method: "GET", route }) as const;
const guestRestricted = {
  page: { method: "PUT", route: "/api/pages/:id/shares" },
  database: { method: "PUT", route: "/api/pages/:id/public-link" },
  row: { method: "PUT", route: "/api/pages/:id/group-shares" },
  file: { method: "POST", route: "/api/import/files" },
  annotation: { method: "POST", route: "/api/import/files" },
  surface: { method: "PUT", route: "/api/pages/:id/public-link" },
  space: { method: "POST", route: "/api/workspaces" },
  instance: { method: "GET", route: "/api/groups" },
  account: { method: "GET", route: "/api/tokens" },
} as const;

function proofRoutes(app: FastifyInstance) {
  const register = (url: string, scope: MobileRouteScope) => {
    app.route({
      method: scope.methods[0]!,
      url: CHECK + url,
      exposeHeadRoute: false,
      config: { mobileScopes: [scope] },
      handler: "operation" in scope && scope.operation ? mobileOperationHandler : async (req) => req.mobileGrant,
    });
  };
  for (const minimum of PAGE_ROLES) {
    const scope = { credentials: "device", methods: ["GET"], minimum, param: "id" } as const;
    register(`/page/${minimum}/:id`, { ...scope, kind: "page", guests: browserRead("/api/pages/:id") });
    register(`/row/${minimum}/:id`, { ...scope, kind: "row", guests: browserRead("/api/pages/:id") });
    register(`/row/${minimum}/:databaseId/:id`, { ...scope, kind: "row", databaseParam: "databaseId", guests: browserRead("/api/databases/:id/rows/:rowId") });
    register(`/file/${minimum}/:id`, { ...scope, kind: "file", guests: browserRead("/api/attachments/:id") });
  }
  const scope = { credentials: "device", methods: ["GET"], minimum: "viewer" } as const;
  register("/database/:id", { ...scope, kind: "database", param: "id", guests: browserRead("/api/databases/:id") });
  register("/space/:id", { ...scope, kind: "space", param: "id", guests: false });
  register("/owner/:id", { ...scope, kind: "space", param: "id", guests: false, minimum: "owner" });
  register("/account/:id", { ...scope, kind: "account", target: { userParam: "id" }, guests: browserRead("/api/auth/me") });
  register("/members", { ...scope, kind: "instance", guests: false });
  register("/page-write/:id", {
    ...scope,
    kind: "page",
    param: "id",
    minimum: "editor",
    methods: ["PATCH"],
    guests: { method: "PATCH", route: "/api/pages/:id" },
  });
  register("/surface/:id", { ...scope, kind: "surface", param: "id", guests: browserRead("/api/pages/:id/surface") });
  const annotation = { ...scope, kind: "annotation", param: "id", annotationParam: "annotationId" } as const;
  register("/file/:id/annotation/:annotationId", { ...annotation, guests: browserRead("/api/attachments/:id/annotations/:annotationId") });
  register("/file/:id/annotation/:annotationId", {
    ...annotation,
    methods: ["PATCH"],
    minimum: "commenter",
    operation: "annotation.update",
    guests: { method: "PATCH", route: "/api/attachments/:id/annotations/:annotationId" },
  });
  for (const kind of ["page", "database", "row", "file", "annotation", "surface"] as const) {
    register(`/restricted/${kind}/:id`, {
      ...scope,
      methods: [guestRestricted[kind].method],
      minimum: "editor",
      kind,
      param: "id",
      guests: guestRestricted[kind],
    } as MobileRouteScope);
  }
  register("/restricted/space/:id", { ...scope, methods: ["POST"], minimum: "editor", kind: "space", param: "id", guests: false });
  register("/restricted/instance", { ...scope, kind: "instance", guests: false });
  register("/restricted/account/:id", { ...scope, kind: "account", target: { userParam: "id" }, guests: guestRestricted.account });
  app.get<{ Params: { id: string } }>(
    `${CHECK}/recheck/:id`,
    {
      exposeHeadRoute: false,
      config: { mobileScopes: [{ ...scope, kind: "surface", param: "id", guests: false, minimum: "editor", lock: "page" }] },
    },
    async (req) => {
      await Promise.resolve();
      app.db.update(pages).set({ locked: true }).where(eq(pages.id, req.params.id)).run();
      return recheckMobileAccess(app.db, req);
    },
  );
  app.get(CHECK + "/missing-declaration", { exposeHeadRoute: false }, async () => ({ unexpected: true }));
}

let app: FastifyInstance;
let admin: Client;
let anon: Client;

beforeEach(async () => {
  app = await makeApp();
  proofRoutes(app);
  admin = await setupAdmin(app);
  anon = new Client(app);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
});

const call = (token: string, path: string, method = "GET", headers: Record<string, string> = {}) =>
  anon.request(method, CHECK + path, undefined, { ...bearer(token), ...headers });
const signIn = async (browser = admin) => (await signInDevice(anon, browser)).access_token;

it("keeps the version-one response fixtures aligned with the shared status map", () => {
  const examples = JSON.parse(readFileSync(new URL("./fixtures/mobile-access-errors.json", import.meta.url), "utf8")) as {
    status: number;
    body: MobileAccessError;
    headers?: Record<string, string>;
  }[];
  expect(new Set(examples.map(({ body }) => body.error)).size).toBe(examples.length);
  expect(Object.fromEntries(examples.map(({ status, body }) => [body.error, status]))).toEqual(MOBILE_ACCESS_ERROR_STATUS);
  expect(examples.find(({ status }) => status === 429)?.headers?.["retry-after"]).toBe("60");
});

async function checkError(response: Awaited<ReturnType<typeof call>>, code: MobileAccessError["error"]) {
  expect(response.statusCode, response.body).toBe(MOBILE_ACCESS_ERROR_STATUS[code]);
  expect(response.json()).toEqual({ error: code, message: expect.any(String) });
  return response.body;
}

async function content(space: string) {
  const parent = await admin.createPage(space, "Private ancestor");
  const page = await admin.createPage(space, "Shared page", parent);
  const database = (await admin.post("/api/databases", { workspaceId: space, parentId: parent, title: "Private database" })).json().database.id as string;
  const addRow = async () => (await admin.post(`/api/databases/${database}/rows`, { values: {} })).json().row.id as string;
  const row = await addRow();
  const sibling = await addRow();
  const file = `attachment-${page}`;
  app.db.insert(attachments).values({ id: file, pageId: page, filename: "Private filename.pdf", mimeType: "application/pdf", size: 12 }).run();
  return { parent, page, database, row, sibling, file };
}

async function inviteGuest(page: string) {
  const guest = new Client(app);
  const email = "guest@example.com";
  const invitation = await admin.post(`/api/pages/${page}/guests`, { email, role: "viewer" });
  expect(invitation.statusCode, invitation.body).toBe(200);
  const token = invitation.json().url.split("/invite/")[1];
  const response = await guest.post(`/api/invitations/${token}/accept`, { email, password: "guest-password", name: "Guest" });
  expect(response.statusCode, response.body).toBe(200);
  return guest;
}

async function assertLevels(token: string, refs: Awaited<ReturnType<typeof content>>, expected: PageRole) {
  for (const [index, min] of PAGE_ROLES.entries()) {
    for (const url of [`/page/${min}/${refs.page}`, `/row/${min}/${refs.row}`, `/file/${min}/${refs.file}`]) {
      const response = await call(token, url);
      if (index <= PAGE_ROLES.indexOf(expected)) {
        expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
        expect(response.json()).toEqual({ access: expected });
        expect(response.headers["cache-control"]).toBe("no-store");
      } else {
        await checkError(response, "forbidden");
      }
    }
  }
}

it("applies the browser's guest restrictions to renamed mobile routes for every resource kind", async () => {
  const page = await admin.createPage(await admin.personalWorkspace(), "Guest invitation");
  const guest = await inviteGuest(page);
  const token = await signIn(guest);
  for (const [kind, { method, route }] of Object.entries(guestRestricted)) {
    const browser = await guest.request(method, route.replace(":id", page));
    const device = await call(token, `/restricted/${kind}${kind === "instance" ? "" : `/${page}`}`, method);
    expect(browser.statusCode, kind).toBe(403);
    expect(browser.json().error, kind).toBe("guest_forbidden");
    expect(device.statusCode, kind).toBe(browser.statusCode);
    expect(device.json().error, kind).toBe(browser.json().error);
  }
});

it("uses live space roles, including owner and admin without a grant", async () => {
  const space = (await admin.post("/api/workspaces", { name: "Shared" })).json().workspace.id as string;
  const refs = await content(space);
  const member = await inviteUser(app, admin, MEMBER);
  const id = await member.id();
  const token = await signIn(member);
  const owner = await signIn();
  await assertLevels(owner, refs, "full");
  expect((await call(owner, `/owner/${space}`)).json()).toEqual({ access: "owner" });
  const isolated = await member.createPage(await member.personalWorkspace(), "Private to member");
  await checkError(await call(owner, `/page/viewer/${isolated}`), "not_found");

  const roles: ReadonlyArray<[WorkspaceRole, PageRole]> = [
    ["owner", "full"],
    ["editor", "full"],
    ["commenter", "commenter"],
    ["viewer", "viewer"],
  ];
  for (const [role, effective] of roles) {
    const grant = await admin.put(`/api/workspaces/${space}/members`, { userId: id, role });
    expect(grant.statusCode, grant.body).toBe(200);
    await assertLevels(token, refs, effective);
    expect((await call(token, `/space/${space}`)).json()).toEqual({ access: role === "owner" ? "owner" : effective });
  }
  await checkError(await call(token, `/owner/${space}`), "forbidden");
  expect((await call(token, `/account/${id}`)).json()).toEqual({ access: "full" });
  expect((await anon.request("GET", PATH + "/current", undefined, bearer(token))).json().user).toMatchObject({ id, role: "member" });
  await checkError(await call(token, `/account/${await admin.id()}`), "not_found");
  await checkError(await call(token, "/account/unknown"), "not_found");

  expect((await admin.post(`/api/pages/${refs.parent}/move`, { workspaceId: await admin.personalWorkspace(), parentId: null })).statusCode).toBe(200);
  await checkError(await call(token, `/page/viewer/${refs.page}`), "not_found");
  expect((await admin.patch(`/api/admin/users/${id}`, { disabled: true })).statusCode).toBe(200);
  await checkError(await call(token, `/account/${id}`), "session_revoked");
});

it.each(["direct", "group"])("resolves %s guest shares without exposing ancestors or sibling rows", async (kind) => {
  const space = await admin.personalWorkspace();
  const refs = await content(space);
  const invitationPage = await admin.createPage(space, "Invitation only");
  const guest = await inviteGuest(invitationPage);
  const id = await guest.id();
  const token = await signIn(guest);
  const group = kind === "group" ? ((await admin.post("/api/admin/groups", { name: "Readers" })).json().group.id as string) : null;
  if (group) {
    // The administration API prevents creating this membership. Cover an existing/imported grant nonetheless.
    app.db.insert(groupMembers).values({ groupId: group, userId: id }).run();
  }
  for (const role of ["viewer", "commenter", "editor"] as const) {
    for (const page of [refs.page, refs.row]) {
      const res = group
        ? await admin.put(`/api/pages/${page}/group-shares`, { groupId: group, role })
        : await admin.put(`/api/pages/${page}/shares`, { userId: id, role });
      expect(res.statusCode, res.body).toBe(200);
    }
    await assertLevels(token, refs, role);
    if (role === "viewer") await checkError(await call(token, `/page-write/${refs.page}`, "PATCH"), "forbidden");
  }
  expect((await call(token, `/account/${id}`)).json()).toEqual({ access: "full" });
  await checkError(await call(token, "/members"), "guest_forbidden");
  await checkError(await call(token, `/space/${space}`), "guest_forbidden");
  await checkError(await call(token, `/page/viewer/${refs.parent}`), "not_found");
  await checkError(await call(token, `/database/${refs.database}`), "not_found");
  await checkError(await call(token, `/row/viewer/${refs.database}/${refs.sibling}`), "not_found");
  await checkError(await call(token, `/row/viewer/another-database/${refs.row}`), "not_found");
  expect((await guest.get(`/api/pages/${refs.page}`)).json().page.breadcrumb).toEqual([]);
  expect((await guest.get(`/api/pages/${refs.row}`)).json().page.breadcrumb).toEqual([]);
  if (group) expect((await admin.delete(`/api/admin/groups/${group}/members/${id}`)).statusCode).toBe(200);
  else expect((await admin.delete(`/api/pages/${refs.page}/shares/${id}`)).statusCode).toBe(200);
  await checkError(await call(token, `/page/viewer/${refs.page}`), "not_found");
  expect((await admin.put("/api/admin/settings", { allowGuests: false })).statusCode).toBe(200);
  await checkError(await call(token, `/account/${id}`), "session_revoked");
});

it("hides missing and invisible resources through the same query path", async () => {
  const refs = await content(await admin.personalWorkspace());
  const visible = await inviteUser(app, admin, MEMBER);
  const token = await signIn(visible);
  const prepare = vi.spyOn(app.db.$client, "prepare");
  // The statements that read the pages above, the shares and the role in the space are kept: they show where they run, not
  // where they are prepared.
  const all = vi.spyOn(Object.getPrototypeOf(app.db.$client.prepare("SELECT 1")), "all");
  const denied = async (path: string) => {
    prepare.mockClear();
    all.mockClear();
    const body = await checkError(await call(token, path), "not_found");
    const operations = prepare.mock.calls.map(([sql]) => sql.replace(/\?(,\s*\?)+/g, "?"));
    const asked = all.mock.contexts.map((statement) => (statement as { source: string }).source);
    const parts = ["WITH RECURSIVE chain(id,", "effective_page_access", "effective_workspace_members"];
    const kept = asked.filter((sql) => parts.some((part) => sql.includes(part)));
    for (const part of parts) expect(kept.some((sql) => sql.includes(part)), part).toBe(true);
    return { body, operations, kept };
  };
  expect(await denied(`/page/viewer/${refs.page}`)).toEqual(await denied("/page/viewer/unknown"));
  expect(await denied(`/row/viewer/${refs.database}/${refs.row}`)).toEqual(await denied(`/row/viewer/${refs.database}/unknown`));
  expect(await denied(`/file/viewer/${refs.file}`)).toEqual(await denied("/file/viewer/unknown"));
});

it("checks locks and ancestor trash only for visible resources, and uses the reader's annotation ownership rule", async () => {
  const refs = await content(await admin.personalWorkspace());
  const id = randomUUID();
  app.db
    .insert(fileAnnotations)
    .values({
      id,
      attachmentId: refs.file,
      kind: "note",
      color: "yellow",
      page: 0,
      anchor: { v: 1 },
      seq: 1,
      createdBy: await admin.id(),
      updatedAt: new Date(),
    })
    .run();
  const member = await inviteUser(app, admin, MEMBER);
  const memberId = await member.id();
  const token = await signIn(member);
  const owner = await signIn();
  const annotation = `/file/${refs.file}/annotation/${id}`;
  const patch = (token: string) => anon.request("PATCH", CHECK + annotation, { comment: "Review" }, bearer(token));
  expect((await admin.put(`/api/pages/${refs.page}/shares`, { userId: memberId, role: "commenter" })).statusCode).toBe(200);
  expect((await call(token, annotation)).json()).toEqual({ access: "commenter" });
  await checkError(await patch(token), "forbidden");
  expect((await patch(owner)).json().annotation).toMatchObject({ id, comment: "Review" });
  expect((await call(owner, `/page-write/${refs.page}`, "PATCH")).statusCode).toBe(200);
  expect((await admin.patch(`/api/pages/${refs.page}`, { locked: true })).statusCode).toBe(200);
  await checkError(await call(owner, `/page-write/${refs.page}`, "PATCH"), "locked");
  expect((await call(owner, `/page/viewer/${refs.page}`)).statusCode).toBe(200);
  // Inline reader annotations remain editable on a locked Document. A File page's own annotations do not.
  expect((await patch(owner)).statusCode).toBe(200);
  app.db
    .insert(pages)
    .values({ id: "file-page", workspaceId: await admin.personalWorkspace(), title: "File", kind: "page", pageType: "file", locked: true })
    .run();
  app.db.update(attachments).set({ pageId: "file-page" }).where(eq(attachments.id, refs.file)).run();
  await checkError(await patch(owner), "locked");
  await checkError(await call(owner, `/file/unrelated/annotation/${id}`), "not_found");
  expect((await admin.delete(`/api/pages/${refs.parent}`)).statusCode).toBe(200);
  await checkError(await call(owner, `/page/viewer/${refs.page}`), "not_found");
  await checkError(await call(owner, `/row/viewer/${refs.database}/${refs.row}`), "not_found");
  await checkError(await call(token, `/row/viewer/${refs.database}/${refs.row}`), "not_found");
});

it("checks the surface body and rechecks before using an asynchronously staged operation", async () => {
  const space = await admin.personalWorkspace();
  const id = "surface-page";
  app.db.insert(pages).values({ id, workspaceId: space, title: "Surface", kind: "page", pageType: "whiteboard" }).run();
  app.db.insert(surfaceHeads).values({ pageId: id, pageType: "whiteboard", updatedAt: new Date() }).run();
  const token = await signIn();
  expect((await call(token, `/surface/${id}`)).json()).toEqual({ access: "full" });
  await checkError(await call(token, `/recheck/${id}`), "locked");
  app.db.delete(surfaceHeads).where(eq(surfaceHeads.pageId, id)).run();
  await checkError(await call(token, `/surface/${id}`), "not_found");
});

it("denies undeclared routes, keeps bearer and cookie identities separate, and applies Origin checks to writes", async () => {
  const member = await inviteUser(app, admin, MEMBER);
  const id = await member.id();
  const token = await signIn(member);
  const ownerToken = await signIn();
  const { session } = (await anon.request("GET", PATH + "/current", undefined, bearer(ownerToken))).json();
  await checkError(await call(token, "/missing-declaration"), "mobile_route_not_allowed");
  await checkError(await admin.get(CHECK + "/missing-declaration"), "mobile_route_not_allowed");
  expect((await call(token, `/account/${id}`, "HEAD")).statusCode).toBe(403);
  await checkError(await call(token, `/account/${id}`, "POST"), "mobile_route_not_allowed");
  await checkError(await admin.get(CHECK + `/account/${id}`), "unauthorized");
  await checkError(await call("nm_at_broken extra", `/account/${id}`, "GET", { cookie: admin.cookie }), "bad_token");
  expect((await call(token, `/account/${id}`, "GET", { cookie: admin.cookie })).json()).toEqual({ access: "full" });
  const list = await anon.request("GET", PATH, undefined, { ...bearer(token), cookie: admin.cookie });
  expect(list.json()).toEqual({ sessions: [expect.objectContaining({ deviceName: expect.any(String) })] });
  const revokeAsMember = (target: string, origin: string) =>
    anon.request("DELETE", `${PATH}/${target}`, undefined, { ...bearer(token), cookie: admin.cookie, origin });
  expect(await checkError(await revokeAsMember(session.id, ORIGIN), "not_found")).toBe(await checkError(await revokeAsMember("unknown", ORIGIN), "not_found"));
  await checkError(await revokeAsMember(session.id, "https://elsewhere.test"), "bad_origin");
  expect((await anon.request("GET", PATH + "/current", undefined, bearer(ownerToken))).statusCode).toBe(200);
  const { session: own } = (await anon.request("GET", PATH + "/current", undefined, bearer(token))).json();
  expect((await revokeAsMember(own.id, ORIGIN)).statusCode).toBe(204);
  await checkError(await call(token, `/account/${id}`, "GET", { cookie: admin.cookie }), "session_revoked");
});

it("rereads the account role and rate-limits the device independently of its cookies", async () => {
  const id = await admin.id();
  const token = await signIn();
  app.db.update(users).set({ role: "member" }).where(eq(users.id, id)).run();
  expect((await anon.request("GET", PATH + "/current", undefined, bearer(token))).json().user.role).toBe("member");
  const requests = Number(process.env.API_RATE_LIMIT ?? 300);
  for (let i = 1; i < requests; i++) expect((await call(token, `/account/${id}`)).statusCode).toBe(200);
  const limited = await call(token, `/account/${id}`);
  await checkError(limited, "too_many_requests");
  expect(limited.headers["retry-after"]).toBe("60");
});
