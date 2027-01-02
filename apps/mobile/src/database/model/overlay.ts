import { visibleCommand } from "../../policy/pending";
import { changedLinks, holdsOne, writtenCell, type CellValue, type DatabaseProperty, type DatabaseRow, type LinkChange } from "../../reuse/database";
import { namedOption } from "../../reuse/manyRows";
import type { ReadTransaction, Task } from "../../storage";
import { decodeOutbox, type Entry } from "../../sync/outbox";
import { pendingFields, receiptFields } from "../../sync/view";
import { placeOnly } from "../../sync/rowPlace";
import { editsOfRows, manyRowsSql } from "../manyRows/command";
import type { ProjectionState } from "./replica";
import type { RowFrame } from "./types";

export type RowOverlay = { entries: Entry[]; target: string };

export function* rowCommands(tx: ReadTransaction, database: string, state: ProjectionState, ids?: readonly string[]): Task<RowOverlay[]> {
  const commands = yield* tx.all<Parameters<typeof decodeOutbox>[0][number]>(
    `SELECT * FROM sync_outbox WHERE json_extract(command, '$.type') IN ('row.create', 'row.setCells')
     AND json_extract(command, '$.payload.databaseId') = ?
     AND (? IS NULL OR json_extract(command, '$.payload.id') IN (SELECT value FROM json_each(?)))
     AND generation = ? AND session = ?
     AND (state IN ('queued', 'sent') OR receipt_visible = 1)
     AND ${visibleCommand} AND id NOT IN (SELECT receipt FROM database_receipt_coverage WHERE selection = ?) ORDER BY sequence`,
    [database, ids ? JSON.stringify(ids) : null, ids ? JSON.stringify(ids) : null, state.generation, state.session, state.key],
  );
  const many = yield* tx.all<Parameters<typeof decodeOutbox>[0][number]>(
    `SELECT * FROM sync_outbox WHERE ${manyRowsSql} AND json_extract(command, '$.payload.databaseId') = ?
     AND generation = ? AND session = ?
     AND (state IN ('queued', 'sent') OR receipt_visible = 1)
     AND ${visibleCommand} AND id NOT IN (SELECT receipt FROM database_receipt_coverage WHERE selection = ?) ORDER BY sequence`,
    [database, state.generation, state.session, state.key],
  );
  const wanted = ids && new Set(ids);
  const entries = decodeOutbox(commands);
  if (many.length) entries.push(...decodeOutbox(many).flatMap((entry) => editsOfRows(entry, wanted)));
  const byRow = new Map<string, Entry[]>();
  for (const entry of many.length ? entries.sort((a, b) => a.sequence - b.sequence) : entries) {
    if (entry.command.type !== "row.create" && entry.command.type !== "row.setCells") continue;
    const id = entry.command.payload.id;
    const entries = byRow.get(id);
    if (entries) entries.push(entry);
    else byRow.set(id, [entry]);
  }
  return [...byRow].map(([target, entries]) => ({ target, entries }));
}

export const pending = (entry: Entry) => entry.state === "queued" || entry.state === "sent";

/**
 * A list written over links that are still to be added and removed, as such a change itself. Nobody has seen the cell that
 * comes of those yet: a list would undo what others link until then.
 */
export function linksAfter(entries: readonly Entry[], field: string, seen: readonly string[] | null, value: unknown): LinkChange | undefined {
  const last = entries.findLast(
    (entry) => pending(entry) && entry.command.type === "row.setCells" && Object.hasOwn(entry.command.payload.values, field.slice(2)),
  );
  if (!last?.effect.links?.[field] || (value !== null && !Array.isArray(value))) return;
  const [old, next] = [seen ?? [], (value ?? []) as string[]];
  return { add: next.filter((id) => !old.includes(id)), remove: old.filter((id) => !next.includes(id)) };
}

const rowId = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const linkEntries = (value: unknown): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
/** What was last done here to one entry of a relation cell. `at`: the place of that edit in the queue. */
export type LinkEdit = { linked: boolean; at: number };
/** The entries of a relation cell that edits of its row have added or taken out. `before`: the row's cells without them. */
export function linkEdits(entries: readonly Entry[], propertyId: string, before: DatabaseRow["values"] | undefined): Map<string, LinkEdit> {
  const field = "p:" + propertyId;
  const edits = new Map<string, LinkEdit>();
  let cell = linkEntries(before?.[propertyId]);
  for (const entry of entries) {
    const { command, sequence: at } = entry;
    const patch = { ...receiptFields(entry), ...pendingFields(entry) };
    const change = pending(entry) ? entry.effect.links?.[field] : undefined;
    if (command.type === "row.create" && !before && (pending(entry) || entry.state === "applied")) patch[field] ??= newLinks(command, propertyId);
    if (!Object.hasOwn(patch, field)) continue;
    const next = change ? changedLinks(cell, change) : linkEntries(patch[field]);
    for (const id of [...(change?.remove ?? []), ...cell]) if (!next.includes(id)) edits.set(id, { linked: false, at });
    // A list says what is there from now on, also of an entry that was taken out on the other row before.
    for (const id of next) if (!change || change.add?.includes(id)) edits.set(id, { linked: true, at });
    cell = next;
  }
  return edits;
}
const newLinks = ({ payload: { values, links } }: Extract<Entry["command"], { type: "row.create" }>, id: string) =>
  linkEntries(values?.[id] ?? links?.[id]?.filter((name) => rowId.test(name)));
