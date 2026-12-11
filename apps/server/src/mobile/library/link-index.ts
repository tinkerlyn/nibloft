import type { ProseMirrorNode } from "../../collab.js";
import type { Db } from "../../db/index.js";
import { documentLinkedIds } from "@nibloft/shared";

export type RawLink = { id: bigint; body: string; source: string; target: string; kind: "body" | "child"; graph: bigint };

function hrefTargets(root: ProseMirrorNode, findExisting: (prefixes: string) => string[]) {
  const targets = new Set<string>();
  const nodes = [root];
  while (nodes.length) {
    const node = nodes.pop()!;
    for (const mark of node.marks ?? []) {
      if (mark.type !== "link" || typeof mark.attrs?.href !== "string") continue;
      for (const match of mark.attrs.href.matchAll(/\/page\//g)) {
        const path = mark.attrs.href.slice(match.index + match[0].length);
        const segment = /^[^/?#\s]+/.exec(path)?.[0];
        if (!segment) continue;
        targets.add(segment);
        // Backlinks treat a stored URL as containing the target URL. Include existing legacy IDs that are prefixes.
        if (segment.length > 1) {
          const prefixes = Array.from({ length: Math.min(segment.length - 1, 128) }, (_, index) => segment.slice(0, index + 1));
          for (const id of findExisting(JSON.stringify(prefixes))) targets.add(id);
        }
      }
    }
    for (const child of node.content ?? []) nodes.push(child);
  }
  return targets;
}

export function libraryLinkIndexer(db: Db, onUnreadable: (pageId: string, error: Error) => void = () => {}) {
  const sql = db.$client;
  const next = sql.prepare<[], string>("SELECT page_id FROM mobile_library_link_work ORDER BY page_id LIMIT 1").pluck();
  const dequeue = sql.prepare("DELETE FROM mobile_library_link_work WHERE page_id = ?");
  const read = sql.prepare<[string], { kind: string; parent: string | null; content: string | null }>(
    "SELECT kind, parent_id AS parent, content_json AS content FROM pages WHERE id = ?",
  );
  const prior = sql
    .prepare<[string], RawLink>(
      `
    SELECT id, body_id AS body, source_id AS source, target_id AS target, kind, graph FROM mobile_library_links WHERE body_id = ?
  `,
    )
    .safeIntegers();
  const existing = sql
    .prepare<[string], string>(
      `
    SELECT pages.id FROM json_each(?) j CROSS JOIN pages ON pages.id = j.value
  `,
    )
    .pluck();
  const drop = sql.prepare("DELETE FROM mobile_library_links WHERE id = ?");
  const write = sql.prepare(`
    INSERT INTO mobile_library_links(body_id, source_id, target_id, kind, graph) VALUES (@body, @source, @target, @kind, @graph)
    ON CONFLICT(body_id, target_id, kind) DO UPDATE SET source_id = excluded.source_id, graph = excluded.graph
    WHERE source_id IS NOT excluded.source_id OR graph IS NOT excluded.graph
  `);
  const work = sql.transaction((body: string) => {
    const row = read.get(body);
    const previous = prior.all(body);
    let graph = new Set<string>();
    let targets = graph;
    let failure: Error | undefined;
    try {
      const content = row?.content ? (JSON.parse(row.content) as ProseMirrorNode | null) : null;
      if (content) {
        graph = documentLinkedIds(content);
        targets = new Set([...graph, ...hrefTargets(content, (ids) => existing.all(ids))]);
      }
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError)) throw error;
      failure = error;
    }
    const source = row?.kind === "block" ? row.parent : body;
    if (source)
      for (const target of targets) {
        if (source !== target) write.run({ body, source, target, kind: "body", graph: Number(row?.kind !== "block" && graph.has(target)) });
      }
    if (row?.parent && row.kind !== "block" && row.kind !== "row") {
      write.run({ body, source: row.parent, target: body, kind: "child", graph: 1 });
    }
    for (const link of previous) {
      if (link.kind === "child" ? !row?.parent || row.kind === "block" || row.kind === "row" : !source || source === link.target || !targets.has(link.target)) {
        drop.run(link.id);
      }
    }
    dequeue.run(body);
    return failure;
  });
  return (max = 32, budgetMs = 15) => {
    const end = performance.now() + budgetMs;
    for (let count = 0; count < max; count++) {
      const body = next.get();
      if (body === undefined) return count;
      const failure = work.immediate(body);
      if (failure) onUnreadable(body, failure);
      if (performance.now() >= end) return count + 1;
    }
    return max;
  };
}

/** Retention depends on time, so bursts in a private space can't prune someone else's recent link changes. */
export function pruneLibraryLinkJournal(db: Db) {
  const sql = db.$client;
  const read = sql
    .prepare<[number], { seq: bigint; source: string }>(
      `
    SELECT seq, source_id AS source FROM mobile_library_link_changes WHERE recorded_at <= ? ORDER BY recorded_at, seq LIMIT 2000
  `,
    )
    .safeIntegers();
  const stamp = sql.prepare(`
    INSERT INTO mobile_library_link_pruned VALUES (?, ?) ON CONFLICT(source_id) DO UPDATE SET seq = max(seq, excluded.seq)
  `);
  const drop = sql.prepare("DELETE FROM mobile_library_link_changes WHERE seq = ?");
  return sql.transaction((now = Date.now()) => {
    for (const { seq, source } of read.all(now - 30 * 60_000)) {
      stamp.run(source, seq);
      drop.run(seq);
    }
  });
}
