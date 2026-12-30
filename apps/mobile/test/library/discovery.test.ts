import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { join } from "node:path";
import { backlinkExcerpt, documentLinkedIds, librarySpaces, selectLibraryPages, type ProseMirrorNode } from "../../src/reuse/discovery";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { graphEdges, libraryPages, references, relatedId, targetId } from "../../../../packages/shared/test/fixtures/discovery.json";
import { readReferenceDocument } from "../../src/library/document";
import { catalogDownloadRefreshMs, DiscoveryReplica, graphPageSize } from "../../src/library/replica";
import { groupLibrarySpaces } from "../../src/library/spaces";
import { discoveryEmptyMessage } from "../../src/library/useDiscovery";
import { indexableDocument } from "../../src/search/document";
import { indexDocumentEntries, resumeSearchIndex } from "../../src/search/indexing";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { DatabaseReplica } from "../../src/database/model/replica";
import { markReset, replaceCatalog } from "../../src/sync/catalog";
import { fakeProjection, row as databaseRow, selection } from "../database/fixture";
import { catalog, fixture, generation, identity, now, page, space } from "../downloads/fixtures";
import { seedHistoricalCatalog } from "../storage/historical-catalog";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const titleOf = (title: string) => title.trim() || "Untitled";

function bytes(document: ProseMirrorNode = references) {
  const doc = new Y.Doc();
  try {
    function fill(parent: Y.XmlElement | Y.XmlFragment, nodes: readonly ProseMirrorNode[]) {
      for (const node of nodes) {
        if (node.type === "text") {
          const text = new Y.XmlText();
          parent.push([text]);
          text.insert(0, node.text!, Object.fromEntries((node.marks ?? []).map(({ type, attrs }) => [type, attrs])));
        } else {
          const element = new Y.XmlElement(node.type);
          parent.push([element]);
          for (const [key, value] of Object.entries(node.attrs ?? {})) element.setAttribute(key, value as string);
          fill(element, node.content ?? []);
        }
      }
    }
    fill(doc.getXmlFragment("default"), document.content ?? []);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

function treePage(id: string, parentId: string | null = null) {
  return {
    ...page(id),
    parentId,
    tree: { section: "space" as const, parentId, createdAt: 1_755_230_000_000, spaceRow: null, sharedGrant: null },
  };
}

it("shares the browser Library sort and searchable filters, with localized blank titles", () => {
  const ids = (filters = {}) =>
    selectLibraryPages(libraryPages, { query: "", kind: "all", space: "all", sort: "title", ...filters }, titleOf, "en").map(({ id }) => id);
  expect(ids()).toEqual(["a", "c", "b", "d"]);
  expect(ids({ sort: "created" })).toEqual(["b", "d", "c", "a"]);
  expect(ids({ sort: "updated" })).toEqual(["d", "a", "b", "c"]);
  expect(ids({ query: " ECoLE " })).toEqual(["c", "b"]);
  expect(ids({ query: "ecole", kind: "database", space: "south" })).toEqual(["b"]);
  expect(ids({ kind: "database" })).toEqual(["b"]);
  expect(ids({ space: "north" })).toEqual(["c"]);
  expect(ids({ query: "untitled" })).toEqual(["d"]);
});

it("projects hrefs, links and mentions and uses the first linked block, while hiding unauthorized mention labels", () => {
  const document = readReferenceDocument(bytes())!;
  expect([...documentLinkedIds(document)]).toEqual([targetId, relatedId]);
  const titles = new Map([[relatedId, "Somewhere now"]]);
  expect(backlinkExcerpt(document, targetId, (id) => titles.get(id))).toBe("See also Somewhere now.");
  expect(backlinkExcerpt(document, targetId)).toBe("See also .");
  expect(
    backlinkExcerpt(
      {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "a".repeat(170) },
              { type: "pageLink", attrs: { pageId: targetId, title: "Target" } },
            ],
          },
        ],
      },
      targetId,
    ),
  ).toBe("a".repeat(159) + "…");
});

