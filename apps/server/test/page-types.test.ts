import { createHash, randomUUID } from "node:crypto";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { cleanOrphanFiles } from "../src/attachments.js";
import { appendContent, editContent, setProsemirrorJSON, writeContent } from "../src/collab.js";
import { attachments, filePageBodies, pages, syncLinks } from "../src/db/schema.js";
import { createFilePage } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { applyChanges, changesSince } from "../src/sync.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
let workspace: string;
let userId: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  workspace = await admin.personalWorkspace();
  userId = await admin.id();
});

afterEach(async () => {
  await app.close();
});

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

function problem(response: LightMyRequestResponse, error: string, status = 409) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json()).toMatchObject({ error, message: expect.any(String) });
  return response.json();
}

const pageRoute = (id: string) => `/api/pages/${id}`;
const getBody = (id: string, client = admin) => client.get(`${pageRoute(id)}/body`);
const enableFile = () => admin.put("/api/admin/settings", { pageTypes: { file: true } }).then(ok);
const pdf = Buffer.from("%PDF-1.4\n%%EOF\n");

async function stagePdf() {
  const attachment = {
    id: randomUUID(),
    filename: "Lecture.pdf",
    size: pdf.length,
    mimeType: "application/pdf" as const,
    sha256: createHash("sha256").update(pdf).digest("hex"),
    pageCount: 1,
  };
  await fileStore(app.config.dataDir).putBuffer(attachment.id, pdf, attachment.mimeType);
  return attachment;
}

async function makeFile(parentId: string | null = null, kind: "page" | "row" = "page", title = "Lecture", space = workspace) {
  await enableFile();
  const attachment = await stagePdf();
  const page = await createFilePage(app.db, app.config.dataDir, { id: randomUUID(), workspaceId: space, parentId, kind, title, userId, attachment });
  return { id: page.id, attachment };
}

function insertTyped(pageType: string, parentId: string | null = null) {
  const id = randomUUID();
  app.db
    .insert(pages)
    .values({ id, workspaceId: workspace, parentId, pageType, title: `Typed ${pageType}`, createdBy: userId })
    .run();
  return id;
}

function untouched(id: string) {
  const row = app.db.select().from(pages).where(eq(pages.id, id)).get();
  expect(row).toMatchObject({ contentState: null, contentJson: null, contentText: null });
}

async function database(space = workspace) {
  return ok(await admin.post("/api/databases", { workspaceId: space, title: "Lessons" })).database;
}

async function bearer(readOnly: boolean) {
  const { token } = ok(await admin.post("/api/tokens", { name: "Reader", workspaceIds: [workspace], readOnly, expiresInDays: null }));
  return { authorization: `Bearer ${token}` };
}

