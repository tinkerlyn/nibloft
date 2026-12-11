import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { removePage } from "../../src/downloads/purge";
import { LOCALES, tIn } from "../../src/reuse/i18n";
import { finishSearchPurges, indexEntries, resumeSearchIndex } from "../../src/search/indexing";
import { querySearch, readSearchPassage, searchReplica, searchTerms } from "../../src/search/query";
import { purgeReplicaDerivedData } from "../../src/storage";
import type { SqlDriver } from "../../src/storage/driver";
import { storageTransaction } from "../../src/storage/transaction";
import { SyncEngine } from "../../src/sync";
import { applyChanges, base64url, markReset, readFrames } from "../../src/sync/catalog";
import { nodeSql } from "../storage/node-driver";
import { body, catalog, generation, now, page, saveBody, searchFixture, writeFault } from "./fixtures";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function open(...args: Parameters<typeof searchFixture>) {
  const fixture = await searchFixture(...args);
  cleanup.push(fixture.close);
  return fixture;
}

function readObserver() {
  const statements: string[] = [];
  let onStep: ((sql: string) => void) | undefined;
  let interruptCount = 0;
  const driver: SqlDriver = {
    ...nodeSql,
    async open(directory) {
      const connection = await nodeSql.open(directory);
      return {
        ...connection,
        async all<T extends import("../../src/storage/driver").Row>(sql: string, args?: readonly import("../../src/storage/driver").Binding[]) {
          const result = await connection.all<T>(sql, args);
          statements.push(sql);
          onStep?.(sql);
          return result;
        },
        async exec(sql) {
          await connection.exec(sql);
          statements.push(sql);
          onStep?.(sql);
        },
        interrupt() {
          interruptCount++;
        },
      };
    },
  };
  return {
    statements,
    driver,
    observe(callback: (sql: string) => void) {
      statements.length = 0;
      onStep = callback;
    },
    interrupts: () => interruptCount,
  };
}

it("bounds input length and the number of literal FTS terms", async () => {
  expect(searchTerms("n".repeat(220))).toEqual(["n".repeat(200)]);
  expect(searchTerms("a b c d e f g h i j k l m")).toEqual("a b c d e f g h i j k l".split(" "));
  const { replica } = await open();
  await catalog(replica, [{ ...page("p"), title: 'NEAR "AND" OR NOT title:café' }]);
  for (const input of ["NEAR", "OR", "AND", "NOT", '"title:CAFÉ"']) expect(await searchReplica(replica, input)).toMatchObject([{ id: "p" }]);
});

it("reserves snippet delimiters in body text and catalog entries", async () => {
  const { replica } = await open();
  await catalog(replica, [{ ...page("p"), title: "title\x01marker\x02bytes\x00" }]);
  await replica.write((tx) => saveBody(tx, "p", body("passage\x01marker\x02bytes\x00")));
  expect(await replica.read("SELECT original FROM replica_search_entries ORDER BY source")).toEqual([
    { original: "title marker bytes " },
    { original: "passage marker bytes " },
  ]);
  expect((await searchReplica(replica, "marker"))[0]?.snippet).toBe("passage \u0001marker\u0002 bytes ");
});

it.each(["generation", "body", "unavailable", "page type", "page kind", "download kind", "page frame"] as const)(
  "rejects inconsistent content in all search branches when the %s fence fails",
  async (fence) => {
    const { replica } = await open();
    const frame = {
      ...page("p"),
      title: "atlas",
      ...(fence === "page type" && { pageType: "notebook" as const }),
      ...(fence === "page kind" && { kind: "database" as const }),
    };
    await catalog(replica, fence === "page frame" ? [] : [frame]);
    await replica.write(function* (tx) {
      yield* tx.run({ table: "download_pages" }, "INSERT INTO download_pages(page_id, kind, generation, version, body, reason) VALUES ('p', ?, ?, '1', ?, ?)", [
        fence === "download kind" ? "file" : "document",
        fence === "generation" ? "x".repeat(32) : generation,
        fence === "body" ? null : body("artifact", "zoology"),
        fence === "unavailable" ? "body_unavailable" : null,
      ]);
      yield* indexEntries(tx, { pageId: "p", kind: "document" }, [
        { key: "a", text: "artifact atlas", locator: { block: "a" } },
        { key: "b", text: "zoology", locator: { block: "b" } },
      ]);
    });
    expect(await searchReplica(replica, "artifact")).toEqual([]);
    expect(await searchReplica(replica, "artifact zoology")).toEqual([]);
    expect(await readSearchPassage(replica, { pageId: "p", block: "a", find: "artifact" })).toBeUndefined();
    if (fence !== "page frame") expect(await searchReplica(replica, "atlas")).toMatchObject([{ id: "p", match: "title", locator: { pageId: "p" } }]);
  },
);

