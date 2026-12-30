import { createHash, randomBytes } from "node:crypto";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { expect, it, vi } from "vitest";
import { writeContent } from "../../../server/src/collab.ts";
import { libraryLinkIndexer } from "../../../server/src/mobile/library/link-index.ts";
import { libraryMetadataPublisher } from "../../../server/src/mobile/library/metadata.ts";
import { catalogGuest, catalogMember, catalogSpace, ok } from "../../../server/test/fixtures/mobile-catalog.ts";
import { Client, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { apiError, ConnectionError } from "../../src/connection/errors";
import { selectLibraryPages } from "../../src/reuse/discovery";
import { SyncEngine } from "../../src/sync";
import { connectionTransport } from "../../src/sync/wire";
import { fixture } from "../downloads/fixtures";

const body = (target) => ({
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [{ type: "pageMention", attrs: { pageId: target, title: "Reference" } }],
    },
  ],
});
const ids = (rows) => rows.map(({ id }) => id);
const sorted = (values) => [...values].sort();
const key = ({ source, target, kind }) => JSON.stringify([source, target, kind]);

async function device(app, browser, temp, options = {}) {
  const anon = new Client(app);
  let credentials = await signInDevice(anon, browser);
  const discovery = ok(await anon.get("/api/mobile/discovery"));
  const operations = discovery.operations;
  if (options.legacy) {
    delete operations.catalog.libraryMetadata;
    delete operations.personal.savedSearches;
    delete operations.library.pageLinks;
  }
  const userId = await browser.id();
  const identity = { issuer: "https://localhost:3000", instanceId: "0".repeat(32), userId };
  const observations = [];
  let offline = false;
  let losePath;
  const connection = {
    getSnapshot: () => ({ profiles: [{ profile: { ...identity, descriptor: { operations } } }] }),
    checkServerProfile: async () => {},
    pinAccount: async () => ({
      async request(path, { method = "GET", body, signal, observeServerClock } = {}) {
        if (signal?.aborted) throw new ConnectionError("cancelled");
        if (path.endsWith("/library/links")) await options.beforeLinks?.(body);
        if (/\/personal\/(snapshot|changes)$/.test(path)) await options.beforePersonal?.();
        if (signal?.aborted) throw new ConnectionError("cancelled");
        if (offline) throw new ConnectionError("offline");
        const observation = { path, body };
        observations.push(observation);
        const response = await anon.request(method, path, body, bearer(credentials.access_token));
        observation.status = response.statusCode;
        if (response.statusCode !== 200) {
          const retry = response.headers["retry-after"];
          observation.receivedAt = Date.now();
          observation.retryAfterMs = retry ? Number(retry) * 1_000 : undefined;
          throw apiError(response.statusCode, response.json(), observation.retryAfterMs);
        }
        if (losePath && path.endsWith(losePath)) {
          losePath = undefined;
          throw new ConnectionError("offline");
        }
        observeServerClock?.(Date.parse(response.headers.date), { elapsedMs: performance.now(), wallMs: Date.now(), bootId: "test" });
        const data = response.json();
        if (path.endsWith("/library/links")) {
          observation.more = data.more;
          observation.cursor = data.cursor;
        }
        return { data };
      },
    }),
  };
  const storage = await fixture(temp, { accountId: userId, at: Date.now() });
  const engine = SyncEngine.open(storage.replica, {
    transport: connectionTransport(connection, identity),
    digest: async (value) => createHash("sha256").update(value).digest(),
    randomBytes,
  });
  const setOffline = (value) => {
    offline = value;
    storage.network(value ? "offline" : "online");
  };
  const settleLinks = () =>
    vi.waitFor(
      async () => {
        const [state] = await storage.replica.read("SELECT phase, cursor FROM library_link_sync");
        expect(state?.phase).toBe("ready");
        const final = observations.filter(({ path }) => path.endsWith("/library/links")).at(-1);
        expect(final?.more).toBe(false);
        expect(state?.cursor).toBe(JSON.stringify(final.cursor));
      },
      { timeout: 10_000 },
    );
  return {
    ...storage,
    engine,
    operations,
    observations,
    setOffline,
    settleLinks,
    lose: (path) => {
      losePath = path;
    },
    startLinksAtServer: () => anon.post("/api/mobile/v1/library/links", {}, bearer(credentials.access_token)),
    renew: async () => {
      credentials = await signInDevice(anon, browser);
    },
    close: async () => {
      engine.freeze();
      await storage.close();
    },
  };
}

