import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { writeContent } from "../src/collab.js";
import { pages } from "../src/db/schema.js";
import { inviteUser, makeApp, setupAdmin } from "./helpers.js";

function countRequestStatements(app: FastifyInstance) {
  const context = new AsyncLocalStorage<string[]>();
  const prepare = app.db.$client.prepare.bind(app.db.$client);
  vi.spyOn(app.db.$client, "prepare").mockImplementation((statement) => {
    context.getStore()?.push(statement);
    return prepare(statement);
  });
  return async <T>(request: () => Promise<T>) => {
    const statements: string[] = [];
    const response = await context.run(statements, request);
    return { response, statements };
  };
}

it("bounds permission statements for hundreds of distinct page references", async () => {
  const app = await makeApp();
  try {
    const owner = await setupAdmin(app);
    const viewer = await inviteUser(app, owner, { name: "Viewer", email: "viewer@example.com", password: "viewer-password" });
    const privateSpace = await owner.personalWorkspace();
    const team = (await owner.post("/api/workspaces", { name: "Team" })).json().workspace.id;
    expect((await owner.put(`/api/workspaces/${team}/members`, { userId: await viewer.id(), role: "viewer" })).statusCode).toBe(200);
    const source = await owner.createPage(team, "Guide");
    const target = await owner.createPage(team, "Project");
    const ids = Array.from({ length: 500 }, (_, i) => ({ id: randomUUID(), workspaceId: i % 2 ? privateSpace : team, title: `Notes ${i}` }));
    app.db.insert(pages).values(ids).run();
    const references = ids.map(({ id, title }) => ({ type: "pageLink", attrs: { pageId: id, title } }));
    const paragraph = { type: "paragraph", content: [
      { type: "pageLink", attrs: { pageId: target, title: "Project" } }, { type: "text", text: " Read " }, ...references,
    ] };
    app.db.update(pages).set({ contentJson: { type: "doc", content: [paragraph] } }).where(eq(pages.id, source)).run();

    const measure = countRequestStatements(app);
    for (const [reader, url, bound] of [
      [viewer, `/api/pages/${target}/backlinks`, 18],
      [viewer, `/api/pages/${source}/content`, 18],
      [owner, `/api/pages/${source}/content`, 18],
      // Three of them check once more, at the end, that all of the archive may still be read.
      [viewer, `/api/pages/${source}/export`, 27],
    ] as const) {
      const { response, statements } = await measure(() => reader.get(url));
      expect(response.statusCode).toBe(200);
      expect(statements.length, url).toBeLessThanOrEqual(bound);
    }
  } finally {
    vi.restoreAllMocks();
    await app.close();
  }
});

it("uses one scratch full-text query for a batch of redacted search snippets", async () => {
  const app = await makeApp();
  try {
    const owner = await setupAdmin(app);
    const viewer = await inviteUser(app, owner, { name: "Viewer", email: "viewer@example.com", password: "viewer-password" });
    const ws = await owner.personalWorkspace();
    const team = (await owner.post("/api/workspaces", { name: "Team" })).json().workspace.id;
    expect((await owner.put(`/api/workspaces/${team}/members`, { userId: await viewer.id(), role: "viewer" })).statusCode).toBe(200);
    const hidden = await owner.createPage(ws, "Field notes");
    const rows = Array.from({ length: 50 }, (_, i) => ({ id: randomUUID(), workspaceId: team, title: `Entry ${i}` }));
    app.db.insert(pages).values(rows).run();
    for (const { id } of rows) {
      await writeContent(app.collab, app.db, id, { type: "doc", content: [{ type: "paragraph", content: [
        { type: "text", text: "Review" }, { type: "pageLink", attrs: { pageId: hidden, title: "Field notes" } }, { type: "text", text: " now" },
      ] }] });
    }
    const measure = countRequestStatements(app);
    let { response, statements } = await measure(() => viewer.get("/api/search?q=review&limit=50"));
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().results).toHaveLength(50);
    expect(response.body).not.toContain("Field notes");
    const scratch = () => statements.filter((statement) => statement.includes("FROM temp.reader_extract_fts WHERE"));
    expect(statements.length).toBeLessThanOrEqual(35);
    // What the viewer reads is what the index has.
    expect(scratch()).toHaveLength(0);
    ({ response, statements } = await measure(() => owner.get("/api/search?q=review&limit=50")));
    expect(response.json().results).toHaveLength(50);
    expect(response.body).toContain("ReviewField");
    expect(statements.length).toBeLessThanOrEqual(35);
    expect(scratch()).toHaveLength(1);
  } finally {
    vi.restoreAllMocks();
    await app.close();
  }
});