it("distinguishes an active catalog reset from an empty search and recovers when the catalog is ready", async () => {
  const { replica } = await open();
  const frames = [{ ...page("p"), title: "Atlas" }];
  await catalog(replica, frames);
  expect(await querySearch(replica, "rareterm")).toMatchObject({ status: "ready", hits: [] });
  await replica.write((tx) => markReset(tx, "access_changed"));
  expect(await querySearch(replica, "atlas")).toMatchObject({ status: "updating", hits: [] });
  await catalog(replica, frames);
  expect(await querySearch(replica, "atlas")).toMatchObject({ status: "ready", hits: [{ id: "p" }] });
});

const passage = { pageId: "p", block: "block-0", find: "indexed" };
const passageText = "The indexed passage";

async function passageFixture(driver?: SqlDriver) {
  const { replica } = await open(driver);
  await catalog(replica, [page(passage.pageId)]);
  await replica.write((tx) => saveBody(tx, passage.pageId, body(passageText)));
  expect(await readSearchPassage(replica, passage)).toBe(passageText);
  return replica;
}

it.each(["catalog reset", "account recovery"] as const)("closes an indexed passage during %s", async (fence) => {
  const replica = await passageFixture();
  await replica.write(function* (tx) {
    if (fence === "catalog reset") yield* markReset(tx, "access_changed");
    else yield* tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'account_removed', 'purge')");
  });
  expect(await readSearchPassage(replica, passage)).toBeUndefined();
});

it("skips SQLite for a passage locator without a block", async () => {
  const probe = readObserver();
  const replica = await passageFixture(probe.driver);
  probe.observe(() => undefined);
  expect(await readSearchPassage(replica, { pageId: passage.pageId })).toBeUndefined();
  expect(probe.statements).toEqual([]);
});

it.each(["before", "during"] as const)("hides a passage when a restored backup is detected %s the read", async (when) => {
  const probe = readObserver();
  const replica = await passageFixture(probe.driver);
  const restore = vi.spyOn(replica, "restoredFromBackup", "get").mockReturnValue(when === "before");
  try {
    probe.observe((sql) => {
      if (sql.includes("SELECT e.original")) restore.mockReturnValue(true);
    });
    expect(await readSearchPassage(replica, passage)).toBeUndefined();
    expect(probe.statements.some((sql) => sql.includes("SELECT e.original"))).toBe(when === "during");
  } finally {
    restore.mockRestore();
  }
});

it.each(["before", "during"] as const)("hides a passage when the sync engine freezes %s the read", async (when) => {
  const probe = readObserver();
  const replica = await passageFixture(probe.driver);
  const engine = SyncEngine.open(replica, { transport: {} } as never);
  expect(await engine.searchPassage(passage)).toBe(passageText);
  if (when === "before") engine.freeze();
  probe.observe((sql) => {
    if (sql.includes("SELECT e.original")) engine.freeze();
  });
  expect(await engine.searchPassage(passage)).toBeUndefined();
  expect(probe.statements.some((sql) => sql.includes("SELECT e.original"))).toBe(when === "during");
});

