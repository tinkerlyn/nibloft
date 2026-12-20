import type { Replica } from "../../storage";

/**
 * Notebook and Whiteboard work this iPad could not send, as Changes not sent lists it: operations the server refused
 * (`state = 'failed'`) and those set aside because the page itself changed (`ink_recovery`). Payloads are never read
 * into JavaScript: SQLite summarizes them.
 */

export type RefusedInk = {
  sequence: number;
  pageId: string;
  error: string | null;
  detached: boolean;
  /** The kinds of mutation in the operation (`create`, `updateScope`, …). */
  ops: string[];
  /** An `updateScope` that moves the sheet. */
  moves: boolean;
  /** The paper kind an `updateScope` gives the sheet. */
  paper: string | null;
};

type Row = { sequence: number; page_id: string; error: string | null; detached: number; ops: string | null; moves: number; paper: string | null };

export function* readRefusedInk(tx: Parameters<Parameters<Replica["readSnapshot"]>[0]>[0]) {
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'ink_recovery'")).length) return [] as RefusedInk[];
  const rows = yield* tx.all<Row>(
    `SELECT o.sequence, o.page_id, o.error, r.sequence IS NOT NULL AS detached,
       (SELECT group_concat(DISTINCT m.value->>'op') FROM json_each(CASE WHEN json_valid(o.mutations) THEN o.mutations ELSE '[]' END) m) AS ops,
       (SELECT count(*) FROM json_each(CASE WHEN json_valid(o.mutations) THEN o.mutations ELSE '[]' END) m
          WHERE m.value->>'op' = 'updateScope' AND m.value->'order' IS NOT NULL) AS moves,
       (SELECT m.value->>'$.paper.kind' FROM json_each(CASE WHEN json_valid(o.mutations) THEN o.mutations ELSE '[]' END) m
          WHERE m.value->>'op' = 'updateScope' AND m.value->>'$.paper.kind' IS NOT NULL LIMIT 1) AS paper
     FROM surface_ink_ops o LEFT JOIN ink_recovery r ON r.kind = 'surface' AND r.sequence = o.sequence
     WHERE o.state = 'failed' OR r.sequence IS NOT NULL ORDER BY o.sequence`,
  );
  return rows.map((row) => ({
    sequence: row.sequence,
    pageId: row.page_id,
    error: row.error,
    detached: !!row.detached,
    ops: row.ops ? row.ops.split(",") : [],
    moves: row.moves > 0,
    paper: row.paper,
  }));
}

/** Remove one refused or set-aside operation from this iPad. A queued one is never touched. */
export function discardRefusedInk(replica: Replica, sequence: number, pageId: string) {
  return replica.write(function* (tx) {
    const result = yield* tx.run(
      { table: "surface_ink_ops", key: discardedInk(pageId) },
      `DELETE FROM surface_ink_ops WHERE sequence = ?
         AND (state = 'failed' OR sequence IN (SELECT sequence FROM ink_recovery WHERE kind = 'surface'))`,
      [sequence],
    );
    if (result.changes) yield* tx.run({ table: "ink_recovery", key: pageId }, "DELETE FROM ink_recovery WHERE kind = 'surface' AND sequence = ?", [sequence]);
  });
}

/** The change key a discard publishes on `surface_ink_ops`, so an open page recounts its refused work. */
export const discardedInk = (pageId: string) => "discarded:" + pageId;
