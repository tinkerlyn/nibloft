import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { mobileLibraryLinksPageSchema } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { pages, users } from "../src/db/schema.js";
import { libraryLinkIndexer } from "../src/mobile/library/link-index.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { catalogMember, catalogSpace } from "./fixtures/mobile-catalog.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

let app: FastifyInstance;
let admin: Client;
let anon: Client;
beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});
afterEach(async () => {
  await app.close();
  app.db.$client.close();
  rmSync(app.config.dataDir, { recursive: true, force: true });
});
const json = (r: LightMyRequestResponse) => {
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
};
const body = (...ids: string[]) => ({
  type: "doc",
  content: [{ type: "paragraph", content: ids.map((pageId) => ({ type: "pageMention", attrs: { pageId } })) }],
});

it("a snapshot for a shared page never names the unreadable parent, and never a trashed page, as a source", async () => {
  const outsider = await catalogMember(app, admin, "Outsider");
  const privateSpace = await catalogSpace(admin, "Private");
  const parent = await admin.createPage(privateSpace, "Unreadable parent");
  const shared = await admin.createPage(privateSpace, "Shared", parent);
  const child = await admin.createPage(privateSpace, "Child", shared);
  app.db
    .update(pages)
    .set({ contentJson: body(shared, child) })
    .where(eq(pages.id, parent))
    .run();
  const own = await outsider.personalWorkspace();
  const a = await outsider.createPage(own, "A");
  const trashed = await outsider.createPage(own, "Trashed");
  app.db
    .update(pages)
    .set({ contentJson: body(a) })
    .where(eq(pages.id, trashed))
    .run();
  json(await admin.put(`/api/pages/${shared}/shares`, { userId: await outsider.id(), role: "viewer" }));
  json(await outsider.delete(`/api/pages/${trashed}`));
  libraryLinkIndexer(app.db)(100_000, Infinity);
  const auth = bearer((await signInDevice(anon, outsider)).access_token);
  const page = mobileLibraryLinksPageSchema.parse(json(await anon.post("/api/mobile/v1/library/links", { limit: 256 }, auth)));
  const sources = page.changes.flatMap((c) => (c.op === "upsert" ? [c.link.source] : []));
  const targets = page.changes.flatMap((c) => (c.op === "upsert" ? [c.link.target] : []));
  expect(sources).toContain(shared); // the readable child edge
  expect(sources).not.toContain(parent);
  expect(targets).not.toContain(parent);
  expect(sources).not.toContain(trashed);
});

it("issues different IDs to two accounts reading the same edge", async () => {
  const member = await catalogMember(app, admin, "Reader");
  const space = await catalogSpace(admin, "Shared space");
  json(await admin.put(`/api/workspaces/${space}/members`, { userId: await member.id(), role: "viewer" }));
  const source = await admin.createPage(space, "Source");
  const target = await admin.createPage(space, "Target");
  app.db
    .update(pages)
    .set({ contentJson: body(target) })
    .where(eq(pages.id, source))
    .run();
  libraryLinkIndexer(app.db)(100_000, Infinity);
  const edgeId = async (browser: Client) => {
    const auth = bearer((await signInDevice(anon, browser)).access_token);
    const { changes } = mobileLibraryLinksPageSchema.parse(json(await anon.post("/api/mobile/v1/library/links", {}, auth)));
    const edge = changes.find((change) => change.op === "upsert" && change.link.source === source && change.link.target === target);
    expect(edge?.op).toBe("upsert");
    if (edge?.op === "upsert") return edge.link.id;
  };
  const first = await edgeId(admin);
  expect(await edgeId(member)).not.toBe(first);
  expect(await edgeId(admin)).toBe(first);
});

it("hides disabled creators on readable rows and Home outside the Library", async () => {
  const author = await catalogMember(app, admin, "DisabledCreator");
  const authorId = await author.id();
  const space = await admin.personalWorkspace();
  const home = json(await admin.get("/api/home")).pageId;
  const database = json(await admin.post("/api/databases", { workspaceId: space, title: "Database" })).database.id;
  const row = json(await admin.post(`/api/databases/${database}/rows`, { values: {} })).row.id;
  json(await admin.get(`/api/pages/${row}`));
  for (const id of [home, row]) app.db.update(pages).set({ createdBy: authorId, updatedBy: null }).where(eq(pages.id, id)).run();
  const auth = bearer((await signInDevice(anon, admin)).access_token);
  const names = async () => {
    const { entries } = json(await anon.request("GET", "/api/mobile/v1/catalog/snapshot?libraryMetadata=1", undefined, auth));
    return [home, row].map((id) => entries.find((entry: { id?: string }) => entry.id === id)?.library);
  };
  expect(await names()).toMatchObject([
    { createdByName: "DisabledCreator", updatedByName: "DisabledCreator" },
    { createdByName: "DisabledCreator", updatedByName: "DisabledCreator" },
  ]);
  app.db.update(users).set({ disabled: true }).where(eq(users.id, authorId)).run();
  expect(await names()).toMatchObject([
    { createdByName: null, updatedByName: null },
    { createdByName: null, updatedByName: null },
  ]);
});
