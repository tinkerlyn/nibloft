import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { timeOrderedId } from "../src/audit.js";
import { databaseProperties, groupMembers, groups, itemKeys, pageGroupPermissions, pagePermissions, pages, workspaceMembers, workspaces } from "../src/db/schema.js";
import { recordSnapshot } from "../src/history.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { createUser } from "../src/users.js";
import { admittedContent, contentInventory } from "./content-admin-inventory.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { upload } from "./mobile-content-admin-fixtures.js";
import { bearer, PATH, signInDevice } from "./mobile-session-helpers.js";

const content = "/api/mobile/v1/content";
const roles = ["owner", "administrator", "member", "guest direct", "guest group", "viewer", "commenter", "editor"] as const;
/** Read, or put as it was already, so that both give the very same. */
const sameAnswer = new Set([
  "GET /api/pages/:id/history/:versionId",
  "POST /api/databases/:id/import/keys",
  "POST /api/databases/:id/presentation/preview",
  "GET /api/databases/:id/properties/:propId/numbering",
  "PUT /api/databases/:id/properties/:propId/meaning",
  "PUT /api/databases/:id/structure",
  "GET /api/items/by-key/:key",
  "GET /api/pages/:id/links",
  "GET /api/pages/:id/activity",
  "GET /api/pages/:id/attachments",
  "GET /api/pages/:id/watch",
  "GET /api/pages/:id/watch/people",
]);
let app: FastifyInstance;

afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

it("matches the route inventory to the registry and records each online policy", async () => {
  app = await makeApp();
  await app.ready();
  expect(contentInventory).toHaveLength(43);
  expect(admittedContent.size).toBe(38);
  expect(contentInventory.filter(({ deviceBehavior }) => deviceBehavior !== "—").map(({ browser }) => browser)).toEqual([
    "POST /api/databases/:id/rows",
    "GET /api/databases/:id/export",
    "GET /api/pages/:id/web-links",
    "GET /api/pages/:id/page-links",
    "POST /api/file-pages",
    "POST /api/import/files/:id/undo",
  ]);
  for (const route of contentInventory) {
    const online = route.browser === "POST /api/import/surface" || (route.device !== null && route.browser !== "POST /api/file-pages");
    expect(route.online, route.browser).toBe(online);
    expect(route.role, route.browser).toBeTruthy();
    expect(route.body, route.browser).toBeTruthy();
    if (route.device) expect(app.mobileScopes.has(route.device), route.device).toBe(true);
    if (route.device !== route.browser) expect(app.mobileScopes.has(route.browser), route.browser).toBe(false);
  }
});