it("backfills existing downloads, bounds scope by account and clears discovery during reset and recovery", async () => {
  const tmp = makeTestTempDir("nibloft-discovery-upgrade-");
  const files = nodeFiles(tmp);
  const discoveryMigration = replicaMigrations.findIndex(({ id }) => id === 800);
  expect(discoveryMigration).toBeGreaterThan(0);
  const oldStore = await new ReplicaManager(nodeSql, files, replicaMigrations.slice(0, discoveryMigration)).open(identity);
  const root = treePage(targetId);
  const child = treePage(relatedId, targetId);
  const source = treePage("source");
  const sidebar = { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null } as const;
  const sourceBytes = bytes();
  try {
    await oldStore.write(function* (tx) {
      yield* seedHistoricalCatalog(tx, [{ ...sidebar, hidden: [] }, space(), root, child, source], generation, now);
      yield* tx.run(
        { table: "download_pages" },
        "INSERT INTO download_pages(page_id, kind, generation, version, body, bytes) VALUES (?, 'document', ?, '1', ?, ?)",
        [source.id, generation, sourceBytes, sourceBytes.length],
      );
    });
  } finally {
    await oldStore.close();
  }

  const manager = new ReplicaManager(nodeSql, files);
  const store = await manager.open(identity);
  const otherStore = await manager.open({ ...identity, accountId: "different" });
  let allowed = true;
  let statusChanged = () => {};
  const discovery = new DiscoveryReplica(
    store,
    () => allowed,
    (listener) => {
      statusChanged = listener;
      return () => {
        statusChanged = () => {};
      };
    },
  );
  const visibility: boolean[] = [];
  const unsubscribe = discovery.subscribe((invalidate) => visibility.push(invalidate));
  try {
    await resumeSearchIndex(store, () => true);
    expect((await discovery.catalog()).pages).toHaveLength(3);
    const ids = { root: root.id, child: child.id, source: source.id } as Record<string, string>;
    const edges = graphEdges.map(({ source, target, kind }) => ({ source: ids[source], target: ids[target], kind }));
    expect((await discovery.graphLinks(root.id, 0, true))?.rows).toEqual(expect.arrayContaining(edges.slice(0, 2)));
    expect((await discovery.graphLinks(child.id, 0, true))?.rows).toEqual(expect.arrayContaining([edges[0], edges[2]]));
    expect((await discovery.graphLinks(root.id, 0, false))?.rows).toEqual([edges[1]]);
    expect((await discovery.backlinks(root.id, 0))?.rows).toMatchObject([{ page: { id: source.id }, excerpt: `See also ${child.title}.` }]);
    expect(
      await new DiscoveryReplica(
        otherStore,
        () => true,
        () => () => {},
      ).catalog(),
    ).toEqual({ status: "unavailable", pages: [] });
    expect((await discovery.backlinks("not-in-catalog", 0))?.rows).toEqual([]);

    await store.write((tx) =>
      tx.run({ table: "download_pages" }, "UPDATE download_pages SET generation = ? WHERE page_id = ?", ["stale-generation", source.id]),
    );
    expect((await discovery.catalog()).pages.find(({ id }) => id === source.id)?.downloaded).toBe(0);
    expect((await discovery.graphLinks(root.id, 0, false))?.rows).toEqual([]);
    expect((await discovery.backlinks(root.id, 0))?.rows).toEqual([]);
    await store.write((tx) => tx.run({ table: "download_pages" }, "UPDATE download_pages SET generation = ? WHERE page_id = ?", [generation, source.id]));

    allowed = false;
    statusChanged();
    expect(visibility.at(-1)).toBe(true);
    expect(await discovery.catalog()).toEqual({ status: "unavailable", pages: [] });
    expect(await discovery.graphLinks(root.id, 0, true)).toEqual({ status: "unavailable", rows: [], next: null });
    expect(await discovery.backlinks(root.id, 0)).toEqual({ status: "unavailable", rows: [], next: null });
    allowed = true;
    statusChanged();
    expect((await discovery.catalog()).pages).toHaveLength(3);

    const inFlight = discovery.catalog();
    allowed = false;
    statusChanged();
    allowed = true;
    statusChanged();
    expect(await inFlight).toEqual({ status: "unavailable", pages: [] });

    visibility.length = 0;
    await store.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'session_expired', 'choice')"));
    expect(visibility).toEqual([true]);
    expect(await discovery.catalog()).toEqual({ status: "unavailable", pages: [] });
    expect(await discovery.graphLinks(root.id, 0, true)).toEqual({ status: "unavailable", rows: [], next: null });
    expect(await discovery.backlinks(root.id, 0)).toEqual({ status: "unavailable", rows: [], next: null });
    await store.write((tx) => tx.run({ table: "sync_recovery" }, "DELETE FROM sync_recovery"));

    await store.write((tx) => markReset(tx, "grants_changed"));
    expect(visibility.at(-1)).toBe(true);
    expect(await discovery.catalog()).toEqual({ status: "updating", pages: [] });
    expect(await discovery.graphLinks(root.id, 0, true)).toEqual({ status: "updating", rows: [], next: null });
    expect(await discovery.backlinks(root.id, 0)).toEqual({ status: "updating", rows: [], next: null });
    await catalog(store, [space(), root, source], "2");
    // Observe the stored edges before the queued search backfill has a chance to rewrite the retained source.
    expect(await store.read("SELECT page_id FROM discovery_links WHERE target_id = ?", [child.id])).toEqual([]);
    expect((await discovery.catalog()).pages.map(({ id }) => id)).not.toContain(child.id);
    expect((await discovery.backlinks(root.id, 0))?.rows).toMatchObject([{ page: { id: source.id }, excerpt: "See also ." }]);
    expect((await discovery.backlinks(child.id, 0))?.rows).toEqual([]);
    expect((await discovery.graphLinks(child.id, 0, true))?.rows).toEqual([]);
    await store.write((tx) => tx.run({ table: "download_pages", key: "unavailable:" + source.id }, "UPDATE download_pages SET reason = 'body_unavailable'"));
    expect(visibility.at(-1)).toBe(true);
    expect((await discovery.backlinks(root.id, 0))?.rows).toEqual([]);
    expect((await discovery.graphLinks(root.id, 0, true))?.rows).toEqual([]);
    expect(await store.read("SELECT * FROM discovery_links")).toEqual([]);

    const file = { ...treePage("file"), pageType: "file" };
    await catalog(store, [space(), root, source, file], "3");
    await store.write((tx) =>
      tx.run(
        { table: "download_pages" },
        "INSERT INTO download_pages(page_id, kind, generation, version, body, manifest) VALUES (?, 'file', ?, '1', zeroblob(0), 1)",
        [file.id, generation],
      ),
    );
    const fileDownloaded = async () => (await discovery.catalog()).pages.find(({ id }) => id === file.id)?.downloaded;
    expect(await fileDownloaded()).toBe(0);
    await store.write((tx) =>
      tx.run({ table: "download_assets" }, "INSERT INTO download_assets(page_id, asset_id, size, verified) VALUES (?, 'original', 1024, 1)", [file.id]),
    );
    expect(await fileDownloaded()).toBe(1);
  } finally {
    unsubscribe();
    await store.close();
    await otherStore.close();
    await removeTestTempDir(tmp);
  }
});

