import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CaptureQueue, pendingCaptureWork } from "../../src/capture/queue";
import { removePage } from "../../src/downloads/purge";
import { finishSearchPurges, indexEntries, resumeSearchIndex } from "../../src/search/indexing";
import { searchReplica, maxResults } from "../../src/search/query";
import { matchRanges } from "../../src/search/text";
import { purgeReplicaDerivedData } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { markReset } from "../../src/sync/catalog";
import { seedHistoricalCatalog } from "../storage/historical-catalog";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { body, catalog, generation, identity, now, page, saveBody, searchFixture, sidebar, writeFault } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function open(...args: Parameters<typeof searchFixture>) {
  const fixture = await searchFixture(...args);
  cleanup.push(fixture.close);
  return fixture;
}

it("matches word prefixes with case and accents folded, puts the best match first and opens a Document block with original UTF-16 ranges", async () => {
  const { replica } = await open();
  await catalog(replica, [
    page("Reading room"),
    { ...page("a"), title: "café notes" },
    { ...page("b"), title: "Café", parentId: "Reading room" },
    { ...page("c"), title: "Café" },
    { type: "favorite", pageId: "c", order: 0 },
    page("passage"),
  ]);
  await replica.write((tx) => saveBody(tx, "passage", body("A line", "🌿 Späte Kaffeehäuser, Straße, 京都国立博物館.")));
  // Equal scores keep the order the pages were made in (here: no date, so by ID). Favorites don't rank.
  expect((await searchReplica(replica, "CAFÉ")).map(({ id }) => id)).toEqual(["b", "c", "a"]);
  expect((await searchReplica(replica, "caf")).find(({ id }) => id === "b")).toMatchObject({
    id: "b",
    path: ["Reading room"],
    match: "title",
    titleMatches: [{ from: 0, to: 4 }],
  });
  expect((await searchReplica(replica, "kaffeehau"))[0]).toMatchObject({
    id: "passage",
    match: "content",
    locator: { pageId: "passage", block: "block-1", find: "Kaffeehäuser" },
    snippet: expect.stringContaining("\u0001Kaffeehäuser\u0002"),
    excerpt: "A line\n🌿 Späte Kaffeehäuser, Straße, 京都国立博物館.",
    excerptMatches: [{ from: 16, to: 28 }],
  });
  // Inside a word, as the web: no match.
  expect(await searchReplica(replica, "ehauser")).toEqual([]);
  // A run of CJK characters is one word.
  expect((await searchReplica(replica, "京都"))[0]?.locator.find).toBe("京都国立博物館");
  expect(await searchReplica(replica, "都国立")).toEqual([]);
  expect(await searchReplica(replica, "strasse")).toEqual([]);
  expect(matchRanges("🌿 e\u0301", ["e"])).toEqual([{ from: 3, to: 5 }]);
});

it("finds terms across blocks and a catalog title", async () => {
  const { replica } = await open();
  await catalog(replica, [{ ...page("p"), title: "Short QR" }, page("q")]);
  await replica.write((tx) => saveBody(tx, "p", body("First specimen", "Second passage")));
  expect((await searchReplica(replica, "specimen passage"))[0]).toMatchObject({ id: "p", match: "content" });
  expect((await searchReplica(replica, "QR specimen"))[0]).toMatchObject({ id: "p", locator: { find: "specimen" } });
  expect(await searchReplica(replica, "QR missing")).toEqual([]);
});

it("limits results, accepts cancellation and ignores rows without an authorized page frame", async () => {
  const { replica } = await open();
  await catalog(
    replica,
    Array.from({ length: 60 }, (_, i) => ({ ...page(String(i)), title: "Exactly" })),
  );
  await replica.write((tx) => saveBody(tx, "inaccessible", body("forbidden-syllable")));
  expect(await searchReplica(replica, "exa", { limit: 900 })).toHaveLength(maxResults);
  expect(await searchReplica(replica, "forbidden")).toEqual([]);
  const controller = new AbortController();
  const search = searchReplica(replica, "exact", { signal: controller.signal });
  controller.abort();
  expect(await search).toEqual([]);
});

