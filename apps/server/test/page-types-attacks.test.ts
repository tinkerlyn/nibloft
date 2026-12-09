import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { attachments, filePageBodies, pages } from "../src/db/schema.js";
import { createFilePage } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";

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

const ok = (r: LightMyRequestResponse) => {
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
};
const status = (r: LightMyRequestResponse) => `${r.statusCode} ${r.json().error ?? ""}`;
const pdf = Buffer.from("%PDF-1.4\n%%EOF\n");
const count = () => app.db.$client.prepare("SELECT count(*) AS n FROM pages").get();

async function makeFile(parentId: string | null = null, kind: "page" | "row" = "page", space = workspace) {
  ok(await admin.put("/api/admin/settings", { pageTypes: { file: true } }));
  const attachment = {
    id: randomUUID(),
    filename: "Lecture.pdf",
    size: pdf.length,
    mimeType: "application/pdf" as const,
    sha256: createHash("sha256").update(pdf).digest("hex"),
  };
  await fileStore(app.config.dataDir).putBuffer(attachment.id, pdf, attachment.mimeType);
  const page = await createFilePage(app.db, app.config.dataDir, { id: randomUUID(), workspaceId: space, parentId, kind, title: "Lecture", userId, attachment });
  return { id: page.id, attachment };
}
function insertTyped(pageType: string, parentId: string | null = null, kind: "page" | "row" = "page") {
  const id = randomUUID();
  app.db
    .insert(pages)
    .values({ id, workspaceId: workspace, parentId, kind, pageType, title: `Typed ${pageType}`, createdBy: userId })
    .run();
  return id;
}