it("notifies an open search surface immediately when a catalog reset commits", async () => {
  const replica = await passageFixture();
  const engine = SyncEngine.open(replica, { transport: {} } as never);
  const changed = vi.fn();
  const stop = engine.subscribeSearch(changed);
  try {
    expect(await engine.search("indexed")).toHaveLength(1);
    await replica.write((tx) => markReset(tx, "access_changed"));
    expect(changed.mock.calls).toEqual([["reset"]]);
    expect(await engine.querySearch("indexed")).toMatchObject({ status: "updating", hits: [] });
  } finally {
    stop();
  }
});

it("removes a deleted block from the index without replacing the surviving block", async () => {
  const { replica } = await open();
  await catalog(replica, [page("p")]);
  await replica.write((tx) => saveBody(tx, "p", body("Retained paragraph", "Obsolete paragraph")));
  const retained = await replica.read("SELECT id, original FROM replica_search_entries WHERE original = 'Retained paragraph'");
  expect(retained).toHaveLength(1);
  expect(await searchReplica(replica, "obsolete")).toHaveLength(1);
  await replica.write((tx) => saveBody(tx, "p", body("Retained paragraph")));
  expect(await replica.read("SELECT id, original FROM replica_search_entries WHERE source = 'document'")).toEqual(retained);
  expect(await replica.read("SELECT rowid FROM replica_search WHERE replica_search MATCH 'obsolete'")).toEqual([]);
  expect(await searchReplica(replica, "obsolete")).toEqual([]);
});

it.each(["reset", "recovery", "restored"] as const)("leaves backfill work fenced during %s", async (state) => {
  const probe = readObserver();
  const { replica } = await open(probe.driver);
  await catalog(replica, [page("p")]);
  await replica.write(function* (tx) {
    yield* tx.run({ table: "search_backfill" }, "INSERT INTO search_backfill VALUES ('document', 'p')");
    if (state === "reset") yield* markReset(tx, "access_changed");
    if (state === "recovery") yield* tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'account_removed', 'purge')");
  });
  const restore = state === "restored" ? vi.spyOn(replica, "restoredFromBackup", "get").mockReturnValue(true) : undefined;
  try {
    probe.observe(() => undefined);
    await resumeSearchIndex(replica, () => true);
    if (state === "restored") expect(probe.statements.some((sql) => sql.includes("SELECT 1 FROM sync_catalog"))).toBe(false);
    expect(await replica.read("SELECT page_id FROM search_backfill")).toEqual([{ page_id: "p" }]);
  } finally {
    restore?.mockRestore();
  }
});

it("backfill consumes stale jobs without indexing wrong-generation, unavailable or typed bodies", async () => {
  const probe = readObserver();
  const { replica } = await open(probe.driver);
  await catalog(replica, [page("old"), page("unavailable"), page("missing"), { ...page("typed"), pageType: "notebook" }, page("good")]);
  await replica.write(function* (tx) {
    for (const id of ["old", "unavailable", "missing", "typed", "good"]) {
      yield* tx.run(
        { table: "download_pages" },
        "INSERT INTO download_pages(page_id, kind, generation, version, body, reason) VALUES (?, 'document', ?, '1', ?, ?)",
        [
          id,
          id === "old" ? "x".repeat(32) : generation,
          id === "missing" ? null : body("a backfilled passage"),
          id === "unavailable" ? "body_unavailable" : null,
        ],
      );
      yield* tx.run({ table: "search_backfill" }, "INSERT INTO search_backfill VALUES ('document', ?)", [id]);
    }
  });
  probe.observe(() => undefined);
  await resumeSearchIndex(replica, () => true);
  expect(probe.statements.filter((sql) => sql.includes("SELECT entry_key, original, locator"))).toHaveLength(1);
  expect(await replica.read("SELECT page_id FROM search_backfill")).toEqual([]);
  expect(await replica.read("SELECT page_id FROM replica_search_entries WHERE source = 'document'")).toEqual([{ page_id: "good" }]);
});