it("counts only the matches the filters keep when it decides whether there are too many to score", async () => {
  const { replica } = await open();
  const changed = (minute: number) => {
    const updatedAt = new Date(now + minute * 60_000).toISOString();
    return { createdAt: updatedAt, updatedAt, createdByName: null, updatedByName: null };
  };
  await catalog(replica, [
    { ...page("exact"), title: "Harvest", library: changed(0) },
    ...Array.from({ length: 320 }, (_, i) => ({ ...page(`page${i}`), title: `Harvest of year ${i}`, library: changed(i + 1) })),
    { ...page("newest", "w2"), title: "Notes on harvest and storage", library: changed(1_000) },
    { ...page("best", "w2"), title: "Harvest list", library: changed(500) },
  ]);
  const ids = async (filters?: { workspaceId: string }) => (await searchReplica(replica, "harvest", { limit: 3, filters })).map(({ id }) => id);
  expect(await ids()).toEqual(["exact", "newest", "best"]);
  expect(await ids({ workspaceId: "w" })).toEqual(["exact", "page319", "page318"]);
  expect(await ids({ workspaceId: "w2" })).toEqual(["best", "newest"]);
});

it("rejects indexed text for a catalog page whose body is missing", async () => {
  const { replica } = await open();
  await catalog(replica, [page("p")]);
  await replica.write((tx) => indexEntries(tx, { pageId: "p", kind: "document" }, [{ key: "stale", text: "xyzzystale" }]));
  expect(await searchReplica(replica, "xyzzystale")).toEqual([]);
});

async function assertTextPurged(replica: Awaited<ReturnType<typeof open>>["replica"], pageId: string, term: string) {
  // The removal worker rewrites the FTS index without the removed words.
  await finishSearchPurges(replica);
  expect(await replica.read("SELECT id FROM replica_search_entries WHERE page_id = ? AND source = 'document'", [pageId])).toEqual([]);
  expect(await replica.read("SELECT rowid FROM replica_search WHERE replica_search MATCH ?", [term])).toEqual([]);
  // The token is ASCII, so check the FTS data blocks (secure-delete) and the stored body themselves as well as MATCH.
  const hex = Buffer.from(term).toString("hex").toUpperCase();
  expect(await replica.read("SELECT id FROM replica_search_data WHERE instr(hex(block), ?) > 0", [hex])).toEqual([]);
  expect(await replica.read("SELECT id FROM search_pages WHERE instr(body, ?) > 0", [term])).toEqual([]);
  expect(await searchReplica(replica, term)).toEqual([]);
}

it.each(["eviction", "unavailable", "generation", "revocation", "type change", "recovery"] as const)(
  "purges Document CT and FTS shadow data after %s",
  async (path) => {
    const { replica } = await open();
    const frame = page("p");
    const term = "xyzzymarker";
    await catalog(replica, [frame]);
    await replica.write((tx) => saveBody(tx, "p", body(term)));
    expect(await searchReplica(replica, term)).toHaveLength(1);
    if (path === "eviction") await replica.write((tx) => removePage(tx, "p"));
    if (path === "unavailable")
      await replica.write(function* (tx) {
        yield* tx.run({ table: "download_pages" }, "UPDATE download_pages SET reason = 'body_unavailable' WHERE page_id = 'p'");
      });
    if (path === "generation") {
      await replica.write((tx) => markReset(tx, "generation_changed"));
      expect(await searchReplica(replica, term)).toEqual([]);
      await catalog(replica, [frame], "c".repeat(32));
    }
    if (path === "revocation") await catalog(replica, []);
    if (path === "type change") await catalog(replica, [{ ...frame, pageType: "notebook" }]);
    if (path === "recovery") await replica.write(purgeReplicaDerivedData);
    await assertTextPurged(replica, "p", term);
    if (path === "revocation" || path === "recovery") {
      expect(await replica.read("SELECT id FROM replica_search_entries WHERE page_id = 'p'")).toEqual([]);
    } else {
      expect(await searchReplica(replica, "p")).toHaveLength(1);
    }
  },
);

