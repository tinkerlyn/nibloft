import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { type WorkspaceRole } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachments, fileAnnotations, groupMembers, pages, surfaceHeads } from "../src/db/schema.js";
import type { MobileRouteScope } from "../src/mobile/access.js";
import { mobileOperationHandler } from "../src/mobile/access/operations.js";
import { deviceSessions } from "../src/mobile/sessions/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const CHECK = "/api/mobile/v1/state-test";
const MEMBER = { name: "Member", email: "member@example.com", password: "member-password" };
const guestsFor = (route: string) => ({ method: "GET", route }) as const;
const KINDS = ["page", "database", "row", "file", "annotation", "surface", "space"] as const;
let app: FastifyInstance;
let admin: Client;
let anon: Client;

function register(url: string, scope: MobileRouteScope) {
  app.route({
    method: scope.methods[0]!,
    url: CHECK + url,
    exposeHeadRoute: false,
    config: { mobileScopes: [scope] },
    handler: "operation" in scope && scope.operation ? mobileOperationHandler : async (req) => req.mobileGrant,
  });
}
const read = { credentials: "device", methods: ["GET"], minimum: "viewer", param: "id", guests: guestsFor("/api/pages/:id") } as const;
const write = { ...read, methods: ["PATCH"], minimum: "editor", guests: { method: "PATCH", route: "/api/pages/:id" } } as const;

beforeEach(async () => {
  app = await makeApp();
  for (const kind of KINDS) register(`/read/${kind}/:id`, { ...read, kind, guests: kind === "space" ? false : read.guests });
  for (const kind of ["page", "database", "row"] as const) register(`/write/${kind}/:id`, { ...write, kind } as MobileRouteScope);
  register(`/trash-allow/page/:id`, { ...read, kind: "page", minimum: "full", trash: "allow" });
  register(`/trash-report/page/:id`, { ...read, kind: "page", minimum: "full", trash: "report" });
  register(`/annotation-write/:id/:annotationId`, {
    ...write,
    kind: "annotation",
    annotationParam: "annotationId",
    minimum: "commenter",
    operation: "annotation.update",
    guests: { method: "PATCH", route: "/api/attachments/:id/annotations/:annotationId" },
  } as MobileRouteScope);
  const editor = { ...read, minimum: "editor", guests: false } as const;
  register("/database/:id/rows", { ...editor, methods: ["POST"], kind: "database", operation: "row.create" });
  register("/database/:databaseId/rows/:id", { ...editor, methods: ["PATCH"], kind: "row", databaseParam: "databaseId", operation: "row.edit" });
  register("/database/:id/structure", { ...editor, methods: ["PUT"], kind: "database", operation: "database.structure" });
  register("/database/:id/query", {
    ...read,
    methods: ["POST"],
    kind: "database",
    operation: "database.query",
    guests: { method: "POST", route: "/api/databases/:id/query" },
  });
  register("/file/:id/reading-state", {
    ...read,
    methods: ["PUT"],
    kind: "file",
    operation: "reader.position",
    guests: { method: "PUT", route: "/api/attachments/:id/reading-state" },
  });
  admin = await setupAdmin(app);
  anon = new Client(app);
});
afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

const call = (token: string, path: string, method = "GET", body?: unknown) => anon.request(method, CHECK + path, body, bearer(token));
const shape = (r: { statusCode: number; body: string; json: () => { error?: string } }) => `${r.statusCode}${r.body ? ":" + (r.json().error ?? "ok") : ""}`;

async function build(space: string, parent: string | null) {
  const page = await admin.createPage(space, "Page", parent ?? undefined);
  const database = (await admin.post("/api/databases", { workspaceId: space, parentId: parent, title: "DB" })).json().database.id as string;
  const row = (await admin.post(`/api/databases/${database}/rows`, { values: {} })).json().row.id as string;
  const file = `att-${page}`;
  app.db.insert(attachments).values({ id: file, pageId: page, filename: "f.pdf", mimeType: "application/pdf", size: 1 }).run();
  const annotation = randomUUID();
  app.db
    .insert(fileAnnotations)
    .values({
      id: annotation,
      attachmentId: file,
      kind: "note",
      color: "yellow",
      page: 0,
      anchor: { v: 1 },
      seq: 1,
      createdBy: await admin.id(),
      updatedAt: new Date(),
    })
    .run();
  const surface = `surf-${page}`;
  app.db.insert(pages).values({ id: surface, workspaceId: space, parentId: parent, title: "Board", kind: "page", pageType: "whiteboard" }).run();
  app.db.insert(surfaceHeads).values({ pageId: surface, pageType: "whiteboard", updatedAt: new Date() }).run();
  return { page, database, row, file, annotation, surface };
}

