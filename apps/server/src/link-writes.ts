import { changedLinks, isLinkChange, linkChangeSchema, MAX_LINKED_ROWS, t, type CellValue, type DatabaseProperty } from "@nibloft/shared";
import { holdsOne } from "@nibloft/shared/property-meanings";
import { sql } from "drizzle-orm";
import { canReadAs, InvalidDatabaseCell, type CanRead } from "./databases.js";
import type { DbLike } from "./db/index.js";
import type { LinkEdit } from "./row-rights.js";

/**
 * Writing relation cells. A cell can hold entries that its writer isn't sent: rows in the trash, and rows they may not
 * read. A write never removes those, and its answer never tells of them. See docs/TRACKER_CONTRACTS.md, "Writing links".
 */

type Cells = Record<string, CellValue>;
type Relation = Pick<DatabaseProperty, "id" | "type" | "name" | "config">;

const entriesOf = (value: unknown): string[] => (Array.isArray(value) ? (value as string[]) : []);

export interface CellEntries {
  /** What this person is sent. */
  shown: string[];
  /** In the trash, and theirs to know of: they can read the whole database. */
  trashed: string[];
  /** The cell as they had it before each of those went to the trash, the latest first. */
  earlier(): string[][];
  /** Everything but the ids of rows that are gone for good. */
  kept: string[];
}

/** The entries of a relation cell as somebody has them, each list in the order of the cell. */
export function cellEntries(db: DbLike, prop: Relation, value: unknown, canRead: CanRead): CellEntries {
  const entries = entriesOf(value);
  const { databaseId } = prop.config;
  if (!entries.length || !databaseId) return { shown: [], trashed: [], earlier: () => [], kept: [] };
  // From the ids to the rows: see `liveRowsNamed`.
  const rows = new Map(
    db
      .all<{ id: string; trashed: number | null; template: number }>(
        sql`SELECT id, deleted_at AS trashed, template FROM pages
            WHERE id IN (SELECT value FROM json_each(${JSON.stringify(entries)})) AND +parent_id = ${databaseId} AND kind = 'row'`,
      )
      .map((row) => [row.id, row]),
  );
  const readable = canRead(databaseId);
  const whole = readable && canRead.grants(databaseId) === true;
  const kept = entries.filter((id) => rows.has(id));
  const named = kept.filter((id) => readable && !rows.get(id)!.template);
  const trashedAt = (id: string) => rows.get(id)!.trashed;
  const shown = named.filter((id) => trashedAt(id) === null && canRead.row(databaseId, id));
  const trashed = named.filter((id) => whole && trashedAt(id) !== null);
  return {
    shown,
    trashed,
    earlier() {
      const seen = new Set(shown);
      return [...trashed]
        .sort((a, b) => trashedAt(b)! - trashedAt(a)!)
        .map((id) => {
          seen.add(id);
          return kept.filter((entry) => seen.has(entry));
        });
    },
    kept,
  };
}

/** A list with the entries its writer isn't sent, each after the one it followed in the cell. */
function withUnseen(stored: string[], unseen: ReadonlySet<string>, list: string[]): string[] {
  const listed = new Set(list);
  const following = new Map<string | null, string[]>();
  let last: string | null = null;
  for (const id of stored) {
    if (listed.has(id)) last = id;
    else if (unseen.has(id)) following.set(last, [...(following.get(last) ?? []), id]);
  }
  return [null, ...list].flatMap((id) => [...(id === null ? [] : [id]), ...(following.get(id) ?? [])]);
}

/** A whole list as it is to be stored. Where a cell takes one entry, a new one takes the place of whatever is there. */
export function keepUnseen(db: DbLike, prop: Relation, value: unknown, list: string[], canRead: CanRead): string[] {
  if (list.length && holdsOne(prop)) return list;
  const { shown, kept } = cellEntries(db, prop, value, canRead);
  const seen = new Set(shown);
  return withUnseen(kept, new Set(kept.filter((id) => !seen.has(id))), list);
}