it.each(
  (["write admission", "after reading jobs", "after reading a body"] as const).flatMap((boundary) =>
    (["inactive account", "restored backup"] as const).map((fence) => ({ boundary, fence })),
  ),
)("stops backfill at $boundary when fenced by $fence", async ({ boundary, fence }) => {
  const probe = readObserver();
  const { replica } = await open(probe.driver);
  await catalog(replica, [page("p")]);
  await replica.write(function* (tx) {
    yield* tx.run({ table: "download_pages" }, "INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES ('p', 'document', ?, '1', ?)", [
      generation,
      body("stranded backfill"),
    ]);
    yield* tx.run({ table: "search_backfill" }, "INSERT INTO search_backfill VALUES ('document', 'p')");
    if (boundary === "after reading jobs") yield* tx.run({ table: "search_backfill" }, "INSERT INTO search_backfill VALUES ('catalog', 'p')");
  });
  const jobs = await replica.read("SELECT * FROM search_backfill ORDER BY source, page_id");
  let allowed = true;
  const restore = vi.spyOn(replica, "restoredFromBackup", "get").mockReturnValue(false);
  const crossFence = () => {
    if (fence === "inactive account") allowed = false;
    else restore.mockReturnValue(true);
  };
  try {
    probe.observe((sql) => {
      if (boundary === "after reading jobs" && sql.includes("FROM search_backfill j")) crossFence();
      if (boundary === "after reading a body" && sql.includes("SELECT p.body")) crossFence();
    });
    const active = () => {
      const current = allowed;
      if (boundary === "write admission") crossFence();
      return current;
    };
    await resumeSearchIndex(replica, active);
    expect(probe.statements.some((sql) => sql.includes("SELECT 1 FROM sync_catalog"))).toBe(boundary !== "write admission");
    expect(probe.statements.some((sql) => sql.includes("FROM search_backfill j"))).toBe(boundary !== "write admission");
    expect(probe.statements.some((sql) => sql.includes("SELECT p.body"))).toBe(boundary === "after reading a body");
    expect(await replica.read("SELECT * FROM search_backfill ORDER BY source, page_id")).toEqual(jobs);
    expect(await replica.read("SELECT id FROM replica_search_entries WHERE source = 'document'")).toEqual([]);
  } finally {
    restore.mockRestore();
  }
});

it("rejects queries on a restored backup before reading and after a read started", async () => {
  const probe = readObserver();
  const { replica } = await open(probe.driver);
  await catalog(replica, [{ ...page("p"), title: "Atlas" }]);
  const restore = vi.spyOn(replica, "restoredFromBackup", "get").mockReturnValue(true);
  try {
    probe.observe(() => undefined);
    expect(await searchReplica(replica, "atlas")).toEqual([]);
    expect(probe.statements).toEqual([]);
    restore.mockReturnValueOnce(false);
    expect(await searchReplica(replica, "atlas")).toEqual([]);
    expect(probe.statements.some((sql) => sql.includes("lineage"))).toBe(true);
  } finally {
    restore.mockRestore();
  }
});

it.each(["BEGIN", "WITH ordinary", "WITH RECURSIVE lineage"])("stops a superseded query after %s and leaves the next read usable", async (boundary) => {
  const probe = readObserver();
  const { replica } = await open(probe.driver);
  await catalog(replica, [{ ...page("p"), title: "Atlas" }]);
  const controller = new AbortController();
  probe.observe((sql) => {
    if (sql.trim().startsWith(boundary)) controller.abort();
  });
  expect(await searchReplica(replica, "atlas", { signal: controller.signal })).toEqual([]);
  expect(probe.interrupts()).toBe(1);
  const target = probe.statements.findIndex((sql) => sql.trim().startsWith(boundary));
  expect(target).toBeGreaterThanOrEqual(0);
  expect(probe.statements.slice(target + 1).filter((sql) => !["COMMIT", "ROLLBACK"].includes(sql))).toEqual([]);
  expect(await searchReplica(replica, "atlas")).toMatchObject([{ id: "p" }]);
});

it("recovery hides current results, notifies subscribers, and fences new reads", async () => {
  const probe = readObserver();
  const { replica } = await open(probe.driver);
  await catalog(replica, [{ ...page("p"), title: "Atlas" }]);
  const engine = SyncEngine.open(replica, { transport: {} } as never);
  const changed = vi.fn();
  const stop = engine.subscribeSearch(changed);
  try {
    probe.observe((sql) => {
      if (sql.includes("RECURSIVE lineage")) engine.freeze();
    });
    expect(await engine.search("atlas")).toEqual([]);
    expect(changed).toHaveBeenCalledWith("hide");
    probe.observe(() => undefined);
    expect(await engine.search("atlas")).toEqual([]);
    expect(probe.statements).toEqual([]);
  } finally {
    stop();
  }
});

