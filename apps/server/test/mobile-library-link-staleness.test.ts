import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { mobileLibraryLinksPageSchema, type MobileLibraryLinksPage } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pages } from "../src/db/schema.js";
import { libraryLinkIndexer } from "../src/mobile/library/link-index.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { catalogMember, catalogSpace } from "./fixtures/mobile-catalog.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const prefix = "/api/mobile/v1";
let app: FastifyInstance;
let admin: Client;
let anon: Client;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});
afterEach(async () => {
  await app.close();
  vi.useRealTimers();
  app.db.$client.close();
  rmSync(app.config.dataDir, { recursive: true, force: true });
});
const json = (r: LightMyRequestResponse, status = 200) => {
  expect(r.statusCode, r.body).toBe(status);
  return r.json();
};
type Auth = ReturnType<typeof bearer>;
const signIn = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
const doc = (...ids: string[]) => ({
  type: "doc",
  content: [{ type: "paragraph", content: ids.map((pageId) => ({ type: "pageMention", attrs: { pageId } })) }],
});
const setBody = (id: string, ...targets: string[]) =>
  app.db
    .update(pages)
    .set({ contentJson: doc(...targets) })
    .where(eq(pages.id, id))
    .run();
const index = () => libraryLinkIndexer(app.db)(100_000, Infinity);

type Link = Extract<MobileLibraryLinksPage["changes"][number], { op: "upsert" }>["link"];
class Replica {
  links = new Map<string, Link>();
  cursor?: MobileLibraryLinksPage["cursor"];
  constructor(private auth: Auth) {}
  resets = 0;
  async sync() {
    for (;;) {
      const r = await anon.post(prefix + "/library/links", { cursor: this.cursor, limit: 2 }, this.auth);
      if (r.statusCode === 409) {
        this.resets++;
        this.cursor = undefined;
        this.links.clear();
        continue;
      }
      const page = mobileLibraryLinksPageSchema.parse(json(r));
      for (const c of page.changes) {
        if (c.op === "upsert") this.links.set(c.link.id, c.link);
        else this.links.delete(c.id);
      }
      this.cursor = page.cursor;
      if (!page.more) return this;
    }
  }
  view() {
    return [...this.links.values()].map((l) => `${l.source}->${l.target}:${l.graph}:${l.backlink}`).sort();
  }
}
// Ground truth: a fresh stream from a session that is restarted each time (start replaces the same session).
async function truth(auth: Auth) {
  const r = new Replica(auth);
  return (await r.sync()).view();
}

it("member reader: children, moves into/out of reach, grants and ancestors keep the replica exact", async () => {
  const reader = await catalogMember(app, admin, "Reader");
  const readerId = await reader.id();
  const mine = await catalogSpace(admin, "Mine");
  const priv = await catalogSpace(admin, "Private");
  json(await admin.put(`/api/workspaces/${mine}/members`, { userId: readerId, role: "editor" }));
  const p = await admin.createPage(mine, "P");
  const q = await admin.createPage(mine, "Q");
  setBody(q, p);
  const hidden = await admin.createPage(priv, "Hidden");
  const hiddenChild = await admin.createPage(priv, "Hidden child", hidden);
  index();
  const auth = await signIn(reader);
  const oracle = await signIn(reader);
  const live = await new Replica(auth).sync();
  expect(live.view()).toEqual(await truth(oracle));
  const steps: [string, () => Promise<unknown> | unknown][] = [
    ["child created under readable P", () => admin.createPage(mine, "C", p)],
    ["unreadable page moved into readable P", async () => json(await admin.post(`/api/pages/${hiddenChild}/move`, { workspaceId: mine, parentId: p }))],
    [
      "readable page moved out to unreadable space",
      async () => json(await admin.post(`/api/pages/${hiddenChild}/move`, { workspaceId: priv, parentId: hidden })),
    ],
    ["readable P trashed", async () => json(await admin.delete(`/api/pages/${p}`))],
    ["readable P restored", async () => json(await admin.post(`/api/pages/${p}/restore`, {}))],
    ["share on unreadable Hidden granted", async () => json(await admin.put(`/api/pages/${hidden}/shares`, { userId: readerId, role: "viewer" }))],
    ["share on Hidden revoked", async () => json(await admin.delete(`/api/pages/${hidden}/shares/${readerId}`))],
    ["membership removed", async () => json(await admin.delete(`/api/workspaces/${mine}/members/${readerId}`))],
  ];
  const failures: string[] = [];
  for (const [label, step] of steps) {
    await step();
    index();
    await live.sync();
    const expected = await truth(oracle);
    if (JSON.stringify(live.view()) !== JSON.stringify(expected))
      failures.push(`${label}: live ${JSON.stringify(live.view())} vs fresh ${JSON.stringify(expected)}`);
  }
  expect(failures).toEqual([]);
  expect(live.resets).toBe(0);
});