it("wrong-kind and unknown IDs give byte-identical responses (status, body, every header)", async () => {
  const space = await admin.personalWorkspace();
  const refs = await build(space, null);
  const token = (await signInDevice(anon, admin)).access_token;
  const ids: Record<string, string> = {
    page: refs.page,
    database: refs.database,
    row: refs.row,
    file: refs.file,
    surface: refs.surface,
    space,
    annotation: refs.annotation,
  };
  const norm = (r: { statusCode: number; body: string; headers: Record<string, unknown> }) => {
    const { date: _d, "x-request-id": _x, ...headers } = r.headers as Record<string, unknown>;
    return JSON.stringify({ s: r.statusCode, b: r.body, h: headers });
  };
  for (const kind of KINDS) {
    const unknown = norm(await call(token, `/read/${kind}/does-not-exist`));
    for (const [actual, id] of Object.entries(ids)) {
      const r = await call(token, `/read/${kind}/${id}`);
      if ((kind === "annotation" ? "file" : kind) === actual || (kind === "page" && actual === "surface"))
        expect(r.statusCode, `${kind} <- ${actual}`).toBe(200);
      else expect(norm(r), `${kind} <- ${actual}`).toBe(unknown);
    }
  }
  // An attachment id used as a page id, and a page id used as a file id.
  for (const [kind, id] of [
    ["page", refs.file],
    ["page", refs.annotation],
    ["file", refs.page],
    ["annotation", refs.page],
    ["surface", refs.page],
    ["surface", refs.database],
    ["database", refs.page],
  ] as const) {
    expect(shape(await call(token, `/read/${kind}/${id}`))).toBe("404:not_found");
  }
});

it("annotation kind: attachment ok, annotation of another file, deleted annotation", async () => {
  const space = await admin.personalWorkspace();
  const a = await build(space, null);
  const b = await build(space, null);
  const token = (await signInDevice(anon, admin)).access_token;
  expect(shape(await call(token, `/annotation-write/${a.file}/${a.annotation}`, "PATCH", { comment: "Review" }))).toBe("200:ok");
  expect(shape(await call(token, `/annotation-write/${a.file}/${b.annotation}`, "PATCH"))).toBe("404:not_found");
  expect(shape(await call(token, `/annotation-write/${a.file}/nope`, "PATCH"))).toBe("404:not_found");
  app.db.update(fileAnnotations).set({ deletedAt: new Date() }).where(eq(fileAnnotations.id, a.annotation)).run();
  expect(shape(await call(token, `/annotation-write/${a.file}/${a.annotation}`, "PATCH", { comment: "Review" }))).toBe("404:not_found");
});