it("lets a timer cancel a snapshot between synchronous Node SQLite statements", async () => {
  const { replica } = await open();
  await catalog(replica, [{ ...page("p"), title: "Atlas" }]);
  const controller = new AbortController();
  const pending = searchReplica(replica, "atlas", { signal: controller.signal });
  const timer = setTimeout(() => controller.abort(), 0);
  try {
    expect(await pending).toEqual([]);
  } finally {
    clearTimeout(timer);
  }
});

it("short scans report omitted catalog and body entries in all supported languages", async () => {
  const { replica } = await open();
  await catalog(replica, [page("p")]);
  await replica.write(function* (tx) {
    yield* storageTransaction(tx).runInternal(
      { table: "replica_search_entries" },
      `INSERT INTO replica_search_entries(page_id, entry_key, source, text, search_mask)
       SELECT 'p', 'synthetic:' || value, 'document', '', 0 FROM json_each(?)`,
      [JSON.stringify(Array.from({ length: 32_001 }, (_, i) => i))],
    );
  });
  expect(await querySearch(replica, "qx")).toEqual({ status: "ready", hits: [], shortScanLimited: true });
  expect(await querySearch(replica, "quartet")).toEqual({ status: "ready", hits: [], shortScanLimited: false });
  expect(LOCALES.map((locale) => tIn(locale, "mobileSearch.shortScanLimited"))).toEqual([
    "Type three or more characters to search everything.",
    "Saisissez au moins trois caractères pour rechercher partout.",
    "Gib mindestens drei Zeichen ein, um alles zu durchsuchen.",
    "Escribe al menos tres caracteres para buscar en todo el contenido.",
    "Digita almeno tre caratteri per cercare in tutti i contenuti.",
  ]);
});

it("uses the covering character mask and bounded title, body, and cross-block windows", async () => {
  const probe = readObserver();
  const { replica } = await open(probe.driver);
  await catalog(replica, [page("p")]);
  probe.observe(() => undefined);
  await querySearch(replica, "qx yz");
  const sql = probe.statements.join("\n");
  expect(sql.match(/search_mask & \? = \?/g)).toHaveLength(2);
  expect(sql.match(/LIMIT 32000/g)).toHaveLength(4);
  expect(sql.match(/LIMIT 1024/g)).toHaveLength(5);
});

it("caps path traversal and does not let duplicate pages consume result slots", async () => {
  const { replica } = await open();
  const chain = Array.from({ length: 67 }, (_, i) => ({ ...page("ancestor-" + i), parentId: i ? "ancestor-" + (i - 1) : null }));
  await catalog(replica, [...chain, { ...page("a"), title: "specimen passage", parentId: "ancestor-66" }, { ...page("b"), title: "Other" }]);
  await replica.write(function* (tx) {
    yield* saveBody(tx, "a", body("specimen passage"));
    yield* saveBody(tx, "b", body("specimen", "passage"));
  });
  const hits = await searchReplica(replica, "specimen passage", { limit: 2 });
  expect(hits.map(({ id }) => id)).toEqual(["a", "b"]);
  expect(hits[0]?.path).toHaveLength(64);
  expect(hits[0]?.locator).toMatchObject({ block: "block-0", find: "specimen" });

  await catalog(replica, [{ ...page("a"), title: "QX" }, page("b")]);
  await replica.write(function* (tx) {
    yield* saveBody(tx, "a", body("qx"));
    yield* saveBody(tx, "b", body("prefix qx"));
  });
  expect((await searchReplica(replica, "qx", { limit: 2 })).map(({ id }) => id)).toEqual(["a", "b"]);
});

