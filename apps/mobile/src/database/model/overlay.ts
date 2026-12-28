import { visibleCommand } from "../../policy/pending";
import type { CellValue, DatabaseProperty, DatabaseRow } from "../../reuse/database";
import type { ReadTransaction, Task } from "../../storage";
import { decodeOutbox, type Entry } from "../../sync/outbox";
import { pendingFields, receiptFields } from "../../sync/view";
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
  const byRow = new Map<string, Entry[]>();
  for (const entry of decodeOutbox(commands)) {
    if (entry.command.type !== "row.create" && entry.command.type !== "row.setCells") continue;
    const id = entry.command.payload.id;
    const entries = byRow.get(id);
    if (entries) entries.push(entry);
    else byRow.set(id, [entry]);
  }
  return [...byRow].map(([target, entries]) => ({ target, entries }));
}

export const pending = (entry: Entry) => entry.state === "queued" || entry.state === "sent";
const timestamp = (id: string) => new Date(Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16)).toISOString();
export const rowCreates = (overlays: readonly RowOverlay[]) =>
  overlays.flatMap(({ entries }) => entries.filter((entry) => entry.command.type === "row.create" && (pending(entry) || entry.state === "applied")));

/** A row's cells with the empty ones, which its frame leaves out. */
function allCells(properties: readonly DatabaseProperty[], sent: DatabaseRow["values"]): DatabaseRow["values"] {
  const values = { ...sent };
  for (const { id, type } of properties) if (type !== "formula" && type !== "rollup") values[id] ??= null;
  return values;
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
        values: { ...values } as DatabaseRow["values"],
      };
      local = true;
      localMetadata = true;
    }
    if (!row) continue;
    const patch = { ...receiptFields(entry), ...pendingFields(entry) };
    for (const prop of properties) {
      const field = "p:" + prop.id;
      if (!Object.hasOwn(patch, field)) continue;
      if (prop.type === "title") row.title = typeof patch[field] === "string" ? patch[field] : "";
      else if (prop.type !== "formula" && prop.type !== "rollup") row.values[prop.id] = patch[field] as CellValue;
    }
    if (command.type === "row.setCells" && (pending(entry) || entry.state === "applied")) {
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