it("groups shared workspaces without readable metadata and distinguishes unavailable and empty discovery", () => {
  const unknown = { workspaceKind: null, workspaceName: null };
  const filterPages = groupLibrarySpaces([
    { ...unknown, id: "p1", workspaceId: "private-one" },
    { ...unknown, id: "p2", workspaceId: "private-two" },
    { id: "p3", workspaceId: "named", workspaceKind: "shared", workspaceName: "Team" },
  ] as const);
  const choices = librarySpaces(filterPages, () => "Shared with me");
  expect(choices.map(([, title]) => title)).toEqual(["Shared with me", "Team"]);
  expect(filterPages.filter(({ workspaceId }) => workspaceId === choices[0]?.[0]).map(({ id }) => id)).toEqual(["p1", "p2"]);
  expect(discoveryEmptyMessage(false, undefined, "library.none")).toBe("mobileSidebar.notAvailable");
  expect(discoveryEmptyMessage(true, undefined, "mobileDiscovery.noLinks")).toBe("common.loading");
  expect(discoveryEmptyMessage(true, { data: { status: "unavailable" } }, "mobileDiscovery.noLinks")).toBe("mobileSidebar.notAvailable");
  expect(discoveryEmptyMessage(true, { data: { status: "updating" } }, "mobileDiscovery.noLinks")).toBe("mobileSearch.updating");
  expect(discoveryEmptyMessage(true, { data: { status: "ready" } }, "mobileDiscovery.noLinks")).toBe("mobileDiscovery.noLinks");
});

