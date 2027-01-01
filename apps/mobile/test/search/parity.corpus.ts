import * as Y from "yjs";
import { indexableDocument } from "../../src/search/document";
import { indexDocumentEntries, resumeSearchIndex } from "../../src/search/indexing";
import { maxResults, querySearch } from "../../src/search/query";
import type { Replica } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { storageTransaction } from "../../src/storage/transaction";
import { replaceCatalog } from "../../src/sync/catalog";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import { SEARCH_SNIPPET_TOKENS, SEARCH_TOKENIZER, SEARCH_WEIGHTS } from "../../src/reuse/search";
import type { Task, WriteTransaction } from "../../src/storage";
import { defineCorpus, type Value } from "../runtime/suite";
import type { StorageFixture } from "../storage/storage.corpus";
import { parityCases, parityExceptions, parityPages, paritySeparateCases, type ParityException, type ParityPage } from "./parity";

// The search parity fixture on the platform's SQLite: under Node in runtime.test.ts and on the iPad simulator in the
// embedded runtime test, against the same expected results as the real server (parity-real-server.test.mjs).
const identity = { canonicalOrigin: "https://parity.example", instanceId: "c".repeat(32), accountId: "parity" };
const incarnation = "d".repeat(32);
const now = 1_800_000_000_000;

