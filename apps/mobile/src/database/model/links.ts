import { roleProperty, type DatabaseProperty, type DatabaseRow, type MessageKey } from "../../reuse/database";
import {
  columnsOfKind, isLinkColumn, kindOfRole, LINK_ROLES, linkedIds, linkedRowOf, linkGroups, type LinkedRow, type LinkGroup,
} from "../../reuse/links";
import type { ReadTransaction, Task } from "../../storage";
import { linkEntries, overlayRow, rowCommands } from "./overlay";
import { applyReciprocal, reciprocalEdits, type Reciprocal } from "./reciprocal";
import { frameBodies, frameKey, readableProjection, relatedKey, type ProjectionState } from "./replica";
import { selectionKey } from "./selection";
import type { DatabaseSelection } from "./types";

export type Copy = { projection: ProjectionState; selection: DatabaseSelection; properties: DatabaseProperty[]; account: string };

/** A link that the server would refuse, seen before it was sent. */
export class LinkRefused extends Error {
  constructor(
    readonly label: MessageKey,
    /** The name of the column. */
    readonly column: string,
  ) {
    super("The link breaks a rule of its kind.");
    this.name = "LinkRefused";
  }
}

/** Rows of a database as links show them, by their ids and in that order, with what was changed here. */
export function* readLinkedRows(tx: ReadTransaction, { projection, selection, properties, account }: Copy, ids: readonly string[]): Task<Map<string, LinkedRow>> {
  const { databaseId, rowId } = selection;
  const found = new Map<string, LinkedRow>();
  if (!ids.length) return found;
  // Of somebody with one row of it, the copy has no other row of the database, only what the server sent beside that one.
  if (!rowId) {
    const frames = yield* frameBodies(tx, projection.key, ids.map((id) => frameKey("row", id)));
    const raw = new Map(frames.flatMap((frame) => (frame.type === "row" ? [[frame.row.id, frame] as const] : [])));
    const edits = new Map((yield* rowCommands(tx, databaseId, projection, ids)).map(({ target, entries }) => [target, entries]));
    for (const id of ids) {
      const linked = overlayRow(properties, raw.get(id), edits.get(id) ?? [], account)?.row;
      if (linked) found.set(id, linkedRowOf(properties, linked));
    }
  }
  const missing = ids.filter((id) => !found.has(id));
  if (!missing.length) return found;
  const frames = yield* frameBodies(tx, projection.key, [JSON.stringify(["relatedSchema", databaseId]), ...missing.map((id) => relatedKey(databaseId, id))]);
  const columns = frames.find((frame) => frame.type === "relatedSchema")?.properties ?? [];
  for (const frame of frames) {
    if (frame.type !== "relatedRow") continue;
    const { raw, label } = frame;
    // Of a cell that wasn't sent, nothing is said: not that the item is open either.
    const known = columns.filter(({ id }) => Object.hasOwn(raw.values, id) && !raw.cellAccess?.[id]);
    found.set(raw.id, linkedRowOf(known, { ...raw, title: label.title, icon: label.icon, pageType: label.pageType ?? "document" } as DatabaseRow));
  }
  return found;
}

/**
 * What the section "Links" of an item shows: a group for each kind that the database has, worked out from the copy, as no
 * answer of the server carries it. Only rows that this iPad was sent are in it: a link to any other is neither shown nor
 * counted. Undefined: no kind of link is switched on.
 */
export function* readLinkGroups(
  tx: ReadTransaction,
  copy: Copy,
  row: Pick<DatabaseRow, "id" | "values">,
  /** The ids of the database's rows in the manual order, with the changes made here. */
  manual: () => Task<readonly string[]>,
): Task<LinkGroup[] | undefined> {
  const { properties, selection } = copy;
  if (!properties.some(isLinkColumn)) return;
  const rows = [...(yield* readLinkedRows(tx, copy, linkedIds(properties, row.values))).values()];
  const children = roleProperty(properties, "children");
  if (!selection.rowId && children && linkEntries(row.values[children.id]).length > 1) {
    const place = new Map((yield* manual()).map((id, index) => [id, index]));
    rows.sort((a, b) => (place.get(a.id) ?? Infinity) - (place.get(b.id) ?? Infinity));
  }
  return linkGroups(properties, row.values, rows);
}