describe("page types", () => {
  it("preserves document pages, rows, templates, Home and synced blocks", async () => {
    const doc = await admin.createPage(workspace, "Notes");
    const db = await database();
    const row = ok(await admin.post(`/api/databases/${db.id}/rows`, { title: "Row", markdown: "Legacy row content." })).row;
    const template = await admin.createPage(workspace, "Template");
    ok(await admin.patch(pageRoute(template), { template: true }));
    const home = ok(await admin.get("/api/home")).pageId;
    const block = ok(await admin.post(`${pageRoute(doc)}/synced-blocks`, { content: [{ type: "paragraph", content: [{ type: "text", text: "Shared" }] }] })).id;
    for (const id of [doc, row.id, template, home]) {
      expect(ok(await admin.get(pageRoute(id))).page.pageType).toBe("document");
      expect(ok(await getBody(id))).toEqual({ pageType: "document", schemaVersion: 1, content: `${pageRoute(id)}/content` });
    }
    for (const id of [db.id, block]) {
      expect(ok(await admin.get(pageRoute(id))).page.pageType).toBeNull();
      expect(ok(await getBody(id))).toEqual({ pageType: null, schemaVersion: 1, unsupported: true });
    }
    expect(ok(await admin.get(`${pageRoute(row.id)}/content`)).markdown).toContain("Legacy row content.");
    expect(ok(await admin.get(`/api/synced-blocks/${block}`)).block.content.content[0].content[0].text).toBe("Shared");
    expect(ok(await admin.get("/api/pages/templates")).pages).toContainEqual(expect.objectContaining({ id: template, pageType: "document" }));
  });

  it("discovers supported formats and creation switches through sessions and read-only tokens", async () => {
    const supported = ["document", "file", "notebook", "whiteboard"];
    const endpoint = "/api/capabilities";
    problem(await new Client(app).get(endpoint), "unauthorized", 401);
    expect(ok(await admin.get(endpoint))).toMatchObject({
      pageTypes: { supported, creatable: ["document"] },
      surfaceSync: { schemaVersion: 1, incarnation: expect.stringMatching(/^[0-9a-f]{32}$/) },
    });
    const attachment = await stagePdf();
    const id = randomUUID();
    await expect(
      createFilePage(app.db, app.config.dataDir, { id, workspaceId: workspace, parentId: null, kind: "page", title: "", userId, attachment }),
    ).rejects.toMatchObject({
      code: "page_type_disabled",
    });
    expect(app.db.select().from(pages).where(eq(pages.id, id)).get()).toBeUndefined();
    expect(app.db.select().from(attachments).where(eq(attachments.id, attachment.id)).get()).toBeUndefined();
    problem(await admin.post("/api/pages", { workspaceId: workspace, pageType: "file" }), "page_type_disabled");
    ok(await admin.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true } }));
    const settings = await enableFile();
    expect(settings.settings.pageTypes).toEqual({ notebook: true, whiteboard: true, file: true });
    expect(ok(await new Client(app).request("GET", endpoint, undefined, await bearer(true)))).toMatchObject({ pageTypes: { supported, creatable: supported } });
    problem(await admin.post("/api/pages", { workspaceId: workspace, pageType: "file" }), "unsupported_page_type");
  });

  it("describes a File row's original and intersects actions with role, token and object state", async () => {
    const db = await database();
    const { id, attachment } = await makeFile(db.id, "row");
    const descriptor = {
      pageType: "file",
      schemaVersion: 1,
      revision: 1,
      attachmentId: attachment.id,
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      sha256: attachment.sha256,
      size: attachment.size,
      pageCount: 1,
    };
    expect(ok(await getBody(id))).toEqual({ ...descriptor, actions: ["download", "annotate"] });
    const alice = await inviteUser(app, admin, { email: "alice@example.test", name: "Alice", password: "alice-password" });
    problem(await getBody(id, alice), "not_found", 404);
    for (const role of ["viewer", "commenter", "editor"]) {
      ok(await admin.put(`${pageRoute(id)}/shares`, { userId: await alice.id(), role }));
      expect(ok(await getBody(id, alice))).toEqual({ ...descriptor, actions: role === "viewer" ? ["download"] : ["download", "annotate"] });
    }
    const invite = ok(await admin.post(`${pageRoute(id)}/guests`, { email: "guest@example.test", role: "commenter" }));
    const guest = new Client(app);
    ok(
      await guest.post(`/api/invitations/${invite.url.split("/invite/")[1]}/accept`, {
        name: "Guest",
        email: "guest@example.test",
        password: "guest-password",
      }),
    );
    problem(await guest.get(`/api/databases/${db.id}`), "not_found", 404);
    expect(ok(await guest.get(`/api/databases/${db.id}/rows/${id}`)).row.pageType).toBe("file");
    expect(ok(await getBody(id, guest))).toEqual({ ...descriptor, actions: ["download", "annotate"] });
    expect(ok(await new Client(app).request("GET", `${pageRoute(id)}/body`, undefined, await bearer(true))).actions).toEqual(["download"]);
    ok(await admin.patch(pageRoute(id), { locked: true }));
    ok(await admin.put("/api/admin/settings", { pageTypes: { file: false } }));
    expect(ok(await getBody(id, guest))).toEqual({ ...descriptor, actions: ["download"] });
    await fileStore(app.config.dataDir).remove(attachment.id);
    expect(ok(await getBody(id))).toEqual({ ...descriptor, actions: [] });
  });

  it.each(["file", "notebook", "whiteboard", "future-format"])("guards document-only surfaces for %s", async (pageType) => {
    const id = pageType === "file" ? (await makeFile()).id : insertTyped(pageType);
    const route = pageRoute(id);
    const template = await admin.createPage(workspace, "Seed template");
    const moving = await admin.createPage(workspace, "Move me");
    ok(await admin.patch(pageRoute(template), { template: true }));
    const failures: { method: string; path: string; data?: unknown; error?: string }[] = [
      { method: "GET", path: `${route}/content` },
      { method: "POST", path: `${route}/content`, data: { markdown: "bad" } },
      { method: "PUT", path: `${route}/content`, data: { markdown: "bad" } },
      { method: "GET", path: `${route}/history` },
      { method: "GET", path: `${route}/history/old` },
      { method: "POST", path: `${route}/history/old/restore` },
      { method: "POST", path: `${route}/apply-template`, data: { templateId: template } },
      { method: "PATCH", path: route, data: { template: true } },
      { method: "PATCH", path: route, data: { pageType: "document" }, error: "page_type_immutable" },
      ...(pageType === "future-format" ? [{ method: "POST", path: `${route}/duplicate` }] : []),
      { method: "POST", path: "/api/pages", data: { workspaceId: workspace, parentId: id }, error: "page_type_leaf" },
      { method: "POST", path: "/api/databases", data: { workspaceId: workspace, parentId: id }, error: "page_type_leaf" },
      { method: "POST", path: `${pageRoute(moving)}/move`, data: { parentId: id }, error: "page_type_leaf" },
      { method: "POST", path: `${route}/synced-blocks`, data: {} },
      { method: "POST", path: `${route}/comments`, data: { body: "Note", anchor: { start: "a", end: "b" } } },
    ];
    for (const { method, path, data, error } of failures) {
      const result = problem(await admin.request(method, path, data), error ?? "unsupported_page_type");
      if (!error) expect(result).toMatchObject({ pageType, body: `${route}/body` });
      untouched(id);
    }
    const doc = { type: "doc", content: [{ type: "paragraph" }] };
    for (const write of [
      () => writeContent(app.collab, app.db, id, doc),
      () => appendContent(app.collab, app.db, id, doc.content),
      () => editContent(app.collab, app.db, id, () => undefined),
    ]) {
      await expect(write()).rejects.toMatchObject({ code: "unsupported_page_type" });
      untouched(id);
    }
    expect(() =>
      app.db
        .update(pages)
        .set({ contentState: Buffer.from([1]) })
        .where(eq(pages.id, id))
        .run(),
    ).toThrow("unsupported_page_type");
    untouched(id);
    expect(ok(await admin.get(route)).page.pageType).toBe(pageType);
    if (pageType === "future-format") expect(ok(await getBody(id))).toEqual({ pageType, schemaVersion: 1, unsupported: true });
    else if (pageType !== "file") problem(await getBody(id), "surface_body_unavailable");
    ok(await admin.post(`${route}/comments`, { body: "Whole-page comment" }));
    problem(await admin.get(`/api/synced-blocks/${id}`), "not_found", 404);
    problem(await new Client(app).get(`${route}/content`), "unauthorized", 401);
  });

  it("refuses a duplicate containing an unsupported typed descendant before creating anything", async () => {
    const root = await admin.createPage(workspace, "Parent");
    await makeFile(root);
    insertTyped("future-format", root);
    const count = () => app.db.$client.prepare("SELECT count(*) AS n FROM pages").get();
    const before = count();
    problem(await admin.post(`${pageRoute(root)}/duplicate`), "unsupported_page_type");
    expect(count()).toEqual(before);
  });

  it("indexes typed titles and cells without creating document-backed records", async () => {
    const db = await database();
    const prop = ok(await admin.post(`/api/databases/${db.id}/properties`, { name: "Course", type: "text" })).property.id;
    const { id } = await makeFile(db.id, "row", "Oceanophysics");
    ok(await admin.patch(`/api/databases/${db.id}/rows/${id}`, { values: { [prop]: "Thermocline" } }));
    problem(await admin.patch(`/api/databases/${db.id}/rows/${id}`, { pageType: "document" }), "page_type_immutable");
    for (const [q, match] of [
      ["Oceanophysics", "title"],
      ["Thermocline", "cells"],
    ]) {
      const results = ok(await admin.get(`/api/search?q=${q}&kind=row`)).results;
      expect(results).toContainEqual(expect.objectContaining({ id, pageType: "file", match }));
    }
    const notebook = insertTyped("notebook");
    ok(await admin.get(pageRoute(notebook)));
    ok(await admin.put(`/api/favorites/${notebook}`, {}));
    for (const path of [`/api/workspaces/${workspace}/pages`, "/api/recent", "/api/favorites"]) {
      expect(ok(await admin.get(path)).pages).toContainEqual(expect.objectContaining({ id: notebook, pageType: "notebook" }));
    }
    expect(ok(await admin.get(`${pageRoute(notebook)}/backlinks`)).pages).toEqual([]);
    expect(ok(await admin.get(`/api/tasks?workspaceId=${workspace}`)).tasks).toEqual([]);
    const { feed } = ok(await admin.post(`/api/calendar-feeds/${notebook}/legacy-calendar`));
    problem(await new Client(app).get(new URL(feed.url).pathname), "not_found", 404);
    untouched(id);
    untouched(notebook);
  });

  it("uses the same guards from buttons and MCP", async () => {
    const id = (await makeFile()).id;
    const notebook = insertTyped("notebook");
    const whiteboard = insertTyped("whiteboard");
    const button = await admin.createPage(workspace, "Button");
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const client = new McpClient({ name: "test", version: "1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: await bearer(false) } }));
    try {
      for (const [pageId, pageType] of [
        [id, "file"],
        [notebook, "notebook"],
        [whiteboard, "whiteboard"],
      ] as const) {
        const content = {
          type: "doc",
          content: [
            { type: "buttonBlock", attrs: { id: "button", config: { steps: [{ type: "create_page", parentId: pageId, content: "Legacy content" }] } } },
          ],
        };
        ok(await admin.put(`${pageRoute(button)}/content`, { content }));
        problem(
          await admin.post("/api/buttons/run", { now: "2026-12-09T12:00", source: { kind: "block", pageId: button, blockId: "button" } }),
          "page_type_leaf",
        );
        untouched(pageId);
        for (const name of ["append_to_page", "replace_page_content"]) {
          const result = await client.callTool({ name, arguments: { pageId, markdown: "Legacy content" } });
          expect(result.isError).toBe(true);
          expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: expect.stringContaining(pageType) }));
          untouched(pageId);
        }
        const read = await client.callTool({ name: "read_page", arguments: { pageId } });
        const { text } = (read.content as { text: string }[])[0]!;
        expect(JSON.parse(text)).toMatchObject({ pageType, url: `http://localhost:3000/page/${pageId}`, explanation: expect.any(String) });
      }
      const db = await database();
      const prop = ok(await admin.post(`/api/databases/${db.id}/properties`, { name: "Course", type: "text" })).property.id;
      const row = await makeFile(db.id, "row");
      ok(await admin.patch(`/api/databases/${db.id}/rows/${row.id}`, { values: { [prop]: "Thermodynamics" } }));
      const read = await client.callTool({ name: "read_page", arguments: { pageId: row.id } });
      const { text } = (read.content as { text: string }[])[0]!;
      expect(JSON.parse(text)).toMatchObject({ pageType: "file", databaseId: db.id, values: { Course: "Thermodynamics" } });
    } finally {
      await client.close();
    }
  });

  it("refuses socket authentication, room loads and document stores", async () => {
    const ids = [(await makeFile()).id, insertTyped("notebook"), insertTyped("whiteboard")];
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    class CookieSocket extends WebSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols, { headers: { cookie: admin.cookie } });
        this.on("error", () => {});
      }
    }
    for (const id of ids) {
      const ydoc = new Y.Doc();
      setProsemirrorJSON(ydoc, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Legacy" }] }] });
      const ws = new HocuspocusProviderWebsocket({ url: `${base.replace("http", "ws")}/collab`, WebSocketPolyfill: CookieSocket });
      const provider = new HocuspocusProvider({ websocketProvider: ws, name: id, token: "session", document: ydoc });
      try {
        await new Promise<void>((resolve, reject) => {
          provider.on("authenticationFailed", () => resolve());
          provider.on("synced", ({ state }: { state: boolean }) => {
            if (state) reject(new Error("Typed room admitted a legacy client"));
          });
          provider.attach();
        });
        expect(app.collab.documents.has(id)).toBe(false);
        untouched(id);
        await expect(app.collab.openDirectConnection(id)).rejects.toMatchObject({ code: "unsupported_page_type" });
        untouched(id);
        const store = app.collab.configuration.onStoreDocument!;
        // A stale or internal room also hits the storage hook, bypassing normal admission.
        await store({ document: ydoc, documentName: id } as Parameters<typeof store>[0]);
        untouched(id);
      } finally {
        provider.destroy();
        ws.destroy();
        ydoc.destroy();
      }
    }
  });

  it("protects the File original from cover release, the cleaner and deletion until row purge", async () => {
    const db = await database();
    const { id, attachment } = await makeFile(db.id, "row");
    const file = `/api/attachments/${attachment.id}`;
    const route = pageRoute(id);
    expect(() => app.db.update(attachments).set({ pageId: db.id }).where(eq(attachments.id, attachment.id)).run()).toThrow(
      "immutable_file_page_attachment_owner",
    );
    expect(() => app.db.delete(attachments).where(eq(attachments.id, attachment.id)).run()).toThrow("FOREIGN KEY");
    ok(await admin.patch(route, { cover: file }));
    const { link } = ok(await admin.put(`${route}/public-link`, {}));
    const visitor = new Client(app);
    const publicPage = ok(await visitor.get(`/api/public/${link.token}/pages/${id}`)).page;
    expect(publicPage).toMatchObject({ pageType: "file", content: null, cover: null });
    expect(JSON.stringify(publicPage)).not.toContain(attachment.id);
    problem(await visitor.get(`/api/public/${link.token}/attachments/${attachment.id}`), "not_found", 404);
    ok(await admin.patch(route, { cover: null }));
    expect(await cleanOrphanFiles(app.db, app.config.dataDir)).toBe(0);
    expect((await admin.get(file)).rawPayload).toEqual(pdf);
    ok(await admin.delete(route));
    expect(ok(await admin.get(`/api/workspaces/${workspace}/trash`)).pages).toContainEqual(expect.objectContaining({ id, pageType: "file" }));
    ok(await admin.delete(pageRoute(db.id)));
    problem(await admin.post(`${route}/restore`), "row_database_unavailable");
    ok(await admin.post(`${pageRoute(db.id)}/restore`));
    ok(await admin.post(`${route}/restore`));
    expect(ok(await getBody(id)).attachmentId).toBe(attachment.id);
    ok(await admin.delete(route));
    ok(await admin.delete(`${route}/permanent`));
    expect(app.db.select().from(filePageBodies).where(eq(filePageBodies.pageId, id)).get()).toBeUndefined();
    expect(app.db.select().from(attachments).where(eq(attachments.id, attachment.id)).get()).toBeUndefined();
    expect(await fileStore(app.config.dataDir).size(attachment.id)).toBeNull();
  });

  it("purges File bodies when the containing database is permanently deleted", async () => {
    const db = await database();
    const { id, attachment } = await makeFile(db.id, "row");
    const wrongOwner = await stagePdf();
    app.db
      .insert(attachments)
      .values({ ...wrongOwner, pageId: db.id, createdBy: userId })
      .run();
    const badPageId = randomUUID();
    app.db.insert(pages).values({ id: badPageId, workspaceId: workspace, pageType: "file", createdBy: userId }).run();
    expect(() => app.db.insert(filePageBodies).values({ pageId: badPageId, attachmentId: wrongOwner.id }).run()).toThrow("invalid_file_page_body");
    problem(await getBody(badPageId), "file_body_unavailable");
    ok(await admin.delete(pageRoute(db.id)));
    ok(await admin.delete(`${pageRoute(db.id)}/permanent`));
    expect(app.db.select().from(filePageBodies).where(eq(filePageBodies.pageId, id)).get()).toBeUndefined();
    expect(app.db.select().from(attachments).where(eq(attachments.id, attachment.id)).get()).toBeUndefined();
    expect(await fileStore(app.config.dataDir).size(attachment.id)).toBeNull();
  });

  it("blocks both sync directions before acknowledging a cursor and preserves legacy document spaces", async () => {
    const typed = [insertTyped("notebook"), insertTyped("whiteboard"), (await makeFile()).id];
    const space = ok(await admin.post("/api/workspaces", { name: "Document space" })).workspace.id;
    const doc = await admin.createPage(space, "Notes");
    const typedSync = `/api/sync/${workspace}`;
    const plainSync = `/api/sync/${space}`;
    const batch = changesSince(app.db, space, 0, null).changes;
    const page = batch.find((c) => c.entity === "page" && !c.deleted && c.id === doc);
    if (!page || page.entity !== "page" || page.deleted) throw new Error("Missing sync fixture");
    const update = { ...page, data: { ...page.data, title: "Updated", fieldClock: { title: Date.now() + 10_000 } } };
    expect(ok(await admin.get(`${plainSync}/changes?since=0`)).changes).toContainEqual(expect.objectContaining({ id: doc }));
    const peer = "old-peer-test";
    expect(ok(await admin.post(`${plainSync}/push`, { peer, changes: [update] })).applied).toBe(1);
    expect(ok(await admin.get(pageRoute(doc))).page.title).toBe("Updated");
    problem(await admin.get(`${typedSync}/changes?since=100&caps=page-types-v1`), "sync_page_types_unsupported");
    for (const id of typed) {
      const legacyChange = { ...update, id, data: { ...update.data, id, workspaceId: workspace, kind: "database" as const, content: "AAA=" } };
      problem(await admin.post(`${typedSync}/push`, { peer, caps: ["page-types-v1"], changes: [legacyChange] }), "sync_page_types_unsupported");
      await expect(applyChanges(app.db, null, workspace, peer, [legacyChange])).rejects.toMatchObject({ code: "sync_page_types_unsupported" });
      untouched(id);
    }
    problem(
      await admin.post(`${plainSync}/push`, { peer, changes: [{ ...update, data: { ...update.data, pageType: "future-format" } }] }),
      "sync_page_types_unsupported",
    );
  });
});

describe("a space linked to a server by the desktop app", () => {
  it("refuses a new File page, which would stop the space's sync, and creates nothing", async () => {
    await enableFile();
    app.db
      .insert(syncLinks)
      .values({
        workspaceId: workspace,
        serverUrl: "http://server",
        clientId: "c",
        accessToken: "a",
        refreshToken: "r",
        accessExpiresAt: new Date(),
        peerId: "p",
      })
      .run();
    const attachment = await stagePdf();
    const id = randomUUID();
    await expect(
      createFilePage(app.db, app.config.dataDir, { id, workspaceId: workspace, parentId: null, kind: "page", title: "Slides", userId, attachment }),
    ).rejects.toMatchObject({ statusCode: 409, code: "page_type_space_synced" });
    expect(app.db.select().from(pages).where(eq(pages.id, id)).get()).toBeUndefined();
    expect(app.db.select().from(filePageBodies).all()).toHaveLength(0);
  });
});