it("excludes Home, rows and other non-Library graph endpoints, and refuses an unavailable backlink body", async () => {
  const tmp = makeTestTempDir("nibloft-discovery-endpoints-");
  const f = await fixture(tmp);
  f.queue.stop();
  try {
    const home = treePage("home");
    const row = { ...treePage("row"), kind: "row" as const };
    const unlisted = page("unlisted");
    const source = treePage("source");
    const target = treePage("target");
    const pages = [space(), home, row, unlisted, source, target];
    const frames = [{ type: "sidebar" as const, homePageId: home.id, hidden: [], inboxPageId: null, captureTargetPageId: null }, ...pages];
    await replaceCatalog(f.replica, "session", { incarnation: generation, seq: "1", frameCount: frames.length, proof: "x".repeat(43) }, frames, Date.now());
    const body = bytes({
      type: "doc",
      content: [{ type: "paragraph", content: [home, row, unlisted, target].map(({ id }) => ({ type: "pageMention", attrs: { pageId: id } })) }],
    });
    await f.replica.write(function* (tx) {
      yield* tx.run({ table: "download_pages" }, "INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES (?, 'document', ?, '1', ?)", [
        source.id,
        generation,
        body,
      ]);
      const projected = indexableDocument(body);
      yield* indexDocumentEntries(tx, source.id, projected);
    });
    const discovery = new DiscoveryReplica(
      f.replica,
      () => true,
      () => () => {},
    );
    expect((await discovery.catalog()).pages.map(({ id }) => id)).toEqual([source.id, target.id]);
    expect(await f.replica.read("SELECT target_id FROM discovery_links ORDER BY target_id")).toEqual(
      [home.id, row.id, target.id, unlisted.id].map((target_id) => ({ target_id })),
    );
    expect((await discovery.graphLinks(source.id, 0, false)).rows).toEqual([{ source: source.id, target: target.id, kind: "link" }]);
    expect((await discovery.backlinks(unlisted.id, 0)).rows.map(({ page }) => page.id)).toEqual([source.id]);
    expect((await discovery.backlinks(target.id, 0)).rows.map(({ page }) => page.id)).toEqual([source.id]);

    await f.replica.write(function* (tx) {
      yield* tx.run({ table: "download_pages" }, "UPDATE download_pages SET reason = 'body_unavailable' WHERE page_id = ?", [source.id]);
      // Model a stale index entry alongside a retained but unavailable body.
      yield* tx.run({ table: "discovery_links" }, "INSERT INTO discovery_links VALUES (?, ?)", [source.id, target.id]);
    });
    expect(await discovery.backlinks(target.id, 0)).toEqual({ status: "ready", rows: [], next: null });

    const newGeneration = "e".repeat(32);
    await f.replica.write((tx) => markReset(tx, "generation_changed"));
    expect((await discovery.backlinks(target.id, 0)).status).toBe("updating");
    await replaceCatalog(f.replica, "session", { incarnation: newGeneration, seq: "1", frameCount: frames.length, proof: "y".repeat(43) }, frames, Date.now());
    expect(await f.replica.read("SELECT * FROM discovery_links")).toEqual([]);
  } finally {
    await f.close();
    await removeTestTempDir(tmp);
  }
});

it("finds what links to an item that is here through its database alone, and nothing about one that isn't", async () => {
  const tmp = makeTestTempDir("nibloft-discovery-item-");
  const f = await fixture(tmp);
  f.queue.stop();
  try {
    const source = treePage("notes");
    const pages = [space(), source, { ...treePage(selection.databaseId), kind: "database" as const }];
    const frames = [{ type: "sidebar" as const, homePageId: null, hidden: [], inboxPageId: null, captureTargetPageId: null }, ...pages];
    await replaceCatalog(f.replica, "session", { incarnation: generation, seq: "1", frameCount: frames.length, proof: "x".repeat(43) }, frames, Date.now());
    const body = bytes({
      type: "doc",
      content: [{ type: "paragraph", content: ["item", "elsewhere"].map((pageId) => ({ type: "pageMention", attrs: { pageId } })) }],
    });
    await f.replica.write(function* (tx) {
      yield* tx.run({ table: "download_pages" }, "INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES (?, 'document', ?, '1', ?)", [
        source.id,
        generation,
        body,
      ]);
      yield* indexDocumentEntries(tx, source.id, indexableDocument(body));
    });
    const discovery = new DiscoveryReplica(
      f.replica,
      () => true,
      () => () => {},
      () => true,
    );
    // The links the server lists, which name rows too: this iPad's own index knows pages alone.
    await f.replica.write((tx) => tx.run({ table: "library_links" }, "INSERT INTO library_links VALUES ('l1', ?, 'item', 'link', 1), ('l2', ?, 'elsewhere', 'link', 1)", [source.id, source.id]));
    expect((await discovery.backlinks("item", 0)).status).toBe("unavailable");
    const projection = fakeProjection([{ type: "schema", ...selection, properties: [], role: "viewer" }, databaseRow("item", null, {})]);
    projection.generation(generation);
    await f.replica.write((tx) => tx.run({ table: "library_link_sync" }, "INSERT INTO library_link_sync VALUES (1, 'session', ?, NULL, 'ready', 0, 0, 0, 0)", [generation]));
    const model = new DatabaseReplica(f.replica, { ...projection.transport, session: async () => "session" });
    await model.follow(selection);
    expect(await model.refresh(selection)).toBe("current");
    expect((await discovery.backlinks("item", 0)).rows.map(({ page }) => page.id)).toEqual([source.id]);
    expect(await discovery.backlinks("elsewhere", 0)).toEqual({ status: "unavailable", rows: [], next: null });
  } finally {
    await f.close();
    await removeTestTempDir(tmp);
  }
});