function linkBody(pageId: string) {
  const doc = new Y.Doc();
  const block = new Y.XmlElement("paragraph");
  const link = new Y.XmlElement("pageLink");
  doc.getXmlFragment("default").insert(0, [block]);
  block.setAttribute("blockId", "linked");
  block.insert(0, [new Y.XmlText("Read "), link]);
  link.setAttribute("pageId", pageId);
  link.setAttribute("title", "Untrusted copied title");
  const bytes = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return bytes;
}

it("rebuilds dependent passages on link grant, rename and revocation without leaking embedded titles", async () => {
  const { replica } = await open();
  const parent = page("p");
  const child = { ...page("q"), title: "Amberchild", parentId: "p" };
  await catalog(replica, [parent]);
  await replica.write((tx) => saveBody(tx, "p", linkBody("q")));
  expect(await searchReplica(replica, "untrusted")).toEqual([]);
  expect(await searchReplica(replica, "amberchild")).toEqual([]);
  await catalog(replica, [parent, child]);
  await resumeSearchIndex(replica, () => true);
  expect((await searchReplica(replica, "amberchild")).map(({ id }) => id)).toEqual(["q", "p"]);
  await catalog(replica, [parent, { ...child, title: "Willowchild" }]);
  expect(await searchReplica(replica, "amberchild")).toEqual([]);
  await resumeSearchIndex(replica, () => true);
  expect((await searchReplica(replica, "willowchild")).map(({ id }) => id)).toEqual(["q", "p"]);
  await catalog(replica, [parent]);
  expect(await searchReplica(replica, "willowchild")).toEqual([]);
  expect(await readSearchPassage(replica, { pageId: "p", block: "linked" })).toBeUndefined();
  await resumeSearchIndex(replica, () => true);
  expect(await readSearchPassage(replica, { pageId: "p", block: "linked" })).toBe("Read  ");
  expect(await replica.read("SELECT rowid FROM replica_search WHERE replica_search MATCH 'willowchild'")).toEqual([]);
});

it("clears old jobs when a page is purged and when recovery scrubs the account", async () => {
  const { replica } = await open();
  await catalog(replica, [page("p"), page("q")]);
  await replica.write(function* (tx) {
    yield* tx.run({ table: "search_backfill" }, "INSERT INTO search_backfill VALUES ('catalog', 'p'), ('catalog', 'q')");
  });
  await catalog(replica, [page("q")]);
  expect(await replica.read("SELECT page_id FROM search_backfill")).toEqual([{ page_id: "q" }]);
  await replica.write(purgeReplicaDerivedData);
  expect(await replica.read("SELECT page_id FROM search_backfill")).toEqual([]);
});

it.each([1, 2, 3, 4])("resumes a large physical purge interrupted at write %i without exposing retired text", async (step) => {
  const fault = writeFault();
  const f = await open(fault.driver);
  await catalog(f.replica, [page("p")]);
  await f.replica.write((tx) => saveBody(tx, "p", body(...Array.from({ length: 130 }, (_, i) => "xywretired " + i))));
  await f.replica.write((tx) => removePage(tx, "p"));
  expect(await f.replica.read("SELECT count(*) AS n FROM replica_search_entries WHERE source = 'retired'")).toEqual([{ n: 130 }]);
  expect(await searchReplica(f.replica, "xywretired")).toEqual([]);
  fault.interruptAfter(step);
  await expect(finishSearchPurges(f.replica)).rejects.toThrow();
  fault.interruptAfter(0);
  const reopened = await f.reopen();
  await reopened.write((tx) => saveBody(tx, "p", body("replacement")));
  expect(await searchReplica(reopened, "xywretired")).toEqual([]);
  await resumeSearchIndex(reopened, () => true);
  expect(await searchReplica(reopened, "replacement")).toHaveLength(1);
  expect(await reopened.read("SELECT id FROM replica_search_entries WHERE source = 'retired'")).toEqual([]);
  expect(await reopened.read("SELECT rowid FROM replica_search WHERE replica_search MATCH 'xywretired'")).toEqual([]);
  expect(await reopened.read("SELECT id FROM replica_search_data WHERE instr(hex(block), '787977') > 0")).toEqual([]);
});