it("matches Library, saved search, graph and backlink results on a real server across five grants and offline, then removes revoked data", async () => {
  const app = await makeApp();
  const temp = makeTestTempDir("nibloft-device-library-parity-");
  const devices = [];
  try {
    const owner = await setupAdmin(app);
    const team = await catalogSpace(owner, "Library device parity");
    const privateSpace = await catalogSpace(owner, "Private to owner");
    const root = await owner.createPage(team, "Index");
    const source = await owner.createPage(team, "Quartz note", root);
    const target = await owner.createPage(team, "Reference target", root);
    const revoked = await owner.createPage(privateSpace, "Quartz revoked");
    const database = ok(await owner.post("/api/databases", { workspaceId: team, parentId: root, title: "Tracker" })).database.id;
    const row = ok(await owner.post(`/api/databases/${database}/rows`, { values: {} })).row.id;
    await writeContent(app.collab, app.db, root, { type: "doc", content: [{ type: "paragraph" }] });
    for (const id of [source, revoked, row]) await writeContent(app.collab, app.db, id, body(target));
    app.db.$client
      .prepare("INSERT INTO pages(id, workspace_id, parent_id, kind, title, content_json) VALUES (?, ?, ?, 'block', '', ?)")
      .run("local-test-synced-body", team, root, JSON.stringify(body(target)));
    const recent = Date.now();
    for (const [i, id] of [root, target, database, source, row, revoked, "local-test-synced-body"].entries())
      app.db.$client
        .prepare("UPDATE pages SET created_at = ?, updated_at = ? WHERE id = ?")
        .run(recent - 80_000 + i * 1_000, recent - 20_000 + (i === 6 ? 0 : i) * 1_000, id);
    libraryMetadataPublisher(app.db)(Date.now() + 61_000);
    libraryLinkIndexer(app.db)(100_000, Infinity);
    const member = await catalogMember(app, owner, "Member");
    const editor = await catalogMember(app, owner, "Editor");
    const viewer = await catalogMember(app, owner, "Viewer");
    const grouped = await catalogMember(app, owner, "Grouped");
    const guest = await catalogGuest(app, owner, root);
    const group = ok(await owner.post("/api/admin/groups", { name: "Library group readers" })).group;
    ok(await owner.put(`/api/admin/groups/${group.id}/members`, { userId: await grouped.id() }));
    ok(await owner.put(`/api/workspaces/${team}/groups`, { groupId: group.id, role: "viewer" }));
    ok(await owner.put(`/api/workspaces/${team}/members`, { userId: await editor.id(), role: "editor" }));
    ok(await owner.put(`/api/workspaces/${team}/members`, { userId: await viewer.id(), role: "viewer" }));
    ok(await owner.put(`/api/pages/${root}/shares`, { userId: await member.id(), role: "viewer" }));
    for (const browser of [member, editor, viewer, guest]) ok(await owner.put(`/api/pages/${revoked}/shares`, { userId: await browser.id(), role: "viewer" }));
    ok(await owner.put(`/api/pages/${revoked}/group-shares`, { groupId: group.id, role: "viewer" }));

    async function compare(browser, d, label) {
      const inventory = ok(await browser.get("/api/pages/all")).pages;
      const local = await d.engine.discovery.catalog();
      expect(local.status, label).toBe("ready");
      const inFixture = ({ id }) => [root, source, target, database, revoked].includes(id);
      const order = selectLibraryPages(local.pages, { query: "", sort: "updated", kind: "all", space: "all" }, (s) => s, "en");
      expect(ids(order.filter(inFixture)), label).toEqual(ids(inventory.filter(inFixture)));
      expect(sorted(ids(local.pages)), label).toEqual(sorted(ids(inventory)));
      for (const { id, createdAt, updatedAt, createdByName } of inventory) {
        expect(
          local.pages.find((p) => p.id === id),
          label,
        ).toMatchObject({ createdAt, updatedAt, createdByName, downloaded: 0 });
      }

      const searches = ok(await browser.get("/api/search/saved")).searches;
      expect(
        (await d.engine.savedSearches.read()).map(({ order: _order, revision: _revision, ...search }) => search),
        label,
      ).toEqual(searches);
      const search = searches[0];
      const web = ok(await browser.get("/api/search?" + new URLSearchParams({ q: search.query, ...search.filters }))).results;
      const results = await d.engine.querySearch(search.query, undefined, search.filters);
      expect(results.status, label).toBe("ready");
      expect(sorted(ids(results.hits)), label + " web results " + web.map(({ title }) => title).join(", ")).toEqual(sorted(ids(web)));

      const graph = ok(await browser.get("/api/pages/graph"));
      const actual = new Set();
      for (const page of local.pages) {
        for (let offset = 0; offset !== null;) {
          const part = await d.engine.discovery.graphLinks(page.id, offset, true);
          expect(part.status, label).toBe("ready");
          part.rows.forEach((edge) => actual.add(key(edge)));
          offset = part.next;
        }
      }
      expect(sorted(actual), label).toEqual(sorted(graph.links.map(key)));
      const webBacklinks = ok(await browser.get(`/api/pages/${target}/backlinks`)).pages;
      const backlinks = await d.engine.discovery.backlinks(target, 0);
      expect(backlinks.status, label).toBe("ready");
      expect(sorted(ids(backlinks.rows.map(({ page }) => page))), label).toEqual(sorted(ids(webBacklinks)));
      expect(
        backlinks.rows.filter(({ page }) => page.id !== row).map(({ page }) => page.id),
        label,
      ).toEqual(ids(webBacklinks.filter(({ id }) => id !== row)));
      expect(backlinks.rows.find(({ page }) => page.id === row)?.page.unresolvedRow, label).toBe(1);
      expect(await d.replica.read("SELECT * FROM library_links WHERE source = ? OR target = ?", ["local-test-synced-body", "local-test-synced-body"])).toEqual(
        [],
      );
    }

    for (const [label, browser] of Object.entries({ member, editor, viewer, grouped, guest })) {
      const saved = await browser.post("/api/search/saved", { name: label, query: "Quartz", filters: { kind: "page", editedSince: "7d" } });
      expect(saved.statusCode, saved.body).toBe(201);
      const d = await device(app, browser, temp);
      devices.push({ d, browser, label });
      expect(await d.engine.sync(), label).toEqual({ phase: "idle" });
      await d.settleLinks();
      await compare(browser, d, label);
      d.setOffline(true);
      await compare(browser, d, label + " offline");
    }
    for (const browser of [member, editor, viewer, guest]) ok(await owner.delete(`/api/pages/${revoked}/shares/${await browser.id()}`));
    ok(await owner.delete(`/api/pages/${revoked}/group-shares/${group.id}`));
    for (const { d, browser, label } of devices) {
      d.setOffline(false);
      expect(await d.engine.sync(), label).toEqual({ phase: "idle" });
      expect(await d.replica.read("SELECT * FROM library_links WHERE source = ? OR target = ?", [revoked, revoked]), label).toEqual([]);
      expect(await d.replica.read("SELECT * FROM sync_frames WHERE key = ?", ["page:" + revoked]), label).toEqual([]);
      expect(await d.replica.read("SELECT * FROM replica_search_entries WHERE page_id = ?", [revoked]), label).toEqual([]);
      await d.settleLinks();
      d.setOffline(true);
      expect(await d.engine.discovery.backlinks(revoked, 0), label).toMatchObject({ status: "unavailable", rows: [] });
      await compare(browser, d, label + " offline after revoke");
    }
  } finally {
    for (const { d } of devices) await d.close();
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(temp);
  }
}, 120_000);

