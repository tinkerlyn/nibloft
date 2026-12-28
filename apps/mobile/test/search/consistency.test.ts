import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
// Rebuild comparison and fault coverage from the independent review of R05.
import { afterEach, expect, it, vi } from "vitest";
import { removePage } from "../../src/downloads/purge";
import { indexableDocument } from "../../src/search/document";
import { finishSearchPurges, resumeSearchIndex } from "../../src/search/indexing";
import { searchReplica } from "../../src/search/query";
import { prosemirrorToText } from "../../src/reuse/search";
import { hasDocumentBody } from "../../src/reuse/sidebar";
import type { Replica } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { markReset } from "../../src/sync/catalog";
import { storageTransaction } from "../../src/storage/transaction";
import type { PageFrame } from "../../src/sync/types";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { body, catalog, generation, identity, page, saveBody, searchFixture, sidebar, writeFault } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

type Entry = { page_id: string; source: string; entry_key: string; text: string; original: string; locator: string | null; search_mask: number };
/** A page's row in the FTS index, keyed by page. */
type PageRow = { page_id: string; source: "page"; entry_key: "index"; title: string; body: string; cells: string };
type Row = Entry | PageRow;
const clean = (t: string) => t.normalize("NFC").replace(/[\x00-\x02]/g, " ");
const raw = (t: string) => t.replace(/[\x00-\x02]/g, " ");
// As the web's findText compares text: without accents or case.
const folded = (t: string) => t.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** What the index should hold, rebuilt from frames and downloaded bodies only. */
export async function expectedIndex(replica: Replica): Promise<Row[]> {
  const frames = await replica.read<{ frame: string }>("SELECT frame FROM sync_frames WHERE key >= 'page:' AND key < ('page' || char(59))");
  const [cat] = await replica.read<{ inc: string | null }>("SELECT watermark ->> 'incarnation' AS inc FROM sync_catalog");
  const out: Row[] = [];
  const pages = new Map<string, PageFrame>();
  const rows = new Map<string, PageRow>();
  for (const { frame } of frames) {
    const f = JSON.parse(frame) as PageFrame;
    pages.set(f.id, f);
    const text = raw(f.title);
    out.push({ page_id: f.id, source: "catalog", entry_key: "catalog:title", text: "", original: text, locator: null, search_mask: 0 });
    const row: PageRow = { page_id: f.id, source: "page", entry_key: "index", title: text, body: "", cells: "" };
    rows.set(f.id, row);
    out.push(row);
  }
  const bodies = await replica.read<{ page_id: string; body: Uint8Array; generation: string }>(
    "SELECT page_id, body, generation FROM download_pages WHERE kind = 'document' AND body IS NOT NULL AND reason IS NOT 'body_unavailable'",
  );
  for (const { page_id, body: bytes, generation: g } of bodies) {
    const f = pages.get(page_id);
    if (!f || g !== cat?.inc || !hasDocumentBody(f)) continue;
    const { passages, doc } = indexableDocument(bytes);
    let indexed = false;
    for (const e of passages) {
      const parts = e.parts
        .map((part) => (typeof part === "string" ? part : (pages.get(part.pageId)?.title ?? " ")))
        .join("")
        .replace(/\n{2,}/g, "\n");
      if (!parts.trim()) continue;
      indexed = true;
      const chars = Array.from(parts);
      for (let from = 0; from < chars.length; from += 1000) {
        const c = clean(chars.slice(from, from + 1200).join(""));
        out.push({
          page_id,
          source: "document",
          entry_key: "document:" + JSON.stringify([e.key, from]),
          text: folded(c),
          original: c,
          locator: JSON.stringify(e.locator),
          search_mask: 0,
        });
        if (from + 1200 >= chars.length) break;
      }
    }
    if (indexed) rows.get(page_id)!.body = raw(prosemirrorToText(doc, (id) => pages.get(id)?.title).trim());
  }
  return out.sort((a, b) => (a.page_id + a.entry_key).localeCompare(b.page_id + b.entry_key));
}

export async function actualIndex(replica: Replica): Promise<Row[]> {
  const entries = await replica.read<Entry>(
    "SELECT page_id, source, entry_key, text, original, locator, search_mask FROM replica_search_entries WHERE source <> ''",
  );
  // Every row of the FTS index belongs to a page's title entry: a row without one would be a leak.
  const pages = await replica.read<{ page_id: string | null; title: string; body: string; cells: string }>(
    `SELECT e.page_id, s.title, s.body, s.cells FROM replica_search s
     LEFT JOIN replica_search_entries e ON e.id = s.rowid AND e.source = 'catalog'`,
  );
  const rows: Row[] = [
    ...entries,
    ...pages.map(({ page_id, title, body, cells }): PageRow => ({ page_id: page_id ?? "orphan", source: "page", entry_key: "index", title, body, cells })),
  ];
  return rows.sort((a, b) => (a.page_id + a.entry_key).localeCompare(b.page_id + b.entry_key));
}