interface LinkWrite {
  /** The rows to check: those that this write links, and none that were linked and hidden. */
  check: string[];
  cell: string[];
  /** What it does to the entries that the writer is sent. */
  edit: LinkEdit;
  /** The rule that the result breaks. */
  broken?: InvalidDatabaseCell;
}

/** Null: not something a relation can be written with. */
function linkWrite(db: DbLike, prop: Relation, value: unknown, input: unknown, canRead: CanRead): LinkWrite | null {
  const one = holdsOne(prop);
  if (!isLinkChange(input)) {
    if (input !== null && !Array.isArray(input)) return null;
    const list = [...new Set(entriesOf(input))];
    // They still had one that is in the trash by now: it stays, as it would if they had left it out.
    const { shown, trashed: inTrash } = cellEntries(db, prop, value, canRead);
    const trashed = new Set(inTrash);
    const check = list.filter((id) => !trashed.has(id));
    return { check, cell: keepUnseen(db, prop, value, one ? check : list, canRead), edit: editOf(shown, check) };
  }
  const change = linkChangeSchema.safeParse(input);
  if (!change.success) return null;
  const { shown, trashed, kept } = cellEntries(db, prop, value, canRead);
  const [seen, known] = [new Set(shown), new Set([...shown, ...trashed])];
  const remove = (change.data.remove ?? []).filter((id) => known.has(id));
  const check = [...new Set(change.data.add ?? [])].filter((id) => !seen.has(id));
  const cell = changedLinks(kept, { add: change.data.add, remove });
  const edit = editOf(shown, cell.filter((id) => seen.has(id) || check.includes(id)));
  edit.removed.push(...trashed.filter((id) => !cell.includes(id)));
  if (!check.length) return { check, cell, edit };
  // The limits count what the writer can see: a refusal because of the others would tell of them.
  const added = new Set(check);
  const visible = cell.filter((id) => seen.has(id) || added.has(id));
  const broken =
    visible.length > MAX_LINKED_ROWS
      ? new InvalidDatabaseCell(prop.id, "invalid_value", t("error.invalidValue", { name: prop.name }))
      : one && visible.length > 1
        ? new InvalidDatabaseCell(prop.id, "one_entry", t("error.oneEntry", { name: prop.name }))
        : undefined;
  return { check, cell: one ? visible : cell, edit, broken };
}

/** From the entries they are sent to those they will be. */
function editOf(shown: string[], after: string[]): LinkEdit {
  const [before, now] = [new Set(shown), new Set(after)];
  return { added: after.filter((id) => typeof id === "string" && !before.has(id)), removed: shown.filter((id) => !now.has(id)), filled: after.length > 0 };
}

/**
 * What a write does to the relation cells of a row, whether it names whole lists or changes. `check()` goes to
 * `validateValues` in place of the input; `settle` then puts the cells there as they are to be stored. `check()` alone
 * refuses, with the name of the column: call it once it is known that the writer is sent the column and may write it.
 */
export function linkWrites(db: DbLike, userId: string, properties: readonly Relation[], stored: Cells, input: Record<string, unknown>) {
  const writes = new Map<string, LinkWrite>();
  let canRead: CanRead | undefined;
  for (const prop of properties) {
    if (prop.type !== "relation" || !Object.hasOwn(input, prop.id)) continue;
    const write = linkWrite(db, prop, stored[prop.id], input[prop.id], (canRead ??= canReadAs(db, userId)));
    if (write) writes.set(prop.id, write);
  }
  const given = (of: (write: LinkWrite) => unknown) => (writes.size ? { ...input, ...Object.fromEntries([...writes].map(([id, write]) => [id, of(write)])) } : input);
  return {
    /** Which entries of a column come and go, as the writer sees it. Undefined: what was sent is nothing a relation can be written with. */
    edit: (id: string) => writes.get(id)?.edit,
    check() {
      for (const { broken } of writes.values()) if (broken) throw broken;
      return given(({ check }) => check);
    },
    result: () => given(({ cell }) => cell),
    settle(values: Cells) {
      for (const [id, { cell }] of writes) values[id] = cell.length ? cell : null;
    },
  };
}
