import type { MobileCommand, MobileCommandTarget, MobileDeviceCommand } from "@nibloft/shared";
import { sql } from "drizzle-orm";
import type { prepareRowEdit } from "../../row-creation.js";
import type { CommandContext } from "./handlers.js";
import { commandTime } from "./revisions.js";

type Chain = { revision: string; backlinks: [string, boolean][] };
type RelationBase = Chain & { commandId: string };
type SignedBase = Chain & { original: string };
type Edit = ReturnType<typeof prepareRowEdit>;
const links = (value: unknown): string[] => (Array.isArray(value) ? value : []);

// One private record per directly edited cell. Like document receipts these
// keys cannot be supplied as command UUIDs. The original receipt stays immutable.
const key = (row: string, field: string) => "relation:" + JSON.stringify([row, field]);

// An inverse-first edit has no direct receipt. Only follow its signed base
// through verified twin writes in this transaction. Never persist these hints.
export function signedRelationBases(commands: MobileDeviceCommand[]) {
  const cells = new Map<string, SignedBase>();
  for (const command of commands) {
    if (command.type !== "row.setCells") continue;
    for (const [field, ref] of Object.entries(command.base)) {
      if (typeof ref === "string") cells.set(key(command.payload.id, field), { original: ref, revision: ref, backlinks: [] });
    }
  }
  return cells;
}

function tracked({ tx, actor }: CommandContext, keys: string[]) {
  const cells = new Map<string, RelationBase>();
  if (!keys.length) return cells;
  const rows = tx.all<{ id: string; outcome: string }>(sql`
    SELECT command_id AS id, outcome FROM mobile_command_receipts
    WHERE user_id = ${actor.userId} AND session_id = ${actor.sessionId} AND incarnation = ${actor.incarnation}
      AND command_id IN (SELECT value FROM json_each(${JSON.stringify(keys)}))
  `);
  for (const row of rows) cells.set(row.id, JSON.parse(row.outcome));
  return cells;
}

function save({ tx, actor, payloadHash }: CommandContext, id: string, cell: RelationBase) {
  // Advancing a backlink never extends the originating command's retention.
  tx.run(sql`
    INSERT INTO mobile_command_receipts (user_id, session_id, incarnation, command_id, payload_hash, issued_at, outcome)
    VALUES (${actor.userId}, ${actor.sessionId}, ${actor.incarnation}, ${id}, ${payloadHash}, ${commandTime(cell.commandId)}, ${JSON.stringify(cell)})
    ON CONFLICT (user_id, session_id, incarnation, command_id) DO UPDATE SET
      payload_hash = excluded.payload_hash, issued_at = excluded.issued_at, outcome = excluded.outcome
  `);
}

/** The other end may be trashed, deleted or no longer carry the field. */
function current({ tx, revisions }: CommandContext, row: string, field: string) {
  try {
    return revisions.snapshot(tx, row, [field]).fields[field];
  } catch {
    return undefined;
  }
}

function twins(edit: Edit) {
  return edit.properties.filter((p) => p.type === "relation" && p.config.twinPropertyId && Object.hasOwn(edit.values, p.id));
}

export function resolveRelationBases(ctx: CommandContext, command: Extract<MobileCommand, { type: "row.setCells" }>, edit: Edit, base: Record<string, string>) {
  const refs = twins(edit).flatMap((property) => {
    const field = "p:" + property.id;
    const ref = command.base[field];
    return ref ? [{ field, ref }] : [];
  });
  const cells = tracked(
    ctx,
    refs.flatMap(({ field, ref }) => (typeof ref === "object" ? [key(command.payload.id, field)] : [])),
  );
  for (const { field, ref } of refs) {
    const id = key(command.payload.id, field);
    let cell: Chain | undefined;
    if (typeof ref === "string") {
      const signed = ctx.signedBases?.get(id);
      if (signed?.original === ref) cell = signed;
    } else {
      const receipt = cells.get(id);
      if (receipt?.commandId === ref.commandId) cell = receipt;
    }
    if (!cell?.backlinks.length) continue;
    const draft = links(command.payload.values[field.slice(2)]);
    if (cell.backlinks.every(([row, present]) => draft.includes(row) === present)) base[field] = cell.revision;
  }
  return new Set(refs.map(({ field }) => field));
}

/** Check both ends of each revision transition around the actual twin write.
 * Never advance through an intervening direct edit, even to the same value.
 * The record commits or rolls back with this command's savepoint. */
export function trackRelationBases(ctx: CommandContext, edit: Edit, before: Record<string, unknown> | null) {
  const changes: { row: string; field: string; cell: RelationBase | SignedBase; present: boolean }[] = [];
  const relations = twins(edit);
  for (const property of relations) {
    const field = "p:" + property.config.twinPropertyId;
    const old = new Set(links(before?.[property.id]));
    const next = new Set(links(edit.values[property.id]));
    const changed = [...new Set([...old, ...next])].filter((row) => old.has(row) !== next.has(row));
    const cells = tracked(
      ctx,
      changed.map((row) => key(row, field)),
    );
    for (const row of changed) {
      const id = key(row, field);
      const receipt = cells.get(id);
      const signed = ctx.signedBases?.get(id);
      if (!receipt && !signed) continue;
      const revision = current(ctx, row, field)?.revision;
      for (const cell of [receipt, signed]) {
        if (cell && revision === cell.revision) changes.push({ row, field, cell, present: next.has(row) });
      }
    }
  }
  return (commandId: string, target: MobileCommandTarget) => {
    for (const { row, field, cell, present } of changes) {
      const updated = current(ctx, row, field);
      if (!updated || updated.revision === cell.revision || links(updated.value).includes(target.id) !== present) continue;
      const backlinks = new Map(cell.backlinks).set(target.id, present);
      const next = { revision: updated.revision, backlinks: [...backlinks] };
      if ("original" in cell) ctx.signedBases?.set(key(row, field), { ...cell, ...next });
      else save(ctx, key(row, field), { ...cell, ...next });
    }
    for (const property of relations) {
      const field = "p:" + property.id;
      const revision = target.fields[field]?.revision;
      ctx.signedBases?.delete(key(target.id, field));
      if (revision) save(ctx, key(target.id, field), { commandId, revision, backlinks: [] });
    }
    return target;
  };
}