describe("page types: attacks", () => {
  it("duplicating a row fails before writing when its type is switched off or cannot be copied yet", async () => {
    const db = ok(await admin.post("/api/databases", { workspaceId: workspace, title: "Lessons" })).database;
    const { id } = await makeFile(db.id, "row");
    const unsupported = insertTyped("future-format", db.id, "row");
    ok(await admin.put("/api/admin/settings", { pageTypes: { file: false } }));
    const before = count();
    expect(status(await admin.post(`/api/databases/${db.id}/rows/${id}/duplicate`))).toBe("409 page_type_disabled");
    expect(status(await admin.post(`/api/databases/${db.id}/rows/${unsupported}/duplicate`))).toBe("409 unsupported_page_type");
    expect(count()).toEqual(before);
  });

  it("import, Notion and inbox targets refuse a typed parent cleanly", async () => {
    const { id } = await makeFile();
    expect(status(await admin.put("/api/inbox/target", { target: { pageId: id, values: {} } }))).toBe("400 bad_target");
    expect(status(await admin.post("/api/import/notion", { workspaceId: workspace, parentId: id, token: "secret_xxxxxxxxxx" }))).toBe("409 page_type_leaf");
  });

  it("deletes spaces and their content holding File pages", async () => {
    const space = ok(await admin.post("/api/workspaces", { name: "Study" })).workspace.id;
    const parent = await admin.createPage(space, "Parent");
    const db = ok(await admin.post("/api/databases", { workspaceId: space, parentId: parent, title: "Lessons" })).database;
    const a = await makeFile(parent, "page", space);
    const b = await makeFile(db.id, "row", space);
    ok(await admin.delete(`/api/workspaces/${space}/content`));
    for (const f of [a, b]) {
      expect(app.db.select().from(filePageBodies).where(eq(filePageBodies.pageId, f.id)).get()).toBeUndefined();
      expect(app.db.select().from(attachments).where(eq(attachments.id, f.attachment.id)).get()).toBeUndefined();
    }
    const c = await makeFile(null, "page", space);
    ok(await admin.delete(`/api/workspaces/${space}`));
    expect(app.db.select().from(pages).where(eq(pages.id, c.id)).get()).toBeUndefined();
  });

  it("treats an explicit 'document' exactly like null", async () => {
    const id = insertTyped("document");
    ok(await admin.put(`/api/pages/${id}/content`, { markdown: "Hello" }));
    expect(ok(await admin.get(`/api/pages/${id}/content`)).markdown).toContain("Hello");
    expect(ok(await admin.get(`/api/pages/${id}/body`)).pageType).toBe("document");
    ok(await admin.patch(`/api/pages/${id}`, { template: true }));
    const child = ok(await admin.post("/api/pages", { workspaceId: workspace, parentId: id, title: "Child" })).page.id;
    expect(child).toBeTruthy();
    expect(ok(await admin.get(`/api/sync/${workspace}/changes?since=0`)).changes.length).toBeGreaterThan(0);
    // Sync may turn a page into a row and back: a stored 'document' must not abort that like a typed page would.
    const db = ok(await admin.post("/api/databases", { workspaceId: workspace, title: "Lessons" })).database;
    app.db.update(pages).set({ kind: "row", parentId: db.id, template: false }).where(eq(pages.id, child)).run();
    const explicit = insertTyped("document");
    app.db.update(pages).set({ kind: "row", parentId: db.id }).where(eq(pages.id, explicit)).run();
    expect(app.db.select({ kind: pages.kind }).from(pages).where(eq(pages.id, explicit)).get()?.kind).toBe("row");
  });

  it("an empty or odd type string is still typed, never a document", async () => {
    for (const type of ["", "Document", "DOCUMENT", " document"]) {
      const id = insertTyped(type);
      expect(status(await admin.put(`/api/pages/${id}/content`, { markdown: "x" }))).toBe("409 unsupported_page_type");
      expect(() =>
        app.db
          .update(pages)
          .set({ contentJson: { type: "doc" } })
          .where(eq(pages.id, id))
          .run(),
      ).toThrow("unsupported_page_type");
      // The plain text is the one content column a typed page may fill: its own store writes it, for search.
      app.db.update(pages).set({ contentText: "x" }).where(eq(pages.id, id)).run();
    }
  });

  it("raw trigger: structural kinds may not carry a type, typed rows may not be templates", async () => {
    const db = ok(await admin.post("/api/databases", { workspaceId: workspace, title: "Lessons" })).database;
    expect(() =>
      app.db.insert(pages).values({ id: randomUUID(), workspaceId: workspace, kind: "database", pageType: "document", createdBy: userId }).run(),
    ).toThrow("unsupported_page_type");
    expect(() =>
      app.db
        .insert(pages)
        .values({ id: randomUUID(), workspaceId: workspace, parentId: db.id, kind: "row", template: true, pageType: "file", createdBy: userId })
        .run(),
    ).toThrow("unsupported_page_type");
    const row = insertTyped("notebook", db.id, "row");
    expect(() => app.db.update(pages).set({ template: true }).where(eq(pages.id, row)).run()).toThrow("unsupported_page_type");
    expect(() => app.db.update(pages).set({ kind: "page", parentId: null }).where(eq(pages.id, row)).run()).toThrow("page_type_immutable");
    expect(() => app.db.update(pages).set({ pageType: null }).where(eq(pages.id, row)).run()).toThrow("page_type_immutable");
    // A plain document can still become a template.
    const doc = await admin.createPage(workspace, "Doc");
    ok(await admin.patch(`/api/pages/${doc}`, { template: true }));
  });

  it("a trashed typed page can be restored and moved but not given children", async () => {
    const { id } = await makeFile();
    const doc = await admin.createPage(workspace, "Doc");
    ok(await admin.post(`/api/pages/${id}/move`, { parentId: doc }));
    ok(await admin.delete(`/api/pages/${id}`));
    ok(await admin.post(`/api/pages/${id}/restore`));
    expect(ok(await admin.get(`/api/pages/${id}/body`)).pageType).toBe("file");
    expect(status(await admin.post(`/api/pages/${doc}/move`, { parentId: id }))).toBe("409 page_type_leaf");
  });

  it("a plain row restore while its database is live still works", async () => {
    const db = ok(await admin.post("/api/databases", { workspaceId: workspace, title: "Lessons" })).database;
    const row = ok(await admin.post(`/api/databases/${db.id}/rows`, { title: "R" })).row;
    ok(await admin.delete(`/api/pages/${row.id}`));
    ok(await admin.post(`/api/pages/${row.id}/restore`));
  });

  it("the error examples in docs/PAGE_TYPES.md are what the server answers", async () => {
    const doc = fs.readFileSync(new URL("../../../docs/PAGE_TYPES.md", import.meta.url), "utf8");
    ok(await admin.patch("/api/auth/me", { locale: "en" }));
    const blocks = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]!));
    const capabilities = blocks.find((b) => b.pageTypes);
    expect(ok(await admin.get("/api/capabilities"))).toEqual({
      ...capabilities,
      surfaceSync: { ...capabilities.surfaceSync, incarnation: expect.stringMatching(/^[a-f0-9]{32}$/) },
    });
    const { id } = await makeFile();
    const unsupported = blocks.find((b) => b.error === "unsupported_page_type");
    const answer = (await admin.put(`/api/pages/${id}/content`, { markdown: "x" })).json();
    expect(answer).toEqual({ ...unsupported, body: `/api/pages/${id}/body` });
    const sync = blocks.find((b) => b.error === "sync_page_types_unsupported");
    expect((await admin.get(`/api/sync/${workspace}/changes?since=0`)).json()).toEqual(sync);
    expect(Object.keys(ok(await admin.get(`/api/pages/${id}/body`))).sort()).toEqual(
      Object.keys(blocks.find((b) => b.pageType === "file"))
        .filter((k) => k !== "pageCount")
        .sort(),
    );
  });
});
