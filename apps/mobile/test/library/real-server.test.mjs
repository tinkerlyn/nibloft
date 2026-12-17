import { createHash, randomBytes } from "node:crypto";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { expect, it } from "vitest";
import { writeContent } from "../../../server/src/collab.ts";
import { catalogGuest, catalogMember, catalogSpace, ok } from "../../../server/test/fixtures/mobile-catalog.ts";
import { Client, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { apiError } from "../../src/connection/errors";
import { downloadWire } from "../../src/downloads/wire";
import { SyncEngine } from "../../src/sync";
import { fixture, hash } from "../downloads/fixtures";
import { advanceCatalogWindow } from "../fixtures/catalog-clock.mjs";

const prefix = "/api/mobile/v1";
const mention = (pageId, title) => ({ type: "pageMention", attrs: { pageId, title } });
const docs = (...blocks) => ({ type: "doc", content: blocks.map((content) => ({ type: "paragraph", content })) });
const sortIds = (pages) => pages.map(({ id }) => id).sort();
const sortLinks = (rows) => rows.map((row) => JSON.stringify([row.source, row.target, row.kind])).sort();

const orderedBacklinks = (rows) => rows.sort((a, b) => a.id.localeCompare(b.id));
async function neighborhood(discovery, page, children) {
  const edges = [];
  for (let offset = 0; offset !== null;) {
    const next = await discovery.graphLinks(page, offset, children);
    expect(next.status).toBe("ready");
    edges.push(...next.rows);
    offset = next.next;
  }
  return edges;
}

it("matches browser discovery for members and guest backlinks, and purges link rows on eviction, trash, move and revoke", async () => {
  const app = await makeApp();
  const temp = makeTestTempDir("nibloft-discovery-server-");
  const devices = [];
  try {
    const owner = await setupAdmin(app);
    const workspace = await catalogSpace(owner, "Discovery");
    const elsewhere = await catalogSpace(owner, "Elsewhere");
    const root = await owner.createPage(workspace, "Index");
    const child = await owner.createPage(workspace, "École", root);
    const source = await owner.createPage(workspace, "Notes", root);
    const partial = await owner.createPage(workspace, "Not downloaded", root);
    const revoked = await owner.createPage(elsewhere, "Revoked title");
    const hidden = await owner.createPage(elsewhere, "Never granted");
    const trashed = await owner.createPage(workspace, "Trashed source", root);
    const moved = await owner.createPage(workspace, "Moved source", root);
    const evicted = await owner.createPage(workspace, "Evicted source", root);
    const database = ok(await owner.post("/api/databases", { workspaceId: workspace, parentId: root, title: "Data" })).database.id;
    const row = ok(await owner.post(`/api/databases/${database}/rows`, { values: {} })).row.id;
    await owner.createPage(workspace, "In a database row", row);
    // Keep an authorized source whose embedded title must be concealed once the target grant ends.
    await writeContent(
      app.collab,
      app.db,
      root,
      docs(
        [mention(child, "École")],
        [mention(root, "Index")],
        [mention(trashed, "Trashed source")],
        [mention(moved, "Moved source")],
        [{ type: "text", text: "Grant", marks: [{ type: "link", attrs: { href: "/page/" + revoked } }] }],
        [mention(hidden, "Never granted")],
      ),
    );
    await writeContent(
      app.collab,
      app.db,
      source,
      docs([
        { type: "text", text: "Read this", marks: [{ type: "link", attrs: { href: "/page/" + root + "#ref" } }] },
        { type: "text", text: " and " },
        mention(child, "École"),
        { type: "text", text: " near " },
        mention(revoked, "Revoked title"),
      ]),
    );
    await writeContent(app.collab, app.db, partial, docs([mention(child, "École")]));
    for (const id of [revoked, trashed, moved, evicted]) await writeContent(app.collab, app.db, id, docs([mention(root, "Index")]));

    const member = await catalogMember(app, owner, "Member");
    const editor = await catalogMember(app, owner, "Editor");
    const viewer = await catalogMember(app, owner, "Viewer");
    const grouped = await catalogMember(app, owner, "Grouped");
    const guest = await catalogGuest(app, owner, root);
    const { group } = ok(await owner.post("/api/admin/groups", { name: "Library readers" }));
    ok(await owner.put(`/api/admin/groups/${group.id}/members`, { userId: await grouped.id() }));
    ok(await owner.put(`/api/workspaces/${workspace}/groups`, { groupId: group.id, role: "viewer" }));
    ok(await owner.put(`/api/workspaces/${workspace}/members`, { userId: await editor.id(), role: "editor" }));
    ok(await owner.put(`/api/workspaces/${workspace}/members`, { userId: await viewer.id(), role: "viewer" }));
    ok(await owner.put(`/api/pages/${root}/shares`, { userId: await member.id(), role: "viewer" }));
    for (const browser of [member, editor, viewer, guest]) {
      ok(await owner.put(`/api/pages/${revoked}/shares`, { userId: await browser.id(), role: "viewer" }));
    }
    ok(await owner.put(`/api/pages/${revoked}/group-shares`, { groupId: group.id, role: "viewer" }));

    const anon = new Client(app);
    for (const [label, browser] of Object.entries({ member, editor, viewer, grouped, guest })) {
      const session = await signInDevice(anon, browser);
      let offline = false;
      const request = async (method, path, body) => {
        if (offline) throw new Error("Offline fixture");
        const response = await anon.request(method, path, body, bearer(session.access_token));
        if (response.statusCode !== 200) throw apiError(response.statusCode, response.json());
        return response.json();
      };
      const wire = downloadWire(
        {
          async pinAccount() {
            return { request: async (path, { method = "GET", body } = {}) => ({ data: await request(method, path, body) }) };
          },
        },
        { issuer: "https://localhost:3000", userId: await browser.id(), instanceId: "0".repeat(32) },
        [],
        undefined,
        async (bytes) => hash(bytes),
      );
      const f = await fixture(temp, { accountId: await browser.id(), wire, at: Date.now() });
      const engine = SyncEngine.open(f.replica, {
        transport: {
          session: async () => (await request("GET", prefix + "/sessions/current")).session.id,
          snapshot: (cursor) => request("GET", prefix + "/catalog/snapshot" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : "")),
          changes: (body) => request("POST", prefix + "/catalog/changes", body),
          commands: (body) => request("POST", prefix + "/commands", body),
        },
        digest: async (text) => createHash("sha256").update(text).digest(),
        randomBytes,
      });
      const setOffline = (next) => {
        offline = next;
        f.network(next ? "offline" : "online");
      };
      devices.push({ f, engine, setOffline, label, browser });
      expect(await engine.sync()).toEqual({ phase: "idle" });
      for (const id of [root, child, source, revoked, trashed, moved, evicted]) await f.queue.pin({ kind: "page", id }, true);
      await f.queue.settled();
      expect(await f.queue.readDocument(source), label).toBeTruthy();
      setOffline(true);

      if (label !== "guest") {
        const web = ok(await browser.get("/api/pages/all")).pages;
        const local = await engine.discovery.catalog();
        expect(local.status, label).toBe("ready");
        expect(sortIds(local.pages), label).toEqual(sortIds(web));
        expect(
          local.pages.find(({ id }) => id === partial),
          label,
        ).toMatchObject({ downloaded: 0 });
        expect(local.pages.find(({ id }) => id === child)?.createdAt, label).toBe(web.find(({ id }) => id === child).createdAt);
        const graph = ok(await browser.get("/api/pages/graph"));
        expect(sortIds(local.pages), label).toEqual(sortIds(graph.nodes));
        const actual = await neighborhood(engine.discovery, root, true);
        expect(actual, label).toContainEqual({ source: root, target: child, kind: "child" });
        const link = (edge) => edge.source === root || edge.target === root;
        expect(sortLinks(actual), label).toEqual(sortLinks(graph.links.filter(link)));
        const mentionsOnly = await neighborhood(engine.discovery, root, false);
        expect(sortLinks(mentionsOnly), label).toEqual(sortLinks(graph.links.filter((edge) => link(edge) && edge.kind === "link")));
      }
      const rootBacklinks = (await engine.discovery.backlinks(root, 0)).rows.map(({ page }) => page.id);
      expect(rootBacklinks.sort(), label).toEqual([revoked, source, trashed, moved, evicted].sort());
      const known = (await engine.discovery.backlinks(child, 0)).rows.map(({ page, excerpt }) => ({ id: page.id, excerpt }));
      const expected = ok(await browser.get(`/api/pages/${child}/backlinks`)).pages;
      expect(
        expected.map(({ id }) => id),
        label,
      ).toContain(partial);
      expect(
        known.sort((a, b) => a.id.localeCompare(b.id)),
        label,
      ).toEqual(
        expected
          .filter(({ id }) => id !== partial)
          .map(({ id, excerpt }) => ({ id, excerpt }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      );
    }

    const stored = (f, id) => f.replica.read("SELECT page_id, target_id FROM discovery_links WHERE page_id = ? OR target_id = ?", [id, id]);
    for (const { f, label } of devices) {
      expect(await stored(f, hidden), label).toEqual([]);
      expect(await stored(f, trashed), label).toHaveLength(2);
      expect(await stored(f, moved), label).toHaveLength(2);
      expect(await stored(f, revoked), label).toHaveLength(3);
      expect(await stored(f, evicted), label).toEqual([{ page_id: evicted, target_id: root }]);
      await f.queue.removeDownloads({ kind: "page", id: evicted });
      await f.queue.settled();
      expect(await stored(f, evicted), label).toEqual([]);
      expect(await f.replica.read("SELECT key FROM sync_frames WHERE key = ?", ["page:" + evicted]), label).toHaveLength(1);
    }
    ok(await owner.delete(`/api/pages/${trashed}`));
    ok(await owner.post(`/api/pages/${moved}/move`, { parentId: null, workspaceId: elsewhere }));
    for (const browser of [member, editor, viewer, guest]) ok(await owner.delete(`/api/pages/${revoked}/shares/${await browser.id()}`));
    ok(await owner.delete(`/api/pages/${revoked}/group-shares/${group.id}`));
    for (const { engine, f, setOffline, label, browser } of devices) {
      const notifications = [];
      const stop = engine.discovery.subscribe((invalidate) => notifications.push(invalidate));
      setOffline(false);
      expect(await engine.signedIn(), label).toEqual({ phase: "idle" });
      setOffline(true);
      expect(notifications, label).toContain(true);
      stop();
      if (label !== "guest") {
        const local = await engine.discovery.catalog();
        expect(sortIds(local.pages), label).toEqual(sortIds(ok(await browser.get("/api/pages/all")).pages));
        expect(sortIds(local.pages), label).not.toContain(revoked);
        expect((await engine.discovery.graphLinks(source, 0, true)).rows, label).not.toContainEqual({ source, target: revoked, kind: "link" });
        expect((await engine.discovery.graphLinks(revoked, 0, true)).status, label).toBe("unavailable");
      }
      for (const id of [revoked, trashed, moved]) {
        expect(await stored(f, id), `${label}: ${id}`).toEqual([]);
        expect(await f.queue.readDocument(id), label).toBeNull();
      }
      const rootLinks = (await engine.discovery.backlinks(root, 0)).rows.map(({ page }) => page.id);
      expect(rootLinks, label).toEqual([source]);
      expect((await engine.discovery.backlinks(revoked, 0)).status, label).toBe("unavailable");

      const browserBacklinks = ok(await browser.get(`/api/pages/${child}/backlinks`)).pages.filter(({ id }) => id !== partial);
      const localBacklinks = (await engine.discovery.backlinks(child, 0)).rows.map(({ page, excerpt }) => ({ id: page.id, excerpt }));
      expect(browserBacklinks.find(({ id }) => id === source)?.excerpt, label).toBe("Read this and École near");
      expect(orderedBacklinks(localBacklinks), label).toEqual(orderedBacklinks(browserBacklinks.map(({ id, excerpt }) => ({ id, excerpt }))));
    }
    const { browser, engine, f, setOffline } = devices[0];
    ok(await owner.put(`/api/pages/${revoked}/shares`, { userId: await browser.id(), role: "viewer" }));
    const bodyFetches = f.calls.bodies.length;
    setOffline(false);
    advanceCatalogWindow();
    expect(await engine.signedIn()).toEqual({ phase: "idle" });
    setOffline(true);
    expect(await f.replica.read("SELECT page_id FROM discovery_links WHERE target_id = ? ORDER BY page_id", [revoked])).toEqual(
      [root, source].sort().map((page_id) => ({ page_id })),
    );
    expect(f.calls.bodies).toHaveLength(bodyFetches);
    const restored = (await engine.discovery.backlinks(child, 0)).rows.find(({ page }) => page.id === source);
    const browserBacklinks = ok(await browser.get(`/api/pages/${child}/backlinks`)).pages;
    expect(restored?.excerpt).toBe("Read this and École near Revoked title");
    expect(browserBacklinks.find(({ id }) => id === source)?.excerpt).toBe(restored?.excerpt);
  } finally {
    for (const { f } of devices) await f.close();
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(temp);
  }
});