it("shared-page reader: unreadable ancestor trash/restore/move, sibling grants and child lists keep the replica exact", async () => {
  const reader = await catalogMember(app, admin, "Reader");
  const readerId = await reader.id();
  const priv = await catalogSpace(admin, "Private");
  const other = await catalogSpace(admin, "Other private");
  const g = await admin.createPage(priv, "G");
  const u = await admin.createPage(priv, "U", g);
  const s = await admin.createPage(priv, "S", u);
  const sc = await admin.createPage(priv, "S child", s);
  setBody(s, sc);
  const loose = await admin.createPage(priv, "Loose");
  json(await admin.put(`/api/pages/${s}/shares`, { userId: readerId, role: "viewer" }));
  index();
  const auth = await signIn(reader);
  const oracle = await signIn(reader);
  const live = await new Replica(auth).sync();
  expect(live.view().length).toBeGreaterThan(0);
  expect(live.view()).toEqual(await truth(oracle));
  const steps: [string, () => Promise<unknown> | unknown][] = [
    ["unreadable grandparent G trashed", async () => json(await admin.delete(`/api/pages/${g}`))],
    ["G restored", async () => json(await admin.post(`/api/pages/${g}/restore`, {}))],
    ["unreadable parent U moved to another space", async () => json(await admin.post(`/api/pages/${u}/move`, { workspaceId: other, parentId: null }))],
    ["new child under S", () => admin.createPage(other, "S child 2", s)],
    ["unreadable Loose moved under S (enters reach)", async () => json(await admin.post(`/api/pages/${loose}/move`, { workspaceId: other, parentId: s }))],
    ["Loose moved back out of S", async () => json(await admin.post(`/api/pages/${loose}/move`, { workspaceId: priv, parentId: null }))],
    [
      "U permanently deleted (cascades S)",
      async () => {
        json(await admin.delete(`/api/pages/${u}`));
        json(await admin.delete(`/api/pages/${u}/permanent`));
      },
    ],
  ];
  const failures: string[] = [];
  for (const [label, step] of steps) {
    await step();
    index();
    await live.sync();
    const expected = await truth(oracle);
    if (JSON.stringify(live.view()) !== JSON.stringify(expected))
      failures.push(`${label}: live ${JSON.stringify(live.view())} vs fresh ${JSON.stringify(expected)}`);
  }
  expect(failures).toEqual([]);
  expect(live.resets).toBe(0);
});

it("synced block host change moves the backlink source", async () => {
  const space = await admin.personalWorkspace();
  const a = await admin.createPage(space, "Host A");
  const b = await admin.createPage(space, "Host B");
  const t = await admin.createPage(space, "Target");
  app.db
    .insert(pages)
    .values({ id: "sync-block", workspaceId: space, parentId: a, kind: "block", title: "", contentJson: doc(t) })
    .run();
  index();
  const auth = await signIn(admin);
  const oracle = await signIn(admin);
  const live = await new Replica(auth).sync();
  expect(live.view()).toContain(`${a}->${t}:null:true`);
  app.db.update(pages).set({ parentId: b }).where(eq(pages.id, "sync-block")).run();
  index();
  await live.sync();
  expect(live.view()).toEqual(await truth(oracle));
  expect(live.view()).toContain(`${b}->${t}:null:true`);
});