it("upgrades the main database replica, preserving its projection and resuming search backfill after interruption", async () => {
  const fault = writeFault();
  const firstSearch = replicaMigrations.findIndex(({ id }) => id === 400);
  expect(firstSearch).toBeGreaterThan(0);
  const f = await open(fault.driver, replicaMigrations.slice(0, firstSearch));
  const frames = [
    { ...sidebar, hidden: [] },
    { ...page("p"), title: "Existing title" },
  ];
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "database_selections" }, "INSERT INTO database_selections(key, database_id) VALUES ('selection', 'database')");
    for (const frame of frames) {
      yield* tx.run({ table: "sync_frames" }, "INSERT INTO sync_frames VALUES (?, ?)", [
        frame.type === "sidebar" ? "sidebar" : "page:" + frame.id,
        JSON.stringify(frame),
      ]);
    }
    yield* tx.run({ table: "sync_catalog" }, "INSERT INTO sync_catalog VALUES (1, ?, NULL, 'session', NULL)", [JSON.stringify({ incarnation: generation })]);
    yield* tx.run({ table: "download_pages" }, "INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES ('p', 'document', ?, '1', ?)", [
      generation,
      body("backfill passage"),
    ]);
  });
  let replica = await f.reopen();
  expect(await replica.read("SELECT key, database_id FROM database_selections")).toEqual([{ key: "selection", database_id: "database" }]);
  expect(await replica.read("SELECT version, id FROM replica_migrations ORDER BY version")).toEqual(
    replicaMigrations.map(({ id }, index) => ({ version: index + 1, id })),
  );
  expect(await new CaptureQueue(replica).list()).toEqual([]);
  fault.interruptAfter(2);
  await expect(resumeSearchIndex(replica, () => true)).rejects.toThrow();
  replica = await f.reopen();
  expect(await replica.read("SELECT page_id FROM search_backfill")).toHaveLength(2);
  await resumeSearchIndex(replica, () => true);
  expect(await replica.read("SELECT page_id FROM search_backfill")).toEqual([]);
  expect(await searchReplica(replica, "existing")).toHaveLength(1);
  expect(await searchReplica(replica, "backfill")).toHaveLength(1);
  const indexed = await replica.read("SELECT id, text FROM replica_search_entries ORDER BY id");
  replica = await f.reopen();
  await resumeSearchIndex(replica, () => true);
  expect(await replica.read("SELECT id, text FROM replica_search_entries ORDER BY id")).toEqual(indexed);
});

it.each(["search only", "search and capture"] as const)(
  "quarantines the old development layout with %s and opens a clean replica after reset",
  async (layout) => {
    const migrationId = layout === "search only" ? 400 : 401;
    const lastMigration = replicaMigrations.findIndex(({ id }) => id === migrationId);
    expect(lastMigration).toBeGreaterThan(0);
    const legacy = replicaMigrations.slice(0, lastMigration + 1).filter(({ id }) => id !== 500);
    const root = await mkdtemp(join(tmpdir(), "nibloft-r05-legacy-"));
    cleanup.push(() => removeTestTempDir(root));
    const files = nodeFiles(root);
    const old = await new ReplicaManager(nodeSql, files, legacy).open(identity);
    try {
      await old.write(function* (tx) {
        yield* seedHistoricalCatalog(tx, [{ ...sidebar, hidden: [] }, { ...page("p"), title: "Development title" }], generation, now);
        yield* saveBody(tx, "p", body("Development passage"));
      });
      expect(await old.read("SELECT original FROM replica_search_entries WHERE source = 'document'")).toEqual([{ original: "Development passage" }]);
      if (layout === "search and capture") await new CaptureQueue(old).confirm({ text: "Development capture" }, "legacy");
    } finally {
      await old.close();
    }

    const current = new ReplicaManager(nodeSql, files);
    current.registerUnsentWork(pendingCaptureWork);
    await expect(current.open(identity)).rejects.toMatchObject({ code: "migration" });
    await expect(current.open(identity)).rejects.toMatchObject({ code: "corrupt" });
    if (layout === "search and capture") {
      await expect(current.delete(identity)).rejects.toMatchObject({ code: "pending-work" });
      expect((await current.salvageQuarantined(identity)).featureWork.R05?.capture_queue?.rows).toMatchObject([{ id: "legacy", text: "Development capture" }]);
    }
    await current.delete(identity, { discardUnsent: true });
    await expect(current.salvageQuarantined(identity)).rejects.toMatchObject({ code: "identity-mismatch" });
    const fresh = await current.open(identity);
    try {
      expect(await searchReplica(fresh, "Development")).toEqual([]);
      expect(await fresh.read("SELECT original FROM replica_search_entries")).toEqual([]);
      expect(await fresh.read("SELECT rowid FROM replica_search WHERE replica_search MATCH 'development'")).toEqual([]);
      expect(await new CaptureQueue(fresh).list()).toEqual([]);
    } finally {
      await fresh.close();
    }
  },
);

// The body write takes six statements: the download, the passages (removed, added), their links, the page's row in
// the index, then the commit, whose response is lost.
it.each([1, 2, 3, 4, 5, 6])("recovers a consistent Document and index after interruption at write %s", async (step) => {
  const fault = writeFault();
  const f = await open(fault.driver);
  await catalog(f.replica, [page("p")]);
  await f.replica.write((tx) => saveBody(tx, "p", body("earliervalue")));
  fault.interruptAfter(step);
  await expect(f.replica.write((tx) => saveBody(tx, "p", body("newervalue")))).rejects.toThrow();
  const reopened = await f.reopen();
  const [before, after] = await Promise.all([searchReplica(reopened, "earliervalue"), searchReplica(reopened, "newervalue")]);
  expect([before.length, after.length]).toEqual(step === 6 ? [0, 1] : [1, 0]);
});
