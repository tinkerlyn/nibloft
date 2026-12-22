import { visibleInk } from "../../policy/pending";
import type { QuarantineSalvage, ReadTransaction, Row } from "../../storage";
import { TEXT_ANNOTATION_KINDS } from "../../reuse/content";
import { activeFileInk, activeSurfaceInk } from "./cache";
import { pendingFileInk, pendingSurfaceInk } from "./migration";

const surface = pendingSurfaceInk.salvage[0]!;
const file = pendingFileInk.salvage[0]!;

/** Deletion review can refresh on every write. Never load stroke payloads just to count them. */
export function* countInk(tx: ReadTransaction) {
  const counts = yield* tx.all<{ state: string; n: number }>(
    `SELECT CASE WHEN ${activeSurfaceInk} THEN state ELSE 'failed' END AS state, count(*) AS n FROM surface_ink_ops GROUP BY 1
     UNION ALL SELECT CASE WHEN ${activeFileInk} THEN state ELSE 'failed' END AS state, count(*) AS n FROM file_ink_commands GROUP BY 1`,
  );
  let queued = 0;
  let failed = 0;
  for (const { state, n } of counts) {
    if (state === "queued") queued += n;
    else failed += n;
  }
  return { queued, failed };
}

// Use the same column allowlist for a live snapshot and read-only salvage. Sequence
// aliases rowid in both journals, so salvageRows already returns this order.
export function* readInkExport(tx: ReadTransaction) {
  const ops = yield* tx.all(`SELECT ${surface.columns.join(", ")} FROM ${surface.table} WHERE ${visibleInk(surface.table + ".page_id")} ORDER BY sequence`);
  const commands = yield* tx.all(`SELECT ${file.columns.join(", ")} FROM ${file.table} WHERE ${visibleInk(file.table + ".page_id")} ORDER BY sequence`);
  return inkExport(ops, commands, []);
}

export function salvageInkExport({ featureWork }: QuarantineSalvage) {
  const ops = featureWork[pendingSurfaceInk.owner]?.[surface.table];
  const commands = featureWork[pendingFileInk.owner]?.[file.table];
  const unreadable = [];
  if (ops && (!ops.exact || ops.unreadable)) unreadable.push(surface.table);
  if (commands && (!commands.exact || commands.unreadable)) unreadable.push(file.table);
  return inkExport(ops?.rows ?? [], commands?.rows ?? [], unreadable);
}

const isTextKind = (kind: unknown) => (TEXT_ANNOTATION_KINDS as readonly unknown[]).includes(kind);
const identifier = (value: unknown) => typeof value === "string" && value.length > 0;

// Check the journal envelope, not today's send limits or stroke validator. Even
// refused gestures matter. Keep the original JSON strings (including whitespace
// and numeric spelling), without expanding all the point arrays into the export.
function readable(row: Row, table: string) {
  if (
    !Number.isSafeInteger(row.sequence) ||
    Number(row.sequence) <= 0 ||
    !identifier(row.page_id) ||
    !Number.isSafeInteger(row.created_at) ||
    (row.state !== "queued" && row.state !== "failed") ||
    (row.error !== null && typeof row.error !== "string")
  )
    return false;
  try {
    if (table === surface.table) {
      if (!identifier(row.op_id) || typeof row.mutations !== "string") return false;
      if (row.frozen !== null) {
        if (typeof row.frozen !== "string") return false;
        const frozen = JSON.parse(row.frozen);
        if (!identifier(frozen?.incarnation) || !Number.isSafeInteger(frozen.generation) || !Number.isSafeInteger(frozen.baseSeq)) return false;
      }
      const mutations = JSON.parse(row.mutations);
      return Array.isArray(mutations) && mutations.length > 0 && mutations.every((mutation) => identifier(mutation?.op));
    }
    if (!identifier(row.id) || !identifier(row.annotation_id)) return false;
    // A delete of ink has no value; a delete of a text mark keeps the mark it deleted (annotations.ts).
    if (row.type === "delete") return row.value === null || (typeof row.value === "string" && isTextKind(JSON.parse(row.value)?.kind));
    if (row.type !== "create" && row.type !== "change") return false;
    const kind = typeof row.value === "string" ? JSON.parse(row.value)?.kind : undefined;
    return kind === "ink" || isTextKind(kind);
  } catch {
    return false;
  }
}

function inkExport(ops: Row[], commands: Row[], unreadable: string[]) {
  const surfaceInkOps = ops.filter((row) => readable(row, surface.table));
  const fileInkCommands = commands.filter((row) => readable(row, file.table));
  if (surfaceInkOps.length !== ops.length && !unreadable.includes(surface.table)) unreadable.push(surface.table);
  if (fileInkCommands.length !== commands.length && !unreadable.includes(file.table)) unreadable.push(file.table);
  return {
    count: surfaceInkOps.length + fileInkCommands.length,
    unreadable,
    fields: {
      ...(surfaceInkOps.length && { surfaceInkOps }),
      ...(fileInkCommands.length && { fileInkCommands }),
    },
  };
}
