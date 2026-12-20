import type { Migration } from "../../storage/migrations";
import type { ReadTransaction, Task, WriteTransaction } from "../../storage/transaction";

/**
 * Saved-view membership (archive issue 246). A saved view whose filter, sort or grouping reads a value this iPad cannot
 * compute (a plugin formula, a related row's relation the projection does not carry, another evaluator revision) has
 * no local order. For such a view the server tells which rows it shows this account and in which order; the list is
 * kept here beside the projection, so the view shows the browser's rows also offline, as of the last sync.
 *
 * Migration D02 505 only adds this table. Its rows go with their selection: the foreign key removes them with the
 * selection row (unfollow, trimming, account recovery), clearSelection and clearDatabaseProjections delete them when
 * access ends or grants reset, a refused read deletes them, and the replica goes at sign-out.
 */
export const viewMembershipMigration: Migration = {
  owner: "D02",
  id: 505,
  statements: [
    `CREATE TABLE database_view_members (
      selection TEXT NOT NULL REFERENCES database_selections(key) ON DELETE CASCADE,
      view_id TEXT NOT NULL,
      revision TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('listed', 'too_large')),
      basis TEXT NOT NULL,
      row_ids TEXT NOT NULL,
      watermark TEXT NOT NULL,
      read_at INTEGER NOT NULL,
      PRIMARY KEY (selection, view_id)
    ) STRICT, WITHOUT ROWID`,
  ],
};

export const membershipTable = "database_view_members";
/** A list is read again after this long even when the projection did not change: plugin results and dates move. */
export const MEMBERSHIP_RECHECK = 10 * 60_000;

export type KeptMembership =
  | { viewId: string; revision: string; state: "listed"; basis: string; rows: string[]; watermark: string; readAt: number }
  | { viewId: string; revision: string; state: "too_large"; basis: string; watermark: string; readAt: number };

type MembershipRow = { view_id: string; revision: string; state: "listed" | "too_large"; basis: string; row_ids: string; watermark: string; read_at: number };

function* hasMembershipTable(tx: ReadTransaction): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'database_view_members'")).length > 0;
}

function kept(row: MembershipRow): KeptMembership | undefined {
  const base = { viewId: row.view_id, revision: row.revision, basis: row.basis, watermark: row.watermark, readAt: row.read_at };
  if (row.state === "too_large") return { ...base, state: "too_large" };
  try {
    const rows: unknown = JSON.parse(row.row_ids);
    return Array.isArray(rows) && rows.every((id) => typeof id === "string") ? { ...base, state: "listed", rows: rows as string[] } : undefined;
  } catch {
    return undefined;
  }
}

export function* readMemberships(tx: ReadTransaction, key: string, viewId?: string): Task<KeptMembership[]> {
  if (!(yield* hasMembershipTable(tx))) return [];
  const rows = yield* tx.all<MembershipRow>(
    `SELECT view_id, revision, state, basis, row_ids, watermark, read_at FROM database_view_members
     WHERE selection = ? AND (? IS NULL OR view_id = ?) ORDER BY view_id`,
    [key, viewId ?? null, viewId ?? null],
  );
  return rows.flatMap((row) => kept(row) ?? []);
}

/** Forget the kept lists of one selection, or of every selection; `keep` names views whose lists stay. */
export function* forgetMemberships(tx: WriteTransaction, key?: string, keep: readonly string[] = []): Task<void> {
  if (!(yield* hasMembershipTable(tx))) return;
  if (key === undefined) {
    yield* tx.run({ table: membershipTable }, "DELETE FROM database_view_members");
    return;
  }
  yield* tx.run(
    { table: membershipTable, key },
    "DELETE FROM database_view_members WHERE selection = ? AND view_id NOT IN (SELECT value FROM json_each(?))",
    [key, JSON.stringify(keep)],
  );
}

/** The rows a selection holds, read before a projection batch only when one of its views keeps a list. */
export function* heldRows(tx: ReadTransaction, key: string): Task<ReadonlySet<string> | undefined> {
  if (!(yield* hasMembershipTable(tx))) return undefined;
  const listed = yield* tx.all("SELECT 1 FROM database_view_members WHERE selection = ? AND state = 'listed' LIMIT 1", [key]);
  if (!listed.length) return undefined;
  return new Set((yield* tx.all<{ id: string }>("SELECT subject AS id FROM database_frames WHERE selection = ? AND kind = 'row'", [key])).map(({ id }) => id));
}

/**
 * After a projection batch, or a list just kept: drop from the kept lists the rows the projection no longer has
 * (trashed, moved away, or no longer readable), so a list never names a row the replica lost, even before the next
 * membership read. Given `before`, the rows held before the batch, the rows the batch brought (a row created on this
 * device and now accepted, or one created elsewhere) are appended to each list, so they stay shown after the listed
 * rows until a newer list says where they belong.
 */
export function* pruneMemberships(tx: WriteTransaction, key: string, before?: ReadonlySet<string>): Task<void> {
  const lists = yield* readMemberships(tx, key);
  if (!lists.some((list) => list.state === "listed")) return;
  const held = (yield* tx.all<{ id: string }>("SELECT subject AS id FROM database_frames WHERE selection = ? AND kind = 'row'", [key])).map(({ id }) => id);
  const present = new Set(held);
  const arrived = before ? held.filter((id) => !before.has(id)) : [];
  for (const list of lists) {
    if (list.state !== "listed") continue;
    const listed = new Set(list.rows);
    const added = arrived.filter((id) => !listed.has(id));
    const rows = [...list.rows.filter((id) => present.has(id)), ...added];
    if (rows.length === list.rows.length && rows.every((id, i) => id === list.rows[i])) continue;
    // With rows added, the list is no longer the server's answer: its revision goes, so a 304 cannot confirm it.
    yield* tx.run(
      { table: membershipTable, key },
      "UPDATE database_view_members SET row_ids = ?, revision = CASE WHEN ? THEN '' ELSE revision END WHERE selection = ? AND view_id = ?",
      [JSON.stringify(rows), added.length > 0 ? 1 : 0, key, list.viewId],
    );
  }
}