function documentBody({ key, text = [], links = [] }: ParityPage) {
  const doc = new Y.Doc();
  try {
    const fragment = doc.getXmlFragment("default");
    const link = (pageId: string) => {
      const node = new Y.XmlElement("pageLink");
      node.setAttribute("pageId", pageId);
      return node;
    };
    for (const [i, content] of [...text.map((paragraph) => new Y.XmlText(paragraph)), ...links.map(link)].entries()) {
      const node = new Y.XmlElement("paragraph");
      fragment.insert(i, [node]);
      node.setAttribute("blockId", `${key}-${i}`);
      node.insert(0, [content]);
    }
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

/** The account's replica as the server's catalog and downloads would leave it: pages in creation order. */
async function load(replica: Replica, pages: ParityException["pages"], favorite?: string) {
  const database = pages.some((page) => page.cells !== undefined) ? "database" : undefined;
  const tree = (i: number, parentId: string | null) => ({ section: "space" as const, parentId, createdAt: now + i * 3, spaceRow: i + 1, sharedGrant: null });
  const at = (i: number) => new Date(now + i * 3).toISOString();
  const frames: MobileCatalogEntry[] = [
    { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null },
    { type: "space", id: "w", name: "Parity", kind: "shared", icon: null, role: "owner", order: 0 },
    ...(database
      ? [{ type: "page" as const, id: database, workspaceId: "w", parentId: null, kind: "database" as const, pageType: null, title: "Invoices", icon: null, position: 0, role: "full" as const, tree: tree(-1, null) }]
      : []),
    ...pages.map((page, i): MobileCatalogEntry => {
      const parentId = page.cells !== undefined ? database! : (page.parent ?? null);
      return {
        type: "page",
        id: page.key,
        workspaceId: "w",
        parentId,
        kind: page.cells !== undefined ? "row" : "page",
        pageType: page.pageType ?? null,
        title: page.title,
        icon: null,
        position: i,
        role: "full",
        // The texts are written after all pages were created.
        library: { createdAt: at(i), updatedAt: at(page.text ? pages.length + i : i), createdByName: null, updatedByName: null },
        tree: tree(i, parentId),
      };
    }),
    ...(favorite ? [{ type: "favorite" as const, pageId: favorite, order: 0 }] : []),
  ];
  await replaceCatalog(replica, "session", { incarnation, seq: "1", frameCount: frames.length, proof: "x".repeat(43) }, frames, now);
  await replica.write(function* (tx) {
    for (const page of pages) {
      if (!page.text || page.downloaded === false || page.cells !== undefined) continue;
      const bytes = documentBody(page);
      yield* tx.run(
        { table: "download_pages", key: page.key },
        "INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES (?, 'document', ?, '1', ?)",
        [page.key, incarnation, bytes],
      );
      yield* indexDocumentEntries(tx, page.key, indexableDocument(bytes));
    }
    // Opened just now: recency must not rank.
    if (favorite) yield* tx.run({ table: "download_visits" }, "INSERT INTO download_visits(page_id, opened_at) VALUES (?, ?)", [favorite, now + 60_000]);
  });
}

/**
 * One random history of edits and removals on an index configured as the page index (test/search/fts5.test.ts):
 * how many steps a query for "x" returned other rows than the content table holds.
 */
function* history(tx: WriteTransaction, secureDelete: boolean, seed: number): Task<{ wrong: number }> {
  const sql = storageTransaction(tx);
  const change = { table: "replica_search_entries" };
  yield* sql.runInternal(change, "CREATE TABLE temp.history_pages(id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '')");
  yield* sql.runInternal(
    change,
    `CREATE VIRTUAL TABLE temp.history USING fts5(title, body, content = 'history_pages', content_rowid = 'id', tokenize = '${SEARCH_TOKENIZER}', prefix = '2 3')`,
  );
  yield* sql.runInternal(change, `INSERT INTO temp.history(history, rank) VALUES ('secure-delete', ${secureDelete ? 1 : 0})`);
  const write = function* (id: number, before: { title: string; body: string } | undefined, after: { title: string; body: string } | undefined) {
    if (before) yield* sql.runInternal(change, "INSERT INTO temp.history(history, rowid, title, body) VALUES ('delete', ?, ?, ?)", [id, before.title, before.body]);
    if (before) yield* sql.runInternal(change, "DELETE FROM temp.history_pages WHERE id = ?", [id]);
    if (after) yield* sql.runInternal(change, "INSERT INTO temp.history_pages(id, title, body) VALUES (?, ?, ?)", [id, after.title, after.body]);
    if (after) yield* sql.runInternal(change, "INSERT INTO temp.history(rowid, title, body) VALUES (?, ?, ?)", [id, after.title, after.body]);
  };
  let state = seed;
  const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
  const words = ["straße", "café", "京都国立博物館", "שלום", "leaf", "naïve", "near", "x", "y", "ab", "shared", "passage"];
  const sentence = (n: number) => Array.from({ length: n }, () => words[Math.floor(random() * words.length)]).join(" ");
  const rows = new Map<number, { title: string; body: string }>();
  let wrong = 0;
  for (let step = 0; step < 300; step++) {
    const id = 1 + Math.floor(random() * 12);
    const op = Math.floor(random() * 4);
    const current = rows.get(id);
    const next =
      op === 0
        ? { title: sentence(3), body: current?.body ?? "" }
        : op === 1 && current
          ? { title: current.title, body: random() < 0.4 ? "shared passage " + "x ".repeat(300) : sentence(14) }
          : op === 2 && current
            ? { title: current.title, body: "" }
            : op === 3 && current
              ? undefined
              : current;
    if (next !== current) {
      yield* write(id, current, next);
      if (next) rows.set(id, next);
      else rows.delete(id);
    }
    const found = (yield* tx.all<{ rowid: number }>(`SELECT rowid FROM temp.history WHERE history MATCH '"x"' ORDER BY rowid`)).map(({ rowid }) => rowid);
    const expected = [...rows]
      .filter(([, row]) => ` ${row.title} ${row.body} `.includes(" x "))
      .map(([id]) => id)
      .sort((a, b) => a - b);
    if (JSON.stringify(found) !== JSON.stringify(expected)) wrong++;
  }
  // FTS5's integrity check reports damage as an error, which ends the write: run only where none is expected.
  if (!secureDelete) yield* sql.runInternal(change, "INSERT INTO temp.history(history, rank) VALUES ('integrity-check', 1)");
  yield* sql.runInternal(change, "DROP TABLE temp.history");
  yield* sql.runInternal(change, "DROP TABLE temp.history_pages");
  return { wrong };
}

const clock = () => globalThis.performance?.now() ?? Date.now();
const round = (ms: number) => Math.round(ms * 10) / 10;
function timings(samples: number[]) {
  // Hermes has no Array.prototype.toSorted.
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (fraction: number) => round(sorted[Math.ceil(sorted.length * fraction) - 1]!);
  return { p50: at(0.5), p95: at(0.95), worst: round(sorted[sorted.length - 1]!) };
}
const benchmarkQueries = ["c", "ca", "caf", "cafe", "lesson", "京都", "京都国", "atlas", "plants", "nohit", "straße", "édition", "zq", "climbing plants", "ca pl", "notes 1"];

/**
 * Query times on the corpus of test/search/benchmark.test.ts at 1× (20,000 pages, 2,000 Documents of 8 passages), plus
 * the slow case: 20 Documents of 500 blocks with the word only in the last block. Built with SQL rather than through
 * downloads, so that it fits in the device check's time; the rows are the ones the downloads would write.
 */
async function queryTimes(replica: Replica) {
  const frames: MobileCatalogEntry[] = [
    { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null },
    { type: "space", id: "w", name: "Benchmark", kind: "shared", icon: null, role: "owner", order: 0 },
  ];
  await replaceCatalog(replica, "session", { incarnation, seq: "1", frameCount: frames.length, proof: "x".repeat(43) }, frames, now);
  const started = clock();
  const frame = (id: string, title: string, i: string) =>
    `json_object('type', 'page', 'id', ${id}, 'workspaceId', 'w', 'parentId', NULL, 'kind', 'page', 'pageType', NULL, 'title', ${title},
      'icon', NULL, 'position', ${i}, 'role', 'full',
      'tree', json_object('section', 'space', 'parentId', NULL, 'createdAt', ${now} + ${i} * 3, 'spaceRow', ${i} + 1, 'sharedGrant', NULL))`;
  await replica.write(function* (tx) {
    const sql = storageTransaction(tx);
    const entries = { table: "replica_search_entries" };
    yield* sql.runInternal(
      { table: "sync_frames" },
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 19999)
       INSERT INTO sync_frames(key, frame) SELECT 'page:' || id, ${frame("id", "title", "i")} FROM (
         SELECT i, 'p' || printf('%06d', i) AS id, CASE WHEN i = 10000 THEN 'Unique atlas document'
           ELSE 'Catalog lesson ' || CASE WHEN i % 8 THEN 'Field notes' ELSE 'Café resource' END || ' ' || i END AS title FROM n)`,
    );
    yield* sql.runInternal(
      { table: "sync_frames" },
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 19)
       INSERT INTO sync_frames(key, frame) SELECT 'page:' || id, ${frame("id", "'Long document ' || i", "20000 + i")} FROM (SELECT i, 'long' || i AS id FROM n)`,
    );
    // The catalog's title entries; their triggers add the pages to the index.
    yield* sql.runInternal(
      entries,
      `INSERT INTO replica_search_entries(page_id, source, is_title, entry_key, text, original, search_mask)
       SELECT substr(key, 6), 'catalog', 1, 'catalog:title', '', frame ->> 'title', 0 FROM sync_frames WHERE key GLOB 'page:*' ORDER BY key`,
    );
    // Passages as indexDocumentEntries writes them: the text folded as fold() does for these words.
    yield* sql.runInternal(
      entries,
      `WITH RECURSIVE d(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM d WHERE i < 1999), b(j) AS (SELECT 0 UNION ALL SELECT j + 1 FROM b WHERE j < 7)
       INSERT INTO replica_search_entries(page_id, source, is_title, entry_key, text, original, locator, search_mask)
       SELECT id, 'document', 0, 'block:' || j, replace(lower(original), 'é', 'e'), original, json_object('block', 'block-' || j), 0 FROM (
         SELECT 'p' || printf('%06d', i) AS id, j, 'Passage ' || j || ' from Document ' || i || '. '
           || CASE WHEN i = 1999 THEN 'Unique Kyoto 京都国立博物館.' ELSE 'Straße Café édition.' END || ' '
           || 'A comparison of climbing plants and natural history, with practical questions for collecting samples. '
           || 'A comparison of climbing plants and natural history, with practical questions for collecting samples. ' AS original
         FROM d, b)`,
    );
    yield* sql.runInternal(
      entries,
      `WITH RECURSIVE d(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM d WHERE i < 19), b(j) AS (SELECT 0 UNION ALL SELECT j + 1 FROM b WHERE j < 499)
       INSERT INTO replica_search_entries(page_id, source, is_title, entry_key, text, original, locator, search_mask)
       SELECT id, 'document', 0, 'block:' || j, lower(original), original, json_object('block', 'block-' || j), 0 FROM (
         SELECT 'long' || i AS id, j, 'Block ' || j || ' of a long Document about field notes and river crossings'
           || CASE WHEN j = 499 THEN ', with zqfinalword at the end.' ELSE '.' END AS original FROM d, b)`,
    );
    yield* tx.run(
      { table: "download_pages" },
      `INSERT INTO download_pages(page_id, kind, generation, version, body)
       SELECT DISTINCT page_id, 'document', ?, '1', x'00' FROM replica_search_entries WHERE source = 'document'`,
      [incarnation],
    );
    yield* sql.runInternal(
      entries,
      `UPDATE search_pages SET body = (SELECT group_concat(original, char(10)) FROM (
         SELECT original FROM replica_search_entries e WHERE e.page_id = search_pages.page_id AND e.source = 'document' ORDER BY e.id))
       WHERE page_id IN (SELECT page_id FROM download_pages)`,
    );
  });
  const built = clock() - started;
  const samples = new Map(benchmarkQueries.map((query) => [query, [] as number[]]));
  const slow: number[] = [];
  const found: Record<string, number> = {};
  for (let run = 0; run < 12; run++) {
    for (const [query, times] of samples) {
      const start = clock();
      const { hits } = await querySearch(replica, query, { limit: maxResults });
      times.push(clock() - start);
      found[query] = hits.length;
    }
    const start = clock();
    const { hits } = await querySearch(replica, "zqfinalword", { limit: maxResults });
    slow.push(clock() - start);
    found.zqfinalword = hits.length;
    if (hits[0]?.locator.block !== "block-499") throw new Error(`The slow case opened ${JSON.stringify(hits[0]?.locator)}`);
  }
  const all = [...samples.values()].flat();
  return {
    pages: 20_020,
    built: round(built),
    all: timings(all),
    slowCase: timings(slow),
    byQuery: Object.fromEntries([...samples].map(([query, times]) => [query, { ...timings(times), hits: found[query]! }])),
    slowHits: found.zqfinalword!,
  };
}

/** The background rebuild's pace: Documents of 40 paragraphs projected from their Yjs bytes, as after migration 402. */
async function rebuildPace(replica: Replica) {
  const count = 120;
  const frames: MobileCatalogEntry[] = [
    { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null },
    { type: "space", id: "w", name: "Rebuild", kind: "shared", icon: null, role: "owner", order: 0 },
    ...Array.from({ length: count }, (_, i): MobileCatalogEntry => ({
      type: "page",
      id: `r${i}`,
      workspaceId: "w",
      parentId: null,
      kind: "page",
      pageType: null,
      title: `Rebuilt ${i}`,
      icon: null,
      position: i,
      role: "full",
      tree: { section: "space", parentId: null, createdAt: now + i, spaceRow: i + 1, sharedGrant: null },
    })),
  ];
  await replaceCatalog(replica, "session", { incarnation, seq: "1", frameCount: frames.length, proof: "x".repeat(43) }, frames, now);
  await replica.write(function* (tx) {
    for (let i = 0; i < count; i++) {
      const text = Array.from({ length: 40 }, (_, j) => `Paragraph ${j} of rebuilt Document ${i}: notes on climbing plants, rivers and café édition samples.`);
      yield* tx.run({ table: "download_pages", key: `r${i}` }, "INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES (?, 'document', ?, '1', ?)", [
        `r${i}`,
        incarnation,
        documentBody({ key: `r${i}`, title: "", text }),
      ]);
    }
    yield* tx.run({ table: "search_backfill" }, "INSERT OR IGNORE INTO search_backfill SELECT 'document', page_id FROM download_pages");
  });
  const start = clock();
  await resumeSearchIndex(replica, () => true);
  const elapsed = clock() - start;
  const [left] = await replica.read<{ n: number }>("SELECT count(*) AS n FROM search_backfill");
  const hits = (await querySearch(replica, "paragraph 39", { limit: maxResults })).hits.length;
  return { documents: count, paragraphs: 40, ms: round(elapsed), perDocument: round(elapsed / count), left: left?.n ?? -1, hits };
}

export function searchParityCorpus(createFixture: () => Promise<StorageFixture>) {
  async function withReplica(run: (replica: Replica) => Promise<Value>) {
    const fixture = await createFixture();
    const replica = await new ReplicaManager(fixture.sql, fixture.files).open(identity);
    try {
      return await run(replica);
    } finally {
      await replica.close();
      await fixture.cleanup();
    }
  }
  const keys = async (replica: Replica, query: string) => (await querySearch(replica, query)).hits.map(({ id }) => id);

  return defineCorpus("search parity", (test, fact) => {
    test(
      "the device's search returns the fixture's pages in the server's order",
      () =>
        withReplica(async (replica) => {
          await load(replica, parityPages, "tomato1");
          const results: Record<string, Value> = {};
          for (const { name, query } of parityCases) results[name] = await keys(replica, query);
          return results;
        }),
      Object.fromEntries(parityCases.map(({ name, expected }) => [name, [...expected]])),
    );
    test(
      "other pages on the device don't change the order",
      () =>
        withReplica(async (replica) => {
          const long = Array.from({ length: 40 }, (_, i) => ({ key: `long${i}`, title: `Protocol ${i}`, text: ["Something else entirely. ".repeat(200)] }));
          await load(replica, [...parityPages, ...long]);
          return keys(replica, "tomato");
        }),
      [...parityCases.find(({ query }) => query === "tomato")!.expected],
    );
    test(
      "the device's extracts mark the same words",
      () =>
        withReplica(async (replica) => {
          await load(replica, parityPages);
          const hits = (await querySearch(replica, "orchid")).hits;
          return hits.map(({ id, snippet, match, excerpt, excerptMatches, titleMatches }) => ({ id, snippet, match: match ?? null, excerpt, excerptMatches, titleMatches }));
        }),
      [
        {
          id: "orchid",
          snippet: "Water weekly.",
          match: "title",
          excerpt: "Water weekly.",
          excerptMatches: [],
          titleMatches: [{ from: 0, to: 6 }],
        },
        {
          id: "watering",
          snippet: "Every \u0001orchid\u0002 needs water in summer.",
          match: "content",
          excerpt: "Every orchid needs water in summer.",
          excerptMatches: [{ from: 6, to: 12 }],
          titleMatches: [],
        },
      ],
    );
    for (const exception of [...parityExceptions, ...paritySeparateCases]) {
      test(
        `own corpus: ${exception.name}`,
        () =>
          withReplica(async (replica) => {
            await load(replica, exception.pages);
            const response = await querySearch(replica, exception.query, exception.kind ? { filters: { kind: exception.kind } } : undefined);
            return { hits: response.hits.map(({ id }) => id), filesNotOnDevice: response.filesNotOnDevice ?? false };
          }),
        { hits: [...exception.ipad], filesNotOnDevice: exception.kind === "file" },
      );
    }
    test(
      "the page index's SQLite features give the same results as Node's",
      () =>
        withReplica(async (replica) => {
          const out: Record<string, Value> = {};
          await replica.write(function* (tx) {
            const sql = storageTransaction(tx);
            const change = { table: "replica_search_entries" };
            yield* sql.runInternal(change, "CREATE TABLE temp.feature_pages(id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', cells TEXT NOT NULL DEFAULT '') STRICT");
            yield* sql.runInternal(
              change,
              `CREATE VIRTUAL TABLE temp.feature USING fts5(title, body, cells, content = 'feature_pages', content_rowid = 'id', tokenize = '${SEARCH_TOKENIZER}', prefix = '2 3')`,
            );
            yield* sql.runInternal(
              change,
              `INSERT INTO temp.feature_pages(id, title, body) VALUES
                (1, 'Kaffeehäuser in Wien', 'Die Straße der Cafés: ein Kaffeehaus neben dem anderen, Melange und Strudel.'),
                (2, 'Naïve café notes', 'A café list. CAFE au lait; café crème; the naive reader skips accents.'),
                (3, '東京国立博物館', '博物館の展示 and café visits in 東京'),
                (4, 'Ελληνικά', 'Η Αθήνα έχει καφέ')`,
            );
            yield* sql.runInternal(change, "INSERT INTO temp.feature(feature) VALUES ('rebuild')");
            const w = SEARCH_WEIGHTS;
            const query = (match: string) =>
              tx.all<{ id: number; score: number; snippet: string; highlight: string }>(
                `SELECT rowid AS id, round(bm25(feature, ${w.title}, ${w.body}, ${w.cells}), 6) AS score,
                   snippet(feature, 1, char(1), char(2), '…', ${SEARCH_SNIPPET_TOKENS}) AS snippet,
                   highlight(feature, 0, '[', ']') AS highlight
                 FROM feature WHERE feature MATCH ? ORDER BY bm25(feature, ${w.title}, ${w.body}, ${w.cells}), rowid`,
                [match],
              );
            out.cafe = yield* query('"cafe"');
            out.prefix = yield* query('"kaffeeh"*');
            out.twoWords = yield* query('"cafe" "naive"');
            out.cjk = yield* query('"東京"*');
            out.greek = yield* query('"αθηνα"');
            yield* sql.runInternal(change, "INSERT INTO temp.feature(feature, rowid, title, body, cells) SELECT 'delete', id, title, body, cells FROM temp.feature_pages WHERE id = 2");
            yield* sql.runInternal(change, "DELETE FROM temp.feature_pages WHERE id = 2");
            yield* sql.runInternal(change, "INSERT INTO temp.feature(feature) VALUES ('optimize')");
            out.afterDeleteAndOptimize = (yield* tx.all<{ id: number }>("SELECT rowid AS id FROM feature WHERE feature MATCH '\"cafe\"' ORDER BY rowid")).map(({ id }) => id);
            yield* sql.runInternal(change, "INSERT INTO temp.feature(feature, rank) VALUES ('integrity-check', 1)");
            yield* sql.runInternal(change, "INSERT INTO temp.feature(feature) VALUES ('delete-all')");
            out.afterDeleteAll = (yield* tx.all<{ n: number }>("SELECT count(*) AS n FROM feature WHERE feature MATCH '\"cafe\"'"))[0]!.n;
            yield* sql.runInternal(change, "INSERT INTO temp.feature(feature) VALUES ('rebuild')");
            out.afterRebuild = (yield* tx.all<{ id: number }>("SELECT rowid AS id FROM feature WHERE feature MATCH '\"cafe\"' ORDER BY rowid")).map(({ id }) => id);
            // STRICT, as the replica's tables (a refused value would be an error, which ends the write).
            out.strict = (yield* tx.all<{ name: string; strict: number }>(
              "SELECT name, strict FROM pragma_table_list WHERE schema = 'temp' AND name IN ('feature_pages', 'feature') ORDER BY name",
            )) as unknown as Value;
            const [row] = yield* tx.all<{ path: string | null; subsec: number; whole: number }>(
              `SELECT '{"tree":{"createdAt":1.5,"title":"Café"}}' ->> '$.tree.title' AS path,
                 unixepoch('2026-12-20T10:11:12.345Z', 'subsec') AS subsec, unixepoch('2026-12-20T10:11:12.345Z') AS whole`,
            );
            out.json = row ?? null;
            yield* sql.runInternal(change, "DROP TABLE temp.feature");
            yield* sql.runInternal(change, "DROP TABLE temp.feature_pages");
          });
          return out;
        }),
    );
    test("random edits and removals keep the index exact without secure-delete", () =>
      withReplica(async (replica) => {
        const results: Value[] = [];
        await replica.write(function* (tx) {
          for (let seed = 1; seed <= 12; seed++) results.push(yield* history(tx, false, seed));
        });
        return results;
      }),
      Array.from({ length: 12 }, () => ({ wrong: 0 })),
    );
    fact("random edits and removals with FTS5 secure-delete", () =>
      withReplica(async (replica) => {
        const results: { wrong: number }[] = [];
        await replica.write(function* (tx) {
          for (let seed = 1; seed <= 12; seed++) results.push(yield* history(tx, true, seed));
        });
        return { historiesWrong: results.filter(({ wrong }) => wrong > 0).length, of: results.length, wrongSteps: results.map(({ wrong }) => wrong) };
      }),
    );
    fact("query times at the benchmark's scale", () => withReplica(queryTimes));
    fact("background rebuild pace", () => withReplica(rebuildPace));
    fact("SQLite version and FTS5 options", () =>
      withReplica(async (replica) => {
        const [row] = await replica.read<{ version: string; options: string }>(
          "SELECT sqlite_version() AS version, (SELECT group_concat(compile_options, ' ') FROM pragma_compile_options WHERE compile_options LIKE '%FTS%') AS options",
        );
        return row ? { version: row.version, options: row.options } : null;
      }),
    );
    // The page index avoids FTS5 secure-delete (src/search/migration.ts). Record whether this SQLite shows the defect.
    fact("FTS5 secure-delete leaves a deleted row matching", () =>
      withReplica(async (replica) => {
        let wrong = 0;
        await replica.write(function* (tx) {
          const sql = storageTransaction(tx);
          const change = { table: "replica_search_entries" };
          yield* sql.runInternal(change, "CREATE VIRTUAL TABLE temp.secure_probe USING fts5(t, b, tokenize = 'unicode61')");
          yield* sql.runInternal(change, "INSERT INTO temp.secure_probe(secure_probe, rank) VALUES ('secure-delete', 1)");
          let seed = 1;
          const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
          const vocabulary = ["straße", "café", "京都国立博物館", "leaf", "naïve", "near", "x", "y", "ab", "shared"];
          const sentence = (n: number) => Array.from({ length: n }, () => vocabulary[Math.floor(random() * vocabulary.length)]).join(" ");
          const rows = new Map<number, { t: string; b: string }>();
          for (let step = 0; step < 400; step++) {
            const id = 1 + Math.floor(random() * 12);
            const op = Math.floor(random() * 4);
            const current = rows.get(id);
            const next =
              op === 0 ? { t: sentence(3), b: current?.b ?? "" } : op === 1 && current ? { t: current.t, b: random() < 0.4 ? "x ".repeat(300) : sentence(14) } : op === 2 && current ? { t: current.t, b: "" } : undefined;
            if (current) yield* sql.runInternal(change, "DELETE FROM temp.secure_probe WHERE rowid = ?", [id]);
            if (next) yield* sql.runInternal(change, "INSERT INTO temp.secure_probe(rowid, t, b) VALUES (?, ?, ?)", [id, next.t, next.b]);
            if (next) rows.set(id, next);
            else rows.delete(id);
          }
          const found = (yield* tx.all<{ rowid: number }>("SELECT rowid FROM temp.secure_probe WHERE secure_probe MATCH 'x'")).map(({ rowid }) => rowid);
          const expected = [...rows].filter(([, row]) => `${row.t} ${row.b}`.split(" ").includes("x")).map(([id]) => id);
          wrong = found.filter((id) => !expected.includes(id)).length + expected.filter((id) => !found.includes(id)).length;
          yield* sql.runInternal(change, "DROP TABLE temp.secure_probe");
        });
        return { wrongRows: wrong };
      }),
    );
  });
}