it("trash and lock states for every kind and role, against the browser API", async () => {
  const member = await inviteUser(app, admin, MEMBER);
  const memberId = await member.id();
  const space = (await admin.post("/api/workspaces", { name: "Shared" })).json().workspace.id as string;
  const memberToken = (await signInDevice(anon, member)).access_token;
  const setRole = async (role: WorkspaceRole) => expect((await admin.put(`/api/workspaces/${space}/members`, { userId: memberId, role })).statusCode).toBe(200);
  const browserGet = (kind: string, r: Awaited<ReturnType<typeof build>>) =>
    ({
      page: `/api/pages/${r.page}`,
      database: `/api/databases/${r.database}`,
      row: `/api/pages/${r.row}`,
      file: `/api/attachments/${r.file}/info`,
      annotation: `/api/attachments/${r.file}/annotations/${r.annotation}`,
      surface: `/api/pages/${r.surface}/surface`,
    })[kind as "page"];
  const deviceGet = (kind: string, r: Awaited<ReturnType<typeof build>>) =>
    ({
      page: `/read/page/${r.page}`,
      database: `/read/database/${r.database}`,
      row: `/read/row/${r.row}`,
      file: `/read/file/${r.file}`,
      annotation: `/read/annotation/${r.file}`,
      surface: `/read/surface/${r.surface}`,
    })[kind as "page"];
  const diffs: string[] = [];
  for (const state of ["normal", "self-trashed", "ancestor-trashed", "locked"] as const) {
    for (const role of ["viewer", "commenter", "editor"] as const) {
      await setRole(role);
      const parent = await admin.createPage(space, `P-${state}-${role}`);
      const refs = await build(space, parent);
      if (state === "self-trashed") {
        for (const id of [refs.page, refs.row, refs.surface, refs.database]) app.db.update(pages).set({ deletedAt: new Date() }).where(eq(pages.id, id)).run();
      }
      if (state === "ancestor-trashed") expect((await admin.delete(`/api/pages/${parent}`)).statusCode).toBe(200);
      if (state === "locked")
        for (const id of [refs.page, refs.database, refs.row]) expect((await admin.patch(`/api/pages/${id}`, { locked: true })).statusCode).toBe(200);
      for (const kind of ["page", "database", "row", "file", "annotation", "surface"] as const) {
        const b = await member.get(browserGet(kind, refs));
        const d = await call(memberToken, deviceGet(kind, refs));
        const line = `${state.padEnd(17)} ${role.padEnd(9)} ${kind.padEnd(10)} browser=${shape(b).padEnd(14)} device=${shape(d)}`;
        // file/annotation/surface with a trashed *page* is covered by self-trashed for page only.
        if (b.statusCode !== d.statusCode) diffs.push(line);
      }
      if (state === "locked") {
        for (const kind of ["page", "database", "row"] as const) {
          const id = refs[kind];
          const b = await member.patch(`/api/pages/${id}`, { title: "x" });
          const d = await call(memberToken, `/write/${kind}/${id}`, "PATCH");
          const line = `${state.padEnd(17)} ${role.padEnd(9)} WRITE ${kind.padEnd(10)} browser=${shape(b).padEnd(14)} device=${shape(d)}`;
          if (b.statusCode !== d.statusCode && !(role !== "editor" && b.statusCode === 404 && d.statusCode === 403)) diffs.push(line);
        }
      }
    }
  }
  expect(diffs).toEqual([]);
});

it("hides opt-in trash from viewer and editor shares while allowing full access", async () => {
  const member = await inviteUser(app, admin, MEMBER);
  const memberId = await member.id();
  const space = await admin.personalWorkspace();
  const parent = await admin.createPage(space, "Parent");
  const viewerPage = await admin.createPage(space, "Viewer share", parent);
  const editorPage = await admin.createPage(space, "Editor share");
  expect((await admin.put(`/api/pages/${viewerPage}/shares`, { userId: memberId, role: "viewer" })).statusCode).toBe(200);
  expect((await admin.put(`/api/pages/${editorPage}/shares`, { userId: memberId, role: "editor" })).statusCode).toBe(200);
  for (const id of [parent, editorPage]) expect((await admin.delete(`/api/pages/${id}`)).statusCode).toBe(200);
  const belowFull = (await signInDevice(anon, member)).access_token;
  const full = (await signInDevice(anon, admin)).access_token;
  for (const id of [viewerPage, editorPage]) {
    expect((await member.get(`/api/pages/${id}`)).statusCode).toBe(404);
    expect((await member.post(`/api/pages/${id}/restore`)).statusCode).toBe(404);
    expect(shape(await call(full, `/trash-allow/page/${id}`))).toBe("200:ok");
    expect(shape(await call(full, `/trash-report/page/${id}`))).toBe("409:page_trashed");
    for (const policy of ["allow", "report"]) {
      const denied = await call(belowFull, `/trash-${policy}/page/${id}`);
      const missing = await call(belowFull, `/trash-${policy}/page/unknown`);
      expect(denied.statusCode).toBe(404);
      expect(denied.body).toBe(missing.body);
      const headers = ({ date: _date, ...headers }: typeof denied.headers) => headers;
      expect(headers(denied.headers)).toEqual(headers(missing.headers));
    }
  }
});