it("imports surface JSON synchronously for a browser and through the multipart job for a device", async () => {
  app = await makeApp();
  const browser = await setupAdmin(app);
  const workspaceId = await browser.personalWorkspace();
  const settings = await browser.put("/api/admin/settings", { pageTypes: { whiteboard: true } });
  expect(settings.statusCode, settings.body).toBe(200);
  const anon = new Client(app);
  const device = bearer((await signInDevice(anon, browser)).access_token);
  const personal = await browser.post("/api/tokens", { name: "Fixture import", workspaceIds: [workspaceId], readOnly: false, expiresInDays: null });
  expect(personal.statusCode, personal.body).toBe(200);

  const pageId = randomUUID();
  const archive = {
    format: "nibloft-surface",
    version: 1,
    pageId,
    pageType: "whiteboard",
    title: "Imported board",
    exportedAt: "2026-01-05T12:00:00.000Z",
    scopes: [{ id: pageId, kind: "board", order: "a0", height: null, paper: null }],
    items: [],
  };
  const json = { workspaceId, archive };
  const jsonPath = "/api/import/surface";
  const before = app.db.select().from(pages).all();
  for (const { headers, status, error } of [
    { headers: {}, status: 401, error: "unauthorized" },
    { headers: bearer(personal.json().token), status: 403, error: "token_not_allowed" },
    { headers: device, status: 403, error: "mobile_route_not_allowed" },
    { headers: { ...device, cookie: browser.cookie }, status: 403, error: "mobile_route_not_allowed" },
  ]) {
    const denied = await anon.post(jsonPath, json, headers);
    expect(denied.statusCode, denied.body).toBe(status);
    expect(denied.json().error).toBe(error);
  }
  expect(app.db.select().from(pages).all()).toEqual(before);

  const direct = await browser.post(jsonPath, json);
  expect(direct.statusCode, direct.body).toBe(201);
  expect(direct.json()).toEqual({ pageId: expect.any(String), pageType: "whiteboard" });

  const multipart = upload(workspaceId, JSON.stringify(archive), undefined, false, "board.nibloft-surface.json");
  const started = await anon.post("/api/import/files", multipart.body, {
    ...device,
    ...multipart.headers,
    "idempotency-key": timeOrderedId(),
    "x-nibloft-generation": mobileGeneration(app.db),
  });
  expect(started.statusCode, started.body).toBe(200);
  expect(started.json().job.status).toBe("running");
  await expect
    .poll(async () => {
      const res = await anon.request("GET", `/api/import/files?workspaceId=${workspaceId}`, undefined, device);
      return res.json().job;
    })
    .toMatchObject({ id: started.json().job.id, status: "done", report: { pages: 1 } });
  expect(
    app.db
      .select()
      .from(pages)
      .all()
      .filter((page) => page.workspaceId === workspaceId && page.pageType === "whiteboard"),
  ).toHaveLength(2);
});

