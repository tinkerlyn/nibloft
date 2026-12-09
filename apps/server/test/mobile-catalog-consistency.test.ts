import type { FastifyInstance } from "fastify";
import { mobileCatalogSnapshotSchema, type MobileCatalogEntry } from "@nibloft/shared";
import { afterEach, expect, it } from "vitest";
import { catalogGuest, catalogMember, catalogSpace, ok } from "./fixtures/mobile-catalog.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const PATH = "/api/mobile/v1/catalog/snapshot";
let app: FastifyInstance | undefined;
afterEach(async () => {
  if (app) {
    await app.close();
    app.db.$client.close();
    app = undefined;
  }
});

type H = Record<string, string>;
async function req(anon: Client, headers: H, limit: number, cursor?: string | null) {
  return anon.request("GET", `${PATH}?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`, undefined, headers);
}
async function full(anon: Client, headers: H) {
  const entries: MobileCatalogEntry[] = [];
  let cursor: string | null = null;
  do {
    const body = mobileCatalogSnapshotSchema.parse(ok(await req(anon, headers, 500, cursor)));
    entries.push(...body.entries);
    cursor = body.nextCursor;
  } while (cursor);
  return entries;
}

async function world() {
  app = await makeApp();
  const admin = await setupAdmin(app);
  const anon = new Client(app);
  const m = await catalogMember(app, admin, "Member");
  const mid = await m.id();
  const t = await catalogSpace(admin, "Team");
  const t3 = await catalogSpace(admin, "Third");
  const priv = await catalogSpace(admin, "Private");
  const x = await catalogSpace(admin, "External");
  const g = await catalogSpace(admin, "Grouped");
  ok(await admin.put(`/api/workspaces/${t}/members`, { userId: mid, role: "editor" }));
  ok(await admin.put(`/api/workspaces/${t3}/members`, { userId: mid, role: "editor" }));
  const { group } = ok(await admin.post("/api/admin/groups", { name: "G" }));
  ok(await admin.put(`/api/admin/groups/${group.id}/members`, { userId: mid }));
  ok(await admin.put(`/api/workspaces/${g}/groups`, { groupId: group.id, role: "viewer" }));
  const pages: Record<string, string> = {};
  for (const name of ["a", "b", "c", "d", "e"]) pages[name] = await admin.createPage(t, `Team ${name}`);
  pages.a1 = await admin.createPage(t, "Team a1", pages.a!);
  pages.a2 = await admin.createPage(t, "Team a2", pages.a!);
  pages.trashed = await admin.createPage(t, "Already trashed");
  ok(await admin.delete(`/api/pages/${pages.trashed}`));
  pages.g1 = await admin.createPage(g, "Grouped page");
  pages.xHidden = await admin.createPage(x, "External hidden");
  pages.xShared = await admin.createPage(x, "External shared", pages.xHidden);
  pages.xChild = await admin.createPage(x, "External child", pages.xShared);
  pages.xGroupShared = await admin.createPage(x, "External group shared", pages.xHidden);
  pages.unrelated = await admin.createPage(priv, "Unrelated");
  pages.unrelated2 = await admin.createPage(priv, "Unrelated 2");
  ok(await admin.put(`/api/pages/${pages.xShared}/shares`, { userId: mid, role: "editor" }));
  ok(await admin.put(`/api/pages/${pages.xGroupShared}/group-shares`, { groupId: group.id, role: "viewer" }));
  for (let i = 0; i < 25; i++) await admin.createPage(t, `Filler ${i}`);
  const headers = bearer((await signInDevice(anon, m)).access_token);
  return { admin, anon, m, mid, t, t3, priv, x, g, group: group.id, pages, headers };
}