it("guests: direct share, group share, guests off, row-only share, against the browser", async () => {
  const space = await admin.personalWorkspace();
  const refs = await build(space, null);
  const invitationPage = await admin.createPage(space, "Invitation");
  const guest = new Client(app);
  const email = "guest@example.com";
  const inv = await admin.post(`/api/pages/${invitationPage}/guests`, { email, role: "viewer" });
  const accept = await guest.post(`/api/invitations/${inv.json().url.split("/invite/")[1]}/accept`, { email, password: "guest-password", name: "Guest" });
  expect(accept.statusCode, accept.body).toBe(200);
  const gid = await guest.id();
  const token = (await signInDevice(anon, guest)).access_token;
  // Row-only share: the row but not its database.
  expect((await admin.put(`/api/pages/${refs.row}/shares`, { userId: gid, role: "viewer" })).statusCode).toBe(200);
  const rowBrowser = await guest.get(`/api/pages/${refs.row}`);
  const dbBrowser = await guest.get(`/api/databases/${refs.database}`);
  expect(shape(await call(token, `/read/database/${refs.database}`))).toBe("404:not_found");
  expect((await call(token, `/read/row/${refs.row}`)).statusCode).toBe(rowBrowser.statusCode);
  // Group share (imported membership)
  const group = (await admin.post("/api/admin/groups", { name: "G" })).json().group.id as string;
  app.db.insert(groupMembers).values({ groupId: group, userId: gid }).run();
  expect((await admin.put(`/api/pages/${refs.page}/group-shares`, { groupId: group, role: "commenter" })).statusCode).toBe(200);
  const g = await guest.get(`/api/pages/${refs.page}`);
  const gd = await call(token, `/read/page/${refs.page}`);
  expect(gd.statusCode).toBe(g.statusCode);
  // Guest write below its role
  expect(shape(await call(token, `/write/page/${refs.page}`, "PATCH"))).toBe("403:forbidden");
  // Guests off instance-wide
  expect((await admin.put("/api/admin/settings", { allowGuests: false })).statusCode).toBe(200);
  const off = await call(token, `/read/page/${refs.page}`);
  const offBrowser = await guest.get(`/api/pages/${refs.page}`);
  expect(off.statusCode).toBe(401);
  expect(offBrowser.statusCode).toBe(401);
  expect(dbBrowser.statusCode).toBe(404);
  expect((await admin.put("/api/admin/settings", { allowGuests: true })).statusCode).toBe(200);
  // Device after re-enabling stays dead (revoked)
  expect(shape(await call(token, `/read/page/${refs.page}`))).toBe("401:session_revoked");
});

it("matches the browser's database lock rules for row creation, cell writes and database structure", async () => {
  const space = await admin.personalWorkspace();
  const database = (await admin.post("/api/databases", { workspaceId: space, parentId: null, title: "DB" })).json().database.id as string;
  expect((await admin.patch(`/api/pages/${database}`, { locked: true })).statusCode).toBe(200);
  const token = (await signInDevice(anon, admin)).access_token;
  const body = { values: {} };
  const browser = await admin.post(`/api/databases/${database}/rows`, body);
  const device = await call(token, `/database/${database}/rows`, "POST", body);
  expect([browser.statusCode, device.statusCode]).toEqual([200, 200]);
  const row = device.json().row.id;
  expect((await admin.get(`/api/databases/${database}/rows/${row}`)).statusCode).toBe(200);
  const browserCells = await admin.patch(`/api/databases/${database}/rows/${row}`, body);
  const deviceCells = await call(token, `/database/${database}/rows/${row}`, "PATCH", body);
  expect([browserCells.statusCode, deviceCells.statusCode]).toEqual([200, 200]);
  const browserStructure = await admin.put(`/api/databases/${database}/structure`, { subItems: true });
  const deviceStructure = await call(token, `/database/${database}/structure`, "PUT", { subItems: true });
  expect([shape(browserStructure), shape(deviceStructure)]).toEqual(["423:locked", "423:locked"]);
  expect((await admin.patch(`/api/pages/${row}`, { locked: true })).statusCode).toBe(200);
  expect(shape(await admin.patch(`/api/databases/${database}/rows/${row}`, body))).toBe("423:locked");
  expect(shape(await call(token, `/database/${database}/rows/${row}`, "PATCH", body))).toBe("423:locked");
});