it.each(roles)(
  "matches the browser for %s and rejects a revoked device on every inventoried route",
  async (role) => {
    app = await makeApp();
    const admin = await setupAdmin(app);
    const credentials = { name: role, email: "fixture@example.test", password: "fixture-user-password", locale: "en" as const };
    const browser = role === "administrator" ? admin : new Client(app);
    const guest = role.startsWith("guest");
    if (browser !== admin) {
      await createUser(app.db, { ...credentials, role: guest ? "guest" : "member" });
      expect((await browser.post("/api/auth/login", credentials)).statusCode).toBe(200);
    }
    const userId = await browser.id();
    const workspaceId = randomUUID();
    app.db.insert(workspaces).values({ id: workspaceId, name: "Team", kind: "shared" }).run();
    if (role === "owner" || role === "administrator" || role === "member") {
      app.db
        .insert(workspaceMembers)
        .values({ workspaceId, userId, role: role === "owner" ? "owner" : "editor" })
        .run();
    }
    const id = randomUUID();
    const templateId = randomUUID();
    const databaseId = randomUUID();
    const rowTemplateId = randomUUID();
    const [projectsId, projectId, itemId] = [randomUUID(), randomUUID(), randomUUID()];
    const column = { key: randomUUID(), ref: randomUUID(), project: randomUUID() };
    const numberBy = { relationPropertyId: column.project, keyPropertyId: column.key };
    app.db
      .insert(pages)
      .values([
        { id, workspaceId, title: "Destination" },
        { id: templateId, workspaceId, title: "Template", template: true },
        { id: databaseId, workspaceId, title: "Database", kind: "database", parentId: id, defaultTemplateId: rowTemplateId },
        { id: rowTemplateId, workspaceId, title: "Row template", kind: "row", parentId: databaseId, template: true },
        { id: projectsId, workspaceId, title: "Projects", kind: "database", parentId: id },
        { id: projectId, workspaceId, title: "Web", kind: "row", parentId: projectsId, props: { [column.key]: "WEB" } },
        { id: itemId, workspaceId, title: "Item", kind: "row", parentId: databaseId, props: { [column.ref]: 5, [column.project]: [projectId] } },
      ])
      .run();
    app.db
      .insert(databaseProperties)
      .values([
        { id: column.key, databaseId: projectsId, name: "Key", type: "text" },
        { id: column.ref, databaseId, name: "ID", type: "unique_id", config: { prefix: "TASK" } },
        { id: column.project, databaseId, name: "Project", type: "relation", config: { databaseId: projectsId } },
      ])
      .run();
    app.db.insert(itemKeys).values({ propertyId: column.ref, key: "5", number: 5, pageId: itemId }).run();
    recordSnapshot(app.db, id, { content: { type: "doc", content: [{ type: "paragraph" }] }, force: true });
    const versionId = app.db.$client.prepare("SELECT id FROM page_snapshots WHERE page_id = ?").pluck().get(id) as string;
    if (role === "guest group") {
      app.db.insert(groups).values({ id: "fixture-group", name: "Editors" }).run();
      app.db.insert(groupMembers).values({ groupId: "fixture-group", userId }).run();
      app.db
        .insert(pageGroupPermissions)
        .values([id, templateId].map((pageId) => ({ pageId, groupId: "fixture-group", role: "editor" as const })))
        .run();
    } else if (role === "guest direct" || role === "viewer" || role === "commenter" || role === "editor") {
      const pageRole = role === "guest direct" ? "editor" : role;
      app.db
        .insert(pagePermissions)
        .values([id, templateId].map((pageId) => ({ pageId, userId, role: pageRole })))
        .run();
    }
    const anon = new Client(app);
    const token = bearer((await signInDevice(anon, browser)).access_token);
    const revoked = bearer((await signInDevice(anon, browser)).access_token);
    const revokedId = (await anon.request("GET", PATH + "/current", undefined, revoked)).json().session.id as string;
    expect((await browser.delete(PATH + "/" + revokedId)).statusCode).toBe(204);
    const uploads = upload(workspaceId, "# Matrix upload", id);
    const before = await browser.request("POST", "/api/import/files", uploads.body, uploads.headers);
    const importId = before.statusCode === 200 ? (before.json().job.id as string) : "missing-job";
    if (before.statusCode === 200) {
      await expect.poll(async () => (await browser.get(`/api/import/files?workspaceId=${workspaceId}`)).json().job.status).toBe("done");
    }
    const schedule = { frequency: "daily", timeZone: "UTC", startDate: "2099-01-01", parentId: id };
    const routes = [...contentInventory].sort((a, b) => Number(a.browser === "POST /api/import/files") - Number(b.browser === "POST /api/import/files"));
    for (const row of routes) {
      const label = `${role} ${row.browser}`;
      const renderedBrowser = row.browserUrl
        .replace(":versionId", versionId)
        .replace(":propId", column.ref)
        .replace(":key", "task-5")
        .replace(":fileId", "00000000-0000-4000-8000-000000000000")
        .replace(
          ":id",
          row.browserUrl.includes("/databases/")
            ? databaseId
            : row.browserUrl.endsWith("/recurrence")
              ? templateId
              : row.browserUrl.startsWith("/api/workspaces/")
                ? workspaceId
                : row.browserUrl.endsWith("/undo")
                  ? importId
                  : id,
        );
      if (!row.device) {
        const denied = await anon.request(row.method, renderedBrowser, undefined, token);
        expect(denied.statusCode, label).toBe(403);
        expect(denied.json().error, label).toBe("mobile_route_not_allowed");
        continue;
      }
      const mobileUrl = row.device === row.browser ? renderedBrowser : row.device.split(" ")[1]!;
      let suffix = "";
      let legacyBody: unknown;
      let deviceBody: unknown;
      let extra: Record<string, string> = {};
      switch (row.browser) {
        case "GET /api/pages/:id/history":
          suffix = "?id=" + id;
          break;
        case "GET /api/pages/:id/history/:versionId":
          suffix = `?id=${id}&versionId=${versionId}`;
          break;
        case "POST /api/pages/:id/history/:versionId/restore": {
          const base = (await anon.request("GET", `${content}/history?id=${id}`, undefined, token)).json().revision;
          deviceBody = { id, versionId, revision: base ?? "0".repeat(43) };
          break;
        }
        case "POST /api/pages":
          legacyBody = deviceBody = { workspaceId, title: "Copied", parentId: id, templateId, linkInParent: false };
          break;
        case "POST /api/pages/:id/apply-template":
          legacyBody = { templateId };
          deviceBody = { id, templateId };
          break;
        case "PUT /api/pages/:id/recurrence":
          legacyBody = deviceBody = schedule;
          break;
        case "GET /api/databases/:id":
        case "POST /api/databases/:id/rows":
          suffix = "?databaseId=" + databaseId;
          if (row.method === "POST") legacyBody = deviceBody = { templateId: rowTemplateId };
          break;
        case "PUT /api/databases/:id/default-template":
          legacyBody = deviceBody = { templateId: rowTemplateId };
          break;
        case "POST /api/databases/:id/import":
          legacyBody = deviceBody = { csv: "Name\nValue" };
          break;
        case "POST /api/databases/:id/import/keys":
          legacyBody = deviceBody = { csv: "Name,ID\nValue,TASK-9\nOther,TASK-5" };
          break;
        case "POST /api/databases/:id/presentation/preview":
          legacyBody = deviceBody = { document: { format: 1, layouts: [], properties: {} } };
          break;
        case "GET /api/databases/:id/properties/:propId/numbering":
          suffix = "?" + new URLSearchParams(numberBy);
          break;
        case "PUT /api/databases/:id/properties/:propId/meaning":
          legacyBody = deviceBody = { numberBy };
          break;
        case "PUT /api/databases/:id/structure":
          legacyBody = deviceBody = { related: true };
          break;
        case "PATCH /api/pages/:id/attachments/:fileId":
          legacyBody = deviceBody = { filename: "Renamed" };
          break;
        case "GET /api/import/files":
          suffix = "?workspaceId=" + workspaceId;
          break;
        case "POST /api/file-pages": {
          const pdf = upload(workspaceId, readFileSync(new URL("fixtures/rent.pdf", import.meta.url)), id, false, "rent.pdf", "file");
          legacyBody = deviceBody = pdf.body;
          extra = { ...pdf.headers, "idempotency-key": randomUUID() };
          break;
        }
        case "POST /api/import/files":
          legacyBody = deviceBody = uploads.body;
          extra = uploads.headers;
          break;
      }
      const onlineHeaders = { "idempotency-key": timeOrderedId(), "x-nibloft-generation": mobileGeneration(app.db) };
      const dead = await anon.request(row.method, mobileUrl + suffix, deviceBody, { ...revoked, ...extra, ...onlineHeaders });
      expect(dead.statusCode, label).toBe(401);
      expect(dead.json().error, label).toBe("session_revoked");

      const mobile = await anon.request(row.method, mobileUrl + suffix, deviceBody, { ...token, ...extra, ...onlineHeaders });
      if (row.browser === "POST /api/import/files" && mobile.statusCode === 200) {
        await expect.poll(async () => (await browser.get(`/api/import/files?workspaceId=${workspaceId}`)).json().job.status).toBe("done");
      }
      const web = await browser.request(row.method, renderedBrowser + (mobileUrl === renderedBrowser ? suffix : ""), legacyBody, extra);
      expect(mobile.statusCode, `${label}: ${mobile.body}`).toBe(web.statusCode);
      if (row.browser === "POST /api/import/files" && web.statusCode === 200) {
        await expect.poll(async () => (await browser.get(`/api/import/files?workspaceId=${workspaceId}`)).json().job.status).toBe("done");
      }
      if (web.statusCode >= 400) {
        expect(mobile.json().error, label).toBe(web.json().error);
      } else if (sameAnswer.has(row.browser)) {
        expect(mobile.json(), label).toEqual(web.json());
      }
    }
  },
  30_000,
);
