import * as Y from "yjs";
import { indexableDocument } from "../../src/search/document";
import { indexDocumentEntries } from "../../src/search/indexing";
import { querySearch } from "../../src/search/query";
import type { Replica } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { storageTransaction } from "../../src/storage/transaction";
import { replaceCatalog } from "../../src/sync/catalog";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import { defineCorpus, type Value } from "../runtime/suite";
import type { StorageFixture } from "../storage/storage.corpus";
import { parityCases, parityExceptions, parityPages, paritySeparateCases, type ParityException } from "./parity";

// The search parity fixture on the platform's SQLite: under Node in runtime.test.ts and on the iPad simulator in the
// embedded runtime test, against the same expected results as the real server (parity-real-server.test.mjs).
const identity = { canonicalOrigin: "https://parity.example", instanceId: "c".repeat(32), accountId: "parity" };
const incarnation = "d".repeat(32);
const now = 1_800_000_000_000;

function documentBody(key: string, text: readonly string[]) {
  const doc = new Y.Doc();
  try {
    const fragment = doc.getXmlFragment("default");
    for (const [i, paragraph] of text.entries()) {
      const node = new Y.XmlElement("paragraph");
      fragment.insert(i, [node]);
      node.setAttribute("blockId", `${key}-${i}`);
      node.insert(0, [new Y.XmlText(paragraph)]);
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
        tree: tree(i, parentId),
      };
    }),
    ...(favorite ? [{ type: "favorite" as const, pageId: favorite, order: 0 }] : []),
  ];
  await replaceCatalog(replica, "session", { incarnation, seq: "1", frameCount: frames.length, proof: "x".repeat(43) }, frames, now);
  await replica.write(function* (tx) {
    for (const page of pages) {
      if (!page.text || page.downloaded === false || page.cells !== undefined) continue;
      const bytes = documentBody(page.key, page.text);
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