it("keeps database queries and reading position available at viewer access while locked", async () => {
  const refs = await build(await admin.personalWorkspace(), null);
  const member = await inviteUser(app, admin, MEMBER);
  for (const id of [refs.page, refs.database]) {
    expect((await admin.put(`/api/pages/${id}/shares`, { userId: await member.id(), role: "viewer" })).statusCode).toBe(200);
    expect((await admin.patch(`/api/pages/${id}`, { locked: true })).statusCode).toBe(200);
  }
  const token = (await signInDevice(anon, member)).access_token;
  const result = await call(token, `/database/${refs.database}/query`, "POST", {});
  expect(result.statusCode, result.body).toBe(200);
  expect(result.json()).toEqual((await member.post(`/api/databases/${refs.database}/query`, {})).json());
  const position = await call(token, `/file/${refs.file}/reading-state`, "PUT", { page: 1, offset: 0.5 });
  expect(position.statusCode, position.body).toBe(200);
  expect((await member.get(`/api/attachments/${refs.file}/reading-state`)).json()).toEqual(position.json());
  expect((await admin.get(`/api/attachments/${refs.file}/reading-state`)).json()).toEqual({ readingState: null });
});

it("rechecks the device inside the row creation transaction", async () => {
  const space = await admin.personalWorkspace();
  const database = (await admin.post("/api/databases", { workspaceId: space, parentId: null, title: "DB" })).json().database.id as string;
  const token = (await signInDevice(anon, admin)).access_token;
  const start = app.db.transaction.bind(app.db);
  const transaction = vi.spyOn(app.db, "transaction").mockImplementationOnce((...args) => {
    app.db
      .update(deviceSessions)
      .set({ accessExpiresAt: Date.now() - 1 })
      .run();
    return start(...args);
  });
  try {
    expect(shape(await call(token, `/database/${database}/rows`, "POST", { values: {} }))).toBe("401:access_token_expired");
    expect(app.db.select({ id: pages.id }).from(pages).where(eq(pages.parentId, database)).all()).toEqual([]);
  } finally {
    transaction.mockRestore();
  }
});

it("copies a row template into a locked database and rechecks the device inside the template transaction", async () => {
  const space = await admin.personalWorkspace();
  const database = (await admin.post("/api/databases", { workspaceId: space, parentId: null, title: "DB" })).json().database.id as string;
  const created = await admin.post(`/api/databases/${database}/templates`);
  expect(created.statusCode, created.body).toBe(200);
  const templateId = created.json().template.id as string;
  expect((await admin.put(`/api/pages/${templateId}/content`, { markdown: "From the template" })).statusCode).toBe(200);
  expect((await admin.patch(`/api/pages/${database}`, { locked: true })).statusCode).toBe(200);

  const token = (await signInDevice(anon, admin)).access_token;
  const browser = await admin.post(`/api/databases/${database}/rows`, { templateId });
  const create = () => call(token, `/database/${database}/rows`, "POST", { templateId });
  const device = await create();
  expect([browser.statusCode, device.statusCode]).toEqual([200, 200]);
  const rowId = device.json().row.id;
  expect((await admin.get(`/api/pages/${rowId}/content`)).body).toContain("From the template");

  const rows = () => app.db.select({ id: pages.id }).from(pages).where(eq(pages.parentId, database)).all();
  const before = rows();
  const start = app.db.transaction.bind(app.db);
  const transaction = vi.spyOn(app.db, "transaction").mockImplementationOnce((...args) => {
    app.db
      .update(deviceSessions)
      .set({ accessExpiresAt: Date.now() - 1 })
      .run();
    return start(...args);
  });
  try {
    expect(shape(await create())).toBe("401:access_token_expired");
    expect(rows()).toEqual(before);
  } finally {
    transaction.mockRestore();
  }
});