it("rejects links read across a visibility change and skips all reads of an unrestored account", async () => {
  const tmp = makeTestTempDir("nibloft-discovery-fence-");
  const files = nodeFiles(tmp);
  const store = await new ReplicaManager(nodeSql, files).open(identity);
  const focus = treePage("focus");
  const child = treePage("child", focus.id);
  try {
    await catalog(store, [space(), focus, child]);
    let allowed = true;
    const discovery = new DiscoveryReplica(
      store,
      () => allowed,
      () => () => {},
    );
    const original = store.readSnapshot.bind(store);

    const graph = await discovery.graphLinks(focus.id, 0, true);
    expect(graph.rows).toHaveLength(1);
    // Complete the reader transaction before changing the scope, but delay publication.
    const snapshot = vi.spyOn(store, "readSnapshot");
    snapshot.mockImplementationOnce(async (read, options) => {
      const result = await original(read, options);
      await store.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'session_expired', 'choice')"));
      return result;
    });
    expect(await discovery.graphLinks(focus.id, 0, true)).toEqual({ status: "unavailable", rows: [], next: null });
    await store.write((tx) => tx.run({ table: "sync_recovery" }, "DELETE FROM sync_recovery"));

    snapshot.mockImplementationOnce(async (read, options) => {
      const result = await original(read, options);
      allowed = false;
      return result;
    });
    expect(await discovery.graphLinks(focus.id, 0, true)).toEqual({ status: "unavailable", rows: [], next: null });
    snapshot.mockRestore();
    await store.close();

    await files.remove(join(tmp, "install-id"));
    const restored = await new ReplicaManager(nodeSql, files).open(identity);
    const read = vi.spyOn(restored, "readSnapshot");
    try {
      expect(restored.restoredFromBackup).toBe(true);
      const restoredDiscovery = new DiscoveryReplica(
        restored,
        () => true,
        () => () => {},
      );
      expect(await restoredDiscovery.catalog()).toEqual({ status: "unavailable", pages: [] });
      expect((await restoredDiscovery.graphLinks(focus.id, 0, true)).status).toBe("unavailable");
      expect((await restoredDiscovery.backlinks(focus.id, 0)).status).toBe("unavailable");
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      await restored.close();
    }
  } finally {
    await store.close();
    await removeTestTempDir(tmp);
  }
});