/** Index equals a rebuild, and FTS agrees with its content table. */
export async function assertIndexInStep(replica: Replica, label: string) {
  await finishSearchPurges(replica);
  await replica.write(function* (tx) {
    yield* storageTransaction(tx).runInternal(
      { table: "replica_search_entries" },
      "INSERT INTO replica_search(replica_search, rank) VALUES ('integrity-check', 1)",
    );
  });
  const [actual, expected] = [await actualIndex(replica), await expectedIndex(replica)];
  const key = (e: Row) => e.page_id + "|" + e.entry_key;
  const a = new Map(actual.map((e) => [key(e), e]));
  const x = new Map(expected.map((e) => [key(e), e]));
  const extra = [...a.keys()].filter((k) => !x.has(k));
  const missing = [...x.keys()].filter((k) => !a.has(k));
  const changed = [...a.keys()].filter((k) => x.has(k) && JSON.stringify(a.get(k)) !== JSON.stringify(x.get(k)));
  if (actual.length !== a.size) extra.push("duplicate keys");
  return { label, extra, missing, changed };
}

// --- deterministic random ---
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const words = [
  "Straße",
  "strasse",
  "café",
  "Kaffeehäuser",
  "京都国立博物館",
  "שלום עולם",
  "🌿 leaf",
  "naïve",
  "NEAR",
  "AND",
  '"quoted"',
  "x-y",
  "a*b",
  "ab",
  "Ωmega",
];
const pick = <T>(r: () => number, xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
const sentence = (r: () => number, n = 6) => Array.from({ length: n }, () => pick(r, words)).join(" ");

it.each([1, 2, 3, 4, 5, 6, 7, 8])(
  "random history seed %i keeps the index equal to a rebuild",
  async (seed) => {
    const f = await searchFixture();
    cleanup.push(f.close);
    const r = rng(seed);
    let inc = generation;
    const frames = new Map<string, PageFrame>();
    const ids = Array.from({ length: 12 }, (_, i) => "p" + i);
    const problems: unknown[] = [];
    const shared = "Shared passage " + sentence(r) + " " + "long ".repeat(300); // > 1,200 chars, chunked
    await catalog(f.replica, [], inc);
    for (let step = 0; step < 60; step++) {
      const op = Math.floor(r() * 9);
      const id = pick(r, ids);
      let label = "";
      if (op <= 1) {
        frames.set(id, { ...page(id), title: sentence(r, 3), pageType: r() < 0.2 ? "notebook" : null });
        await catalog(f.replica, [...frames.values()], inc);
        label = "upsert " + id;
      } else if (op === 2) {
        frames.delete(id);
        await catalog(f.replica, [...frames.values()], inc);
        label = "revoke " + id;
      } else if (op <= 4) {
        if (!frames.has(id) || frames.get(id)!.pageType) continue; // the queue downloads Document bodies only for Document pages
        const text = r() < 0.4 ? [shared, sentence(r)] : [sentence(r, 10), sentence(r, 4)];
        await f.replica.write((tx) => saveBody(tx, id, body(...text), inc));
        label = "download " + id;
      } else if (op === 5) {
        await f.replica.write((tx) => removePage(tx, id));
        label = "remove download " + id;
      } else if (op === 6) {
        await f.replica.write(function* (tx) {
          yield* tx.run({ table: "download_pages" }, "UPDATE download_pages SET reason = 'body_unavailable' WHERE page_id = ?", [id]);
        });
        label = "unavailable " + id;
      } else if (op === 7 && r() < 0.3) {
        await f.replica.write((tx) => markReset(tx, "generation_changed"));
        inc = (seed.toString(16) + step.toString(16)).padEnd(32, "c");
        await catalog(f.replica, [...frames.values()], inc);
        label = "generation";
      } else if (op === 8) {
        const frame = frames.get(id);
        if (!frame) continue;
        frames.set(id, { ...frame, pageType: frame.pageType ? null : "notebook" });
        await catalog(f.replica, [...frames.values()], inc);
        // The download queue drops a body whose kind no longer matches the page.
        await f.replica.write((tx) => removePage(tx, id));
        label = "type flip " + id;
      }
      const check = await assertIndexInStep(f.replica, `seed ${seed} step ${step}: ${label}`);
      if (check.extra.length || check.missing.length || check.changed.length) problems.push(check);
    }
    if (problems.length) console.info("INSTEP", JSON.stringify(problems.slice(0, 4)));
    // Extra entries would be a leak; missing ones are a gap. Report both.
    expect(problems.filter((p) => (p as { extra: string[] }).extra.length)).toEqual([]);
    expect(problems).toEqual([]);
  },
  120_000,
);

it.each(Array.from({ length: 12 }, (_, i) => i + 1))("kill at write %i of indexing one Document leaves the index in step", async (step) => {
  const fault = writeFault();
  const f = await searchFixture(fault.driver);
  cleanup.push(f.close);
  await catalog(f.replica, [page("p")]);
  await f.replica.write((tx) => saveBody(tx, "p", body(...Array.from({ length: 250 }, (_, i) => "old paragraph " + i))));
  fault.interruptAfter(step);
  await f.replica.write((tx) => saveBody(tx, "p", body(...Array.from({ length: 250 }, (_, i) => "new paragraph " + i)))).catch(() => undefined);
  fault.interruptAfter(0);
  const replica = await f.reopen();
  const check = await assertIndexInStep(replica, "doc " + step);
  expect(check).toEqual({ label: "doc " + step, extra: [], missing: [], changed: [] });
});

it.each(Array.from({ length: 8 }, (_, i) => i + 1))("kill at write %i of a purge leaves the index in step", async (step) => {
  const fault = writeFault();
  const f = await searchFixture(fault.driver);
  cleanup.push(f.close);
  await catalog(f.replica, [page("p"), page("q")]);
  await f.replica.write((tx) => saveBody(tx, "p", body("purgeable text")));
  fault.interruptAfter(step);
  await catalog(f.replica, [page("q")]).catch(() => undefined);
  fault.interruptAfter(0);
  const replica = await f.reopen();
  const check = await assertIndexInStep(replica, "purge " + step);
  expect(check).toEqual({ label: "purge " + step, extra: [], missing: [], changed: [] });
});

async function oldReplicaWithData(root: string, docs = 60) {
  const files = nodeFiles(root);
  const upTo = replicaMigrations.findIndex(({ id }) => id === 400);
  const old = await new ReplicaManager(nodeSql, files, replicaMigrations.slice(0, upTo)).open(identity);
  await old.write(function* (tx) {
    yield* tx.run({ table: "sync_frames" }, "INSERT INTO sync_frames VALUES ('sidebar', ?)", [JSON.stringify({ ...sidebar, hidden: [] })]);
    for (let i = 0; i < docs; i++) {
      const id = "d" + String(i).padStart(3, "0");
      yield* tx.run({ table: "sync_frames" }, "INSERT INTO sync_frames VALUES (?, ?)", [
        "page:" + id,
        JSON.stringify({ ...page(id), title: "Old title " + i }),
      ]);
      yield* tx.run({ table: "download_pages" }, "INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES (?, 'document', ?, '1', ?)", [
        id,
        generation,
        body("upgrade passage " + i, "second " + i),
      ]);
    }
    yield* tx.run({ table: "sync_catalog" }, "INSERT INTO sync_catalog VALUES (1, ?, NULL, 'session', NULL)", [JSON.stringify({ incarnation: generation })]);
  });
  await old.close();
  return files;
}

it("migrations 400 to 402: kill at every write of the upgrade and of the backfill, reopen, and converge", async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const outcomes: string[] = [];
  for (let step = 1; step < 40; step++) {
    const root = await mkdtemp(join(tmpdir(), "zz-r05-mig-"));
    try {
      const files = await oldReplicaWithData(root);
      const fault = writeFault();
      fault.interruptAfter(step);
      let opened: Replica | undefined;
      try {
        opened = await new ReplicaManager(fault.driver, files).open(identity);
        await resumeSearchIndex(opened, () => true);
        outcomes.push(step + ":ok");
      } catch (e) {
        outcomes.push(step + ":" + String((e as Error).message).slice(0, 40));
      } finally {
        fault.interruptAfter(0);
        await opened?.close().catch(() => undefined);
      }
      const replica = await new ReplicaManager(nodeSql, files).open(identity);
      try {
        await resumeSearchIndex(replica, () => true);
        expect(await replica.read("SELECT * FROM search_backfill")).toEqual([]);
        const check = await assertIndexInStep(replica, "migration " + step);
        expect(check).toEqual({ label: "migration " + step, extra: [], missing: [], changed: [] });
        expect((await searchReplica(replica, "upgrade passage 7")).map(({ id }) => id)).toEqual(["d007"]);
      } finally {
        await replica.close();
      }
      if (outcomes.at(-1)!.endsWith(":ok") && step > 30) break;
    } finally {
      await removeTestTempDir(root);
    }
  }
  console.info("MIGRATION kill outcomes", outcomes.join(" "));
}, 300_000);