const timestamp = (id: string) => new Date(Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16)).toISOString();
export const rowCreates = (overlays: readonly RowOverlay[]) =>
  overlays.flatMap(({ entries }) => entries.filter((entry) => entry.command.type === "row.create" && (pending(entry) || entry.state === "applied")));

/** A row's cells with the empty ones, which its frame leaves out. */
function allCells(properties: readonly DatabaseProperty[], sent: DatabaseRow["values"]): DatabaseRow["values"] {
  const values = { ...sent };
  for (const { id, type } of properties) if (type !== "formula" && type !== "rollup") values[id] ??= null;
  return values;
}

/**
 * The links of a new row that name rows by their ids, as one added to the column of a sprint has. The server also finds
 * rows by a title: those show once it did.
 */
export function linkedRows(properties: readonly DatabaseProperty[], links: Record<string, readonly string[]> | undefined): DatabaseRow["values"] {
  return Object.fromEntries(
    Object.entries(links ?? {}).flatMap(([id, names]) => {
      const relation = properties.find((prop) => prop.id === id && prop.type === "relation");
      const ids = names.filter((name) => rowId.test(name));
      return relation && ids.length && ids.length === names.length && !(ids.length > 1 && holdsOne(relation)) ? [[id, ids]] : [];
    }),
  );
}

/** A kept row as the views read it: with every cell, and with the changes made here. */
export function overlayRow(
  properties: readonly DatabaseProperty[],
  frame: RowFrame | undefined,
  entries: readonly Entry[],
  account: string,
): RowFrame | undefined {
  let row: DatabaseRow | undefined = frame && { ...frame.row, values: allCells(properties, frame.row.values) };
  const titleId = properties.find((p) => p.type === "title")?.id;
  let local = false;
  let localMetadata = false;
  for (const entry of entries) {
    const { command } = entry;
    if (command.type === "row.create" && !row && (pending(entry) || entry.state === "applied")) {
      const now = timestamp(command.id);
      const { id, title, values, pageType } = command.payload;
      const name = titleId && typeof values?.[titleId] === "string" ? values[titleId] : (title ?? "");
      row = {
        id,
        title: name,
        pageType: pageType ?? "document",
        icon: null,
        cover: null,
        coverPosition: 0,
        createdAt: now,
        updatedAt: now,
        createdBy: account,
        values: { ...entry.effect.startingStatus, ...linkedRows(properties, command.payload.links), ...values } as DatabaseRow["values"],
      };
      local = true;
      localMetadata = true;
    }
    if (!row) continue;
    const patch = { ...receiptFields(entry), ...pendingFields(entry) };
    for (const prop of properties) {
      const field = "p:" + prop.id;
      if (!Object.hasOwn(patch, field)) continue;
      const named = entry.effect.ofMany && typeof patch[field] === "string" ? patch[field] : undefined;
      // Where several options have one name, each row gets the one offered there, as on the server.
      if (named !== undefined && (prop.type === "select" || prop.type === "status") && !prop.config.options?.some(({ id }) => id === named))
        patch[field] = namedOption(prop, named, { properties: [...properties], values: row.values })?.id ?? null;
      if (prop.type === "title") row.title = typeof patch[field] === "string" ? patch[field] : "";
      else if (pending(entry) && entry.effect.links?.[field]) row.values[prop.id] = writtenCell(row.values[prop.id], entry.effect.links[field]);
      else if (prop.type !== "formula" && prop.type !== "rollup") row.values[prop.id] = patch[field] as CellValue;
    }
    // Its place in the order says nothing about the row itself: it isn't edited by it.
    if (command.type === "row.setCells" && !placeOnly(command) && (pending(entry) || entry.state === "applied")) {
      row.updatedAt = timestamp(command.id);
      localMetadata = true;
    }
  }
  if (!row) return;
  if (entries.length && titleId) row.values[titleId] = row.title;
  if (localMetadata) {
    for (const prop of properties) {
      switch (prop.type) {
        case "created_by":
          if (local) row.values[prop.id] = [account];
          break;
        case "created_time":
          if (local) row.values[prop.id] = row.createdAt;
          break;
        case "last_edited_by":
          row.values[prop.id] = [account];
          break;
        case "last_edited_time":
          row.values[prop.id] = row.updatedAt;
          break;
      }
    }
  }
  return { type: "row", row, computed: frame?.computed ?? {}, after: frame?.after ?? null };
}

export function sameCell(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}