it("reads 5,000 Library and Graph nodes and coalesces 60 download commits into one catalog refresh", async () => {
  const tmp = makeTestTempDir("nibloft-discovery-scale-");
  const f = await fixture(tmp);
  f.queue.stop();
  try {
    const pages = Array.from({ length: 5_000 }, (_, i) => treePage("node-" + String(i).padStart(4, "0"), i ? "node-0000" : null));
    await catalog(f.replica, [space(), ...pages]);
    const discovery = new DiscoveryReplica(
      f.replica,
      () => true,
      () => () => {},
    );
    let last = performance.now();
    let longestTurn = 0;
    let turns = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      turns++;
      longestTurn = Math.max(longestTurn, now - last);
      last = now;
    }, 1);
    const start = performance.now();
    try {
      const library = await discovery.catalog();
      expect(library.status).toBe("ready");
      expect(library.pages).toHaveLength(5_000);
      const sortStart = performance.now();
      expect(selectLibraryPages(library.pages, { query: "node", kind: "all", space: "all", sort: "title" }, titleOf, "en")).toHaveLength(5_000);
      const sorting = performance.now() - sortStart;
      const graph = await discovery.graphLinks("node-0000", 0, true);
      const lastGraph = await discovery.graphLinks("node-0000", 4_992, true);
      expect(graph?.rows).toHaveLength(graphPageSize);
      expect(graph?.next).toBe(graphPageSize);
      expect(lastGraph?.rows).toHaveLength(7);
      expect(lastGraph?.next).toBeNull();
      const elapsed = performance.now() - start;
      console.info("5,000 catalog pages and two graph slices (ms)", { elapsed, longestTurn, sorting, turns });
      expect(turns).toBeGreaterThan(0);
      expect(longestTurn).toBeLessThan(250);
      expect(sorting).toBeLessThan(150);
      expect(elapsed).toBeLessThan(3_000);
    } finally {
      clearInterval(timer);
    }

    const catalogRead = vi.spyOn(discovery, "catalog");
    const refreshed: ReturnType<DiscoveryReplica["catalog"]>[] = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stop = discovery.subscribeCatalog(() => refreshed.push(discovery.catalog()));
    try {
      for (let n = 0; n < 60; n++) {
        const id = pages[n]!.id;
        await f.replica.write(function* (tx) {
          yield* tx.run(
            { table: "download_pages", key: id },
            "INSERT INTO download_pages(page_id, kind, generation, body) VALUES (?, 'document', ?, zeroblob(0))",
            [id, generation],
          );
          yield* tx.run({ table: "download_assets", key: id }, "INSERT INTO download_assets(page_id, asset_id, size) VALUES (?, 'test', 0)", [id]);
          yield* tx.run({ table: "discovery_links", key: id }, "INSERT INTO discovery_links VALUES (?, 'node-0000')", [id]);
          if (n % 2 === 0) {
            yield* tx.run({ table: "download_pages", key: "unavailable:" + id }, "DELETE FROM download_pages WHERE page_id = ?", [id]);
          }
        });
      }
      expect(catalogRead).not.toHaveBeenCalled();
      vi.advanceTimersByTime(catalogDownloadRefreshMs);
      expect(catalogRead).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      vi.useRealTimers();
      catalogRead.mockRestore();
    }
    const refreshedPages = (await refreshed[0])?.pages;
    expect(refreshedPages).toHaveLength(5_000);
    expect(refreshedPages?.filter(({ downloaded }) => downloaded)).toHaveLength(30);
  } finally {
    await f.close();
    await removeTestTempDir(tmp);
  }
});

it("uses published recency for downloaded backlinks even without the link stream", async () => {
  const temp = makeTestTempDir("nibloft-discovery-fallback-recency-");
  const f = await fixture(temp);
  try {
    const target = treePage("target");
    const source = (id: string, updatedAt: string) => ({
      ...treePage(id),
      library: { createdAt: updatedAt, updatedAt, createdByName: null, updatedByName: null },
    });
    const first = source("a-earlier", "2024-01-01T00:00:00.000Z");
    const second = source("z-later", "2024-01-02T00:00:00.000Z");
    await catalog(f.replica, [first, second, target]);
    const body = bytes({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "pageMention", attrs: { pageId: target.id } }] }],
    });
    const projected = indexableDocument(body);
    await f.replica.write(function* (tx) {
      for (const { id } of [first, second]) {
        yield* tx.run({ table: "download_pages" }, "INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES (?, 'document', ?, '1', ?)", [
          id,
          generation,
          body,
        ]);
        yield* indexDocumentEntries(tx, id, projected);
      }
    });
    const discovery = new DiscoveryReplica(
      f.replica,
      () => true,
      () => () => {},
    );
    expect((await discovery.backlinks(target.id, 0)).rows.map(({ page }) => page.id)).toEqual([second.id, first.id]);
    const projectedDiscovery = new DiscoveryReplica(
      f.replica,
      () => true,
      () => () => {},
      () => true,
    );
    expect(await projectedDiscovery.backlinks(target.id, 0)).toMatchObject({
      status: "ready",
      linkNotice: "updating",
      rows: [{ page: { id: second.id } }, { page: { id: first.id } }],
    });
    expect(await projectedDiscovery.graphLinks(target.id, 0, true)).toMatchObject({
      status: "ready",
      linkNotice: "updating",
      rows: [
        { source: first.id, target: target.id },
        { source: second.id, target: target.id },
      ],
    });
  } finally {
    await f.close();
    await removeTestTempDir(temp);
  }
});