type W = Awaited<ReturnType<typeof world>>;
const scenarios: [string, (w: W) => Promise<unknown>][] = [
  ["create page", (w) => w.admin.createPage(w.t, "New")],
  ["rename", async (w) => ok(await w.admin.patch(`/api/pages/${w.pages.b}`, { title: "Renamed" }))],
  ["move within space", async (w) => ok(await w.admin.post(`/api/pages/${w.pages.c}/move`, { parentId: w.pages.a }))],
  ["move across spaces (access kept)", async (w) => ok(await w.admin.post(`/api/pages/${w.pages.a}/move`, { parentId: null, workspaceId: w.t3 }))],
  ["move out of reach", async (w) => ok(await w.admin.post(`/api/pages/${w.pages.a}/move`, { parentId: null, workspaceId: w.priv }))],
  ["move shared page under hidden root (reach lost)", async (w) => ok(await w.admin.post(`/api/pages/${w.pages.xChild}/move`, { parentId: w.pages.xHidden }))],
  ["reorder siblings", async (w) => ok(await w.admin.post(`/api/pages/${w.pages.e}/move`, { parentId: null, index: 0 }))],
  ["trash", async (w) => ok(await w.admin.delete(`/api/pages/${w.pages.a}`))],
  ["restore", async (w) => ok(await w.admin.post(`/api/pages/${w.pages.trashed}/restore`))],
  [
    "delete permanently",
    async (w) => {
      ok(await w.admin.delete(`/api/pages/${w.pages.a}`));
      ok(await w.admin.delete(`/api/pages/${w.pages.a}/permanent`));
    },
  ],
  ["role downgrade editor->viewer", async (w) => ok(await w.admin.put(`/api/workspaces/${w.t}/members`, { userId: w.mid, role: "viewer" }))],
  ["role upgrade editor->owner", async (w) => ok(await w.admin.put(`/api/workspaces/${w.t}/members`, { userId: w.mid, role: "owner" }))],
  ["removed from group", async (w) => ok(await w.admin.delete(`/api/admin/groups/${w.group}/members/${w.mid}`))],
  ["group share revoked", async (w) => ok(await w.admin.delete(`/api/pages/${w.pages.xGroupShared}/group-shares/${w.group}`))],
  ["group deleted", async (w) => ok(await w.admin.delete(`/api/admin/groups/${w.group}`))],
  ["share revoked", async (w) => ok(await w.admin.delete(`/api/pages/${w.pages.xShared}/shares/${w.mid}`))],
  ["share added", async (w) => ok(await w.admin.put(`/api/pages/${w.pages.unrelated}/shares`, { userId: w.mid, role: "viewer" }))],
  ["space deleted (member)", async (w) => ok(await w.admin.delete(`/api/workspaces/${w.t}`))],
  ["space deleted (share-only)", async (w) => ok(await w.admin.delete(`/api/workspaces/${w.x}`))],
  ["space renamed", async (w) => ok(await w.admin.patch(`/api/workspaces/${w.t}`, { name: "Team renamed" }))],
  ["unrelated move in another space", async (w) => ok(await w.admin.post(`/api/pages/${w.pages.unrelated2}/move`, { parentId: w.pages.unrelated }))],
  ["own favorite added", async (w) => ok(await w.m.put(`/api/favorites/${w.pages.b}`, {}))],
  ["own page visit", async (w) => ok(await w.m.get(`/api/pages/${w.pages.b}`))],
  ["own sidebar prefs", async (w) => ok(await w.m.put("/api/auth/me/sidebar", { hidden: ["shared"] }))],
  ["user promoted to admin", async (w) => ok(await w.admin.patch(`/api/admin/users/${w.mid}`, { role: "admin" }))],
];

const resets = new Set([
  "move out of reach",
  "move shared page under hidden root (reach lost)",
  "role downgrade editor->viewer",
  "role upgrade editor->owner",
  "removed from group",
  "group share revoked",
  "group deleted",
  "share revoked",
  "share added",
  "space deleted (member)",
  "user promoted to admin",
]);

it.each(scenarios)(
  "preserves the catalog paging outcome after %s",
  async (name, mutate) => {
    const w = await world();
    const reference = await full(w.anon, w.headers);
    const first = mobileCatalogSnapshotSchema.parse(ok(await req(w.anon, w.headers, 3)));
    expect(first.nextCursor).toBeTruthy();
    const collected = [...first.entries];
    await mutate(w);

    let cursor = first.nextCursor;
    if (resets.has(name)) {
      const res = await req(w.anon, w.headers, 3, cursor);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ error: "catalog_reset", reason: "grants_changed" });
      return;
    }
    while (cursor) {
      const body = mobileCatalogSnapshotSchema.parse(ok(await req(w.anon, w.headers, 3, cursor)));
      expect(body.watermark).toEqual(first.watermark);
      collected.push(...body.entries);
      cursor = body.nextCursor;
    }
    expect(collected).toEqual(reference);
  },
  20_000,
);

it("guest: guests switched off mid-snapshot", async () => {
  app = await makeApp();
  const admin = await setupAdmin(app);
  const anon = new Client(app);
  const space = await admin.personalWorkspace();
  const root = await admin.createPage(space, "Shared");
  for (let i = 0; i < 5; i++) await admin.createPage(space, `child ${i}`, root);
  const guest = await catalogGuest(app, admin, root);
  const headers = bearer((await signInDevice(anon, guest)).access_token);
  const first = mobileCatalogSnapshotSchema.parse(ok(await req(anon, headers, 2)));
  ok(await admin.put("/api/admin/settings", { allowGuests: false }));
  const res = await req(anon, headers, 2, first.nextCursor);
  expect(res.statusCode).toBe(401);
  expect(res.json()).toMatchObject({ error: "session_revoked" });
});