it("takes one projection-upgrade snapshot, keeps queued changes and uses account-scoped saved-search receipts and conflicts", async () => {
  const app = await makeApp();
  const temp = makeTestTempDir("nibloft-device-saved-search-");
  let d;
  try {
    const browser = await setupAdmin(app);
    const workspace = await catalogSpace(browser, "Saved search workspace");
    const existing = (await browser.post("/api/search/saved", { name: "Alpha", query: "", filters: { workspaceId: workspace } })).json();
    d = await device(app, browser, temp, { legacy: true });
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    expect((await d.engine.discovery.catalog()).metadata).toBe(false);
    expect(await d.engine.savedSearches.read()).toEqual([]);
    await expect(d.engine.savedSearches.queue({ type: "create", name: "No queue", query: "", filters: {} })).rejects.toThrow();
    expect(await d.replica.read("SELECT id FROM sync_outbox")).toEqual([]);
    expect(d.observations.filter(({ path }) => path.endsWith("/library/links"))).toEqual([]);
    d.operations.catalog.libraryMetadata = true;
    d.operations.personal.savedSearches = true;
    d.operations.library.pageLinks = true;
    await d.engine.savedSearches.queue({ type: "create", name: "Beta", query: "quartz", filters: { kind: "page" } });
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    await d.settleLinks();
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    expect(d.observations.filter(({ path }) => path.includes("/catalog/snapshot"))).toHaveLength(2);
    expect(d.observations.filter(({ path }) => path.includes("/catalog/snapshot"))[1].path).toContain("sidebarVersion=2&libraryMetadata=1");
    expect(d.observations.filter(({ path }) => path.includes("/catalog/snapshot"))[1].path).not.toContain("extendedRevisions");
    expect(d.observations.filter(({ path }) => path.endsWith("/personal/snapshot")).at(-1).body.includeSavedSearches).toBe(true);
    expect((await d.engine.discovery.catalog()).metadata).toBe(true);

    const searches = await d.engine.savedSearches.read();
    const beta = searches.find(({ name }) => name === "Beta");
    expect(beta?.revision).toBeTruthy();
    await d.engine.savedSearches.queue({ type: "reorder", ids: [beta.id, existing.id] });
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    expect(ids(await d.engine.savedSearches.read())).toEqual([beta.id, existing.id]);
    expect(d.observations.some(({ path }) => path.endsWith("/library/saved-searches"))).toBe(true);

    const observed = (await d.engine.savedSearches.read())[0];
    d.setOffline(true);
    await d.engine.savedSearches.queue({ type: "rename", search: observed, name: "Gamma" });
    const gamma = (await d.engine.savedSearches.read())[0];
    expect(gamma.name).toBe("Gamma");
    await d.engine.savedSearches.queue({ type: "rename", search: gamma, name: "Delta" });
    d.setOffline(false);
    d.lose("/personal/commands");
    expect((await d.engine.sync()).phase).toBe("retry");
    const sent = d.observations.filter(({ path }) => path.endsWith("/personal/commands")).at(-1).body;
    expect(sent.commands).toHaveLength(2);
    expect(sent.commands[1].base.search).toEqual({ commandId: sent.commands[0].id });
    await d.renew();
    const observationsBeforeRenewal = d.observations.length;
    expect(await d.engine.signedIn()).toEqual({ phase: "idle" });
    const catalogAfterRenewal = d.observations
      .slice(observationsBeforeRenewal)
      .map(({ path }) => path)
      .filter((path) => /\/catalog\/(snapshot|changes)/.test(path));
    expect(catalogAfterRenewal[0]).toContain("/catalog/snapshot?sidebarVersion=2&libraryMetadata=1");
    expect(catalogAfterRenewal.filter((path) => path.includes("/catalog/snapshot"))).toHaveLength(1);
    expect(d.observations.filter(({ path }) => path.endsWith("/personal/commands")).at(-1).body).toEqual(sent);
    expect((await d.engine.savedSearches.read())[0].name).toBe("Delta");

    const stale = (await d.engine.savedSearches.read())[0];
    await d.engine.savedSearches.queue({ type: "rename", search: stale, name: "Local stale draft" });
    ok(await browser.patch(`/api/search/saved/${beta.id}`, { name: "Browser edit" }));
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    expect((await d.engine.savedSearches.read())[0].name).toBe("Browser edit");
    expect(await d.replica.read("SELECT reason FROM sync_outbox WHERE state = 'not_sent'")).toEqual([{ reason: "conflicted" }]);

    await d.engine.savedSearches.queue({ type: "delete", search: (await d.engine.savedSearches.read())[0] });
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    expect(ids(await d.engine.savedSearches.read())).toEqual([existing.id]);
  } finally {
    await d?.close();
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(temp);
  }
}, 120_000);