it("bulk delta revokes access in its commit and scrubs retired rows afterward", async () => {
  const { replica } = await open();
  await catalog(replica, [page("a"), page("b")]);
  await replica.write(function* (tx) {
    yield* saveBody(tx, "a", body("restricted atlas"));
    yield* saveBody(tx, "b", body("restricted history"));
  });
  const frames = await replica.readSnapshot(readFrames);
  expect(frames.slice(0, 2).map((frame) => frame.type)).toEqual(["page", "page"]);
  await applyChanges(
    replica,
    "session",
    frames,
    {
      changes: [{ type: "remove", mask: base64url(Uint8Array.of(3)) }],
      watermark: { incarnation: generation, seq: "2", frameCount: 1, proof: "x".repeat(43) },
      cursor: { stream: "catalog", generation, position: "2" },
    },
    now,
  );
  expect(await replica.read("SELECT id FROM replica_search_entries WHERE source = 'retired'")).toHaveLength(4);
  expect(await querySearch(replica, "restricted")).toMatchObject({ status: "updating", hits: [] });
  expect(await readSearchPassage(replica, { pageId: "a", block: "block-0" })).toBeUndefined();
  await finishSearchPurges(replica);
  expect(await replica.read("SELECT id FROM replica_search_entries")).toEqual([]);
  expect(await replica.read("SELECT rowid FROM replica_search WHERE replica_search MATCH 'restricted'")).toEqual([]);
});

it("a persisted recovery fence invalidates the search surface immediately", async () => {
  const { replica } = await open();
  await catalog(replica, [{ ...page("p"), title: "Atlas" }]);
  const engine = SyncEngine.open(replica, { transport: {} } as never);
  const changed = vi.fn();
  const stop = engine.subscribeSearch(changed);
  try {
    expect(await engine.search("atlas")).toHaveLength(1);
    await replica.write(function* (tx) {
      yield* tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'account_removed', 'purge')");
    });
    expect(changed).toHaveBeenCalledWith("hide");
    expect(await engine.search("atlas")).toEqual([]);
  } finally {
    stop();
  }
});

it("keeps safe metadata refreshes visible and invalidates passages after download removal", async () => {
  const { replica } = await open();
  await catalog(replica, [{ ...page("p"), title: "Atlas" }]);
  await replica.write((tx) => saveBody(tx, "p", body("Atlas passage")));
  const engine = SyncEngine.open(replica, { transport: {} } as never);
  const changes = vi.fn();
  const stop = engine.subscribeSearch(changes);
  try {
    expect(await engine.search("atlas")).toMatchObject([{ id: "p", match: "content" }]);
    await replica.write(function* (tx) {
      yield* tx.run({ table: "download_pages" }, "UPDATE download_pages SET check_attempts = 0");
    });
    expect(changes).toHaveBeenLastCalledWith();
    await replica.write((tx) => removePage(tx, "p"));
    expect(changes).toHaveBeenLastCalledWith(new Set(["p"]));
    expect(await engine.search("atlas")).toMatchObject([{ id: "p", match: "title" }]);
  } finally {
    stop();
  }
});

it("indexes the local Document without including synced content or comment fields", async () => {
  const { replica } = await open();
  await catalog(replica, [page("p")]);
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  const synced = new Y.XmlElement("syncedBlock");
  const embedded = new Y.XmlElement("paragraph");
  doc.getXmlFragment("default").insert(0, [paragraph, synced]);
  paragraph.insert(0, [new Y.XmlText("ownparagraph")]);
  synced.insert(0, [embedded]);
  embedded.insert(0, [new Y.XmlText("remoteparagraph")]);
  doc.getXmlFragment("comments").insert(0, [new Y.XmlText("privatecomment")]);
  const bytes = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  await replica.write((tx) => saveBody(tx, "p", bytes));
  expect(await searchReplica(replica, "ownparagraph")).toHaveLength(1);
  expect(await searchReplica(replica, "remoteparagraph")).toEqual([]);
  expect(await searchReplica(replica, "privatecomment")).toEqual([]);
});