export type LinkAddition = { property: DatabaseProperty; ids: readonly string[] };
const circles = { subItems: "error.subItemLoop", dependencies: "error.dependencyLoop", duplicates: "error.duplicateLoop" } as const satisfies Record<string, MessageKey>;

/**
 * The rule that new links of a row break, as `checkRoleLinks` has it on the server: a row linked with itself, or links that
 * go round in a circle. That a cell takes one entry is checked with its value.
 */
export function* readLinkProblem(
  tx: ReadTransaction,
  selection: DatabaseSelection,
  rowId: string,
  additions: readonly LinkAddition[],
  account: string,
): Task<{ label: MessageKey; column: string } | undefined> {
  const projection = yield* readableProjection(tx, selectionKey(selection));
  const [stored] = projection ? yield* frameBodies(tx, projection.key, ["schema"]) : [];
  if (!projection || stored?.type !== "schema") return;
  const { properties } = stored;
  let reciprocal: Reciprocal | undefined;
  for (const { property, ids } of additions) {
    const { role } = property.config;
    if (!isLinkColumn(property) || !role) continue;
    if (ids.includes(rowId)) return { label: "error.selfLink", column: property.name };
    const kind = kindOfRole(role);
    if (LINK_ROLES[role].loops || kind === "related") continue;
    // One column of the pair is followed for both. A new link leads from one row to the other, so it closes a circle if
    // the way back is there already.
    const [followed] = columnsOfKind(properties, kind);
    if (!followed) continue;
    const forward = followed.id === property.id;
    const goals = new Set(forward ? [rowId] : ids);
    reciprocal ??= yield* reciprocalEdits(tx, projection, properties, account);
    const seen = new Set(forward ? ids : [rowId]);
    for (let wave = [...seen]; wave.length; ) {
      const frames = yield* frameBodies(tx, projection.key, wave.map((id) => frameKey("row", id)));
      const raw = new Map(frames.flatMap((frame) => (frame.type === "row" ? [[frame.row.id, frame] as const] : [])));
      const edits = new Map((yield* rowCommands(tx, selection.databaseId, projection, wave)).map(({ target, entries }) => [target, entries]));
      const next = new Set<string>();
      for (const id of wave) {
        const own = { raw: raw.get(id), entries: edits.get(id) ?? [] };
        const row = applyReciprocal(overlayRow(properties, own.raw, own.entries, account), reciprocal.get(id), own)?.row;
        for (const target of linkEntries(row?.values[followed.id])) {
          if (goals.has(target)) return { label: circles[kind], column: property.name };
          if (!seen.has(target)) next.add(target);
        }
      }
      wave = [...next];
      for (const id of wave) seen.add(id);
    }
  }
}

/** How many rows on this iPad have an entry in one of these columns, with the changes made here. */
export function* countLinkedRows(tx: ReadTransaction, { projection, selection, properties, account }: Copy, columns: readonly string[]): Task<number> {
  const reciprocal = yield* reciprocalEdits(tx, projection, properties, account);
  const edits = new Map((yield* rowCommands(tx, selection.databaseId, projection)).map(({ target, entries }) => [target, entries]));
  const changed = [...new Set([...reciprocal.keys(), ...edits.keys()])];
  const [stored] = yield* tx.all<{ count: number }>(
    `SELECT count(*) AS count FROM database_frames f WHERE f.selection = ? AND f.kind = 'row' AND f.subject NOT IN (SELECT value FROM json_each(?))
       AND EXISTS (SELECT 1 FROM json_each(f.body, '$.row.values') v WHERE v.key IN (SELECT value FROM json_each(?)) AND v.type = 'array' AND json_array_length(v.value) > 0)`,
    [projection.key, JSON.stringify(changed), JSON.stringify(columns)],
  );
  const frames = yield* frameBodies(tx, projection.key, changed.map((id) => frameKey("row", id)));
  const raw = new Map(frames.flatMap((frame) => (frame.type === "row" ? [[frame.row.id, frame] as const] : [])));
  const linked = changed.filter((id) => {
    const own = { raw: raw.get(id), entries: edits.get(id) ?? [] };
    const row = applyReciprocal(overlayRow(properties, own.raw, own.entries, account), reciprocal.get(id), own)?.row;
    return columns.some((column) => linkEntries(row?.values[column]).length > 0);
  });
  return (stored?.count ?? 0) + linked.length;
}