it("replays the lost link response from a real server, then respects its reset and rate limit", async () => {
  const app = await makeApp();
  const temp = makeTestTempDir("nibloft-device-link-retry-");
  let d;
  try {
    const browser = await setupAdmin(app);
    const workspace = await browser.personalWorkspace();
    const source = await browser.createPage(workspace, "Link source");
    const target = await browser.createPage(workspace, "Link target");
    d = await device(app, browser, temp);
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    await d.settleLinks();
    const refreshSavedSearches = vi.fn();
    const unsubscribe = d.engine.savedSearches.subscribe(refreshSavedSearches);
    try {
      await d.replica.write((tx) => tx.run({ table: "library_link_sync" }, "UPDATE library_link_sync SET retry_at = retry_at"));
      expect(refreshSavedSearches).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
    const initial = (await d.replica.read("SELECT cursor FROM library_link_sync"))[0].cursor;
    await writeContent(app.collab, app.db, source, body(target));
    libraryLinkIndexer(app.db)(100_000, Infinity);
    d.lose("/library/links");
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    const readEdges = () => d.replica.read("SELECT source, target FROM library_links WHERE source = ?", [source]);
    const links = () => d.observations.filter(({ path }) => path.endsWith("/library/links"));
    await vi.waitFor(async () => expect(await readEdges()).toEqual([{ source, target }]), { timeout: 10_000 });
    expect(
      links()
        .slice(-2)
        .map(({ body }) => body.cursor),
    ).toEqual([JSON.parse(initial), JSON.parse(initial)]);
    expect(
      links()
        .slice(-2)
        .map(({ status }) => status),
    ).toEqual([200, 200]);

    // Replacing a server stream invalidates the device's committed cursor.
    // Charge all remaining starts to the real server's admission limit.
    const starts = [];
    for (let i = 0; i < 10; i++) starts.push((await d.startLinksAtServer()).statusCode);
    expect(starts[0]).toBe(200);
    expect(starts.at(-1)).toBe(429);
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    await vi.waitFor(
      async () => {
        const throttled = links().at(-1);
        expect(throttled.status).toBe(429);
        expect(throttled.retryAfterMs).toBeGreaterThan(0);
        const [state] = await d.replica.read("SELECT cursor, retry_at FROM library_link_sync");
        expect(state.cursor).toBeNull();
        expect(state.retry_at).toBeGreaterThanOrEqual(throttled.receivedAt + throttled.retryAfterMs);
      },
      { timeout: 10_000 },
    );
    expect(
      links()
        .slice(-2)
        .map(({ status }) => status),
    ).toEqual([409, 429]);
    expect(links().at(-1).body.cursor).toBeUndefined();
    expect(await readEdges()).toEqual([]);
    const count = links().length;
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    expect(links()).toHaveLength(count);
  } finally {
    await d?.close();
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(temp);
  }
}, 120_000);

it("keeps a partial 300-link pull pending offline and reconciles an unrelated trash with one continuation", async () => {
  const app = await makeApp();
  const temp = makeTestTempDir("nibloft-device-link-pages-");
  let d;
  let hold = true;
  try {
    const owner = await setupAdmin(app);
    const workspace = await owner.personalWorkspace();
    const source = await owner.createPage(workspace, "Link source");
    const unrelated = await owner.createPage(workspace, "Unrelated");
    const newPage = app.db.$client.prepare("INSERT INTO pages(id, workspace_id, title) VALUES (?, ?, ?)");
    const targets = Array.from({ length: 300 }, (_, i) => "link-target-" + i);
    for (const id of targets) newPage.run(id, workspace, id);
    await writeContent(app.collab, app.db, source, { type: "doc", content: targets.flatMap((id) => body(id).content) });
    libraryLinkIndexer(app.db)(100_000, Infinity);
    d = await device(app, owner, temp, {
      beforeLinks: (request) => {
        if (request.cursor && hold) throw new ConnectionError("offline");
      },
    });
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    const links = () => d.observations.filter(({ path }) => path.endsWith("/library/links"));
    const count = async () => (await d.replica.read("SELECT count(*) AS n FROM library_links"))[0].n;
    await vi.waitFor(async () => expect(await count()).toBe(256));
    expect((await d.replica.read("SELECT phase FROM library_link_sync"))[0].phase).toBe("initial");
    expect(await d.engine.discovery.backlinks(targets[0], 0)).toMatchObject({ status: "ready", rows: [], linkNotice: "updating" });
    hold = false;
    await d.settleLinks();
    expect(await count()).toBe(300);
    expect(links().map(({ more }) => more)).toEqual([true, false]);
    const old = links().at(-1).cursor;
    hold = true;
    ok(await owner.delete(`/api/pages/${unrelated}`));
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    expect(await count()).toBe(300);
    expect((await d.engine.discovery.backlinks(targets[0], 0)).rows.map(({ page }) => page.id)).toEqual([source]);
    hold = false;
    await vi.waitFor(() => expect(links()).toHaveLength(3), { timeout: 10_000 });
    await d.settleLinks();
    expect(links().at(-1).body.cursor).toEqual(old);
    expect(await count()).toBe(300);
  } finally {
    await d?.close();
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(temp);
  }
}, 120_000);

it("hides an uncatalogued row and scrubs a saved search filter immediately when its database grant is revoked", async () => {
  const app = await makeApp();
  const temp = makeTestTempDir("nibloft-device-row-access-");
  let d;
  let hold = false;
  let beforePersonal;
  try {
    const owner = await setupAdmin(app);
    const member = await catalogMember(app, owner, "Reader");
    const elsewhere = await owner.personalWorkspace();
    const target = await owner.createPage(elsewhere, "Target");
    const database = ok(await owner.post("/api/databases", { workspaceId: elsewhere, title: "Shared database" })).database.id;
    const row = ok(await owner.post(`/api/databases/${database}/rows`, { values: {} })).row.id;
    const cachedRow = ok(await owner.post(`/api/databases/${database}/rows`, { values: {} })).row.id;
    ok(await owner.put(`/api/pages/${database}/shares`, { userId: await member.id(), role: "viewer" }));
    ok(await owner.put(`/api/pages/${target}/shares`, { userId: await member.id(), role: "viewer" }));
    for (const id of [row, cachedRow]) await writeContent(app.collab, app.db, id, body(target));
    libraryLinkIndexer(app.db)(100_000, Infinity);
    const response = await member.post("/api/search/saved", { name: "Rows", filters: { databaseId: database } });
    expect(response.statusCode).toBe(201);
    d = await device(app, member, temp, {
      beforeLinks: () => {
        if (hold) throw new ConnectionError("offline");
      },
      beforePersonal: () => beforePersonal?.(),
    });
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    await d.settleLinks();
    await d.replica.write(function* (tx) {
      yield* tx.run(
        { table: "database_selections" },
        `INSERT INTO database_selections(key, database_id, session, generation, state)
           SELECT 'test-row-projection', ?, session, watermark ->> 'incarnation', '{}' FROM sync_catalog`,
        [database],
      );
      yield* tx.run(
        { table: "database_frames" },
        `INSERT INTO database_frames(selection, key, kind, subject, source, body, bytes)
           VALUES ('test-row-projection', 'row', 'row', ?, ?, ?, 1)`,
        [cachedRow, database, JSON.stringify({ row: { title: "Known row" } })],
      );
    });
    const cached = (await d.engine.discovery.backlinks(target, 0)).rows;
    expect(sorted(cached.map(({ page }) => page.id))).toEqual(sorted([row, cachedRow]));
    expect(cached.find(({ page }) => page.id === cachedRow)?.page.title).toBe("Known row");
    expect(await d.replica.read("SELECT key FROM sync_frames WHERE key = ?", ["page:" + row])).toEqual([]);
    expect((await d.engine.savedSearches.read())[0].filters.databaseId).toBe(database);
    hold = true;
    beforePersonal = async () => {
      const cached = await d.replica.read("SELECT frame FROM personal_frames WHERE kind = 'savedSearch'");
      expect(cached.every(({ frame }) => !frame.includes(database))).toBe(true);
    };
    ok(await owner.delete(`/api/pages/${database}/shares/${await member.id()}`));
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    expect((await d.engine.discovery.backlinks(target, 0)).rows).toEqual([]);
    expect(await d.replica.read("SELECT id FROM library_links WHERE source = ?", [cachedRow])).toEqual([]);
    expect((await d.engine.savedSearches.read())[0].filters.databaseId).toBeUndefined();
    hold = false;
    await vi.waitFor(
      async () => {
        expect(await d.replica.read("SELECT id FROM library_links WHERE source = ?", [row])).toEqual([]);
      },
      { timeout: 10_000 },
    );
    await d.settleLinks();
  } finally {
    await d?.close();
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(temp);
  }
}, 120_000);

it("places a new saved search before its echo and distinguishes local duplicates, generic validation, dependency and deletion refusals", async () => {
  const app = await makeApp();
  const temp = makeTestTempDir("nibloft-device-saved-refusals-");
  let d;
  try {
    const browser = await setupAdmin(app);
    for (const name of ["Gone", "Kept"]) expect((await browser.post("/api/search/saved", { name })).statusCode).toBe(201);
    d = await device(app, browser, temp);
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    const read = () => d.engine.savedSearches.read();
    const names = async () => (await read()).map(({ name }) => name);
    const add = (name) => d.engine.savedSearches.queue({ type: "create", name, query: "sample", filters: {} });
    await add("Echo");
    expect(await names()).toEqual(["Echo", "Gone", "Kept"]);
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    expect(await names()).toEqual(["Echo", "Gone", "Kept"]);
    await expect(add("kEPT")).rejects.toMatchObject({ reason: "duplicate" });

    await add("Clash");
    const clash = (await read()).find(({ name }) => name === "Clash");
    const gone = (await read()).find(({ name }) => name === "Gone");
    await d.engine.savedSearches.queue({ type: "rename", search: clash, name: "Chained" });
    await d.engine.savedSearches.queue({ type: "rename", search: gone, name: "Gone renamed" });
    expect((await browser.post("/api/search/saved", { name: "clash" })).statusCode).toBe(201);
    expect((await browser.delete(`/api/search/saved/${gone.id}`)).statusCode).toBe(204);
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    expect(await names()).toEqual(["clash", "Echo", "Kept"]);
    const { describeNotSent } = await import("../../src/sidebar/notSent");
    const held = await d.engine.readNotSent();
    expect(held.map(({ reason }) => reason)).toEqual(["validation", "dependency_failed", "target_deleted"]);
    expect(held.map((record) => describeNotSent(record, { pages: new Map() }, (key) => key).message)).toEqual([
      "mobileSidebar.notAccepted",
      "mobileDiscovery.searchDependency",
      "mobileDiscovery.searchDeleted",
    ]);
  } finally {
    await d?.close();
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(temp);
  }
}, 120_000);
