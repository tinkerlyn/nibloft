import type { MobileCommand, MobileCommandTarget } from "@nibloft/shared";
import type { prepareRowEdit } from "../../row-creation.js";
import type { CommandContext } from "./handlers.js";

type RelationBase = { commandId: string; revision: string; backlinks: Map<string, boolean> };
type Edit = ReturnType<typeof prepareRowEdit>;
const key = (row: string, field: string) => JSON.stringify([row, field]);
const links = (value: unknown): string[] => (Array.isArray(value) ? value : []);

/** The other end may be trashed, deleted or no longer carry the field later in the
 * same batch. Tracking is only an optimisation, so treat that as "not tracked"
 * instead of failing the whole transaction. */
function current({ tx, revisions }: CommandContext, row: string, field: string) {
  try {
    return revisions.snapshot(tx, row, [field]).fields[field];
  } catch {
    return undefined;
  }
}

/** Only fresh writes in this transaction can extend a receipt. Replays and
 * commits for file preparation start with no trusted backlink history. */
export class RelationBases {
  private cells = new Map<string, RelationBase>();

  resolve(command: Extract<MobileCommand, { type: "row.setCells" }>, base: Record<string, string>) {
    for (const [field, reference] of Object.entries(command.base)) {
      if (typeof reference === "string") continue;
      const cell = this.cells.get(key(command.payload.id, field));
      if (!cell?.backlinks.size || cell.commandId !== reference.commandId) continue;
      const draft = links(command.payload.values[field.slice(2)]);
      if ([...cell.backlinks].every(([id, present]) => draft.includes(id) === present)) base[field] = cell.revision;
    }
  }

  /** Check both ends of each revision transition around the actual twin write.
   * Never advance through an intervening direct edit, even to the same value. */
  track(ctx: CommandContext, edit: Edit, before: Record<string, unknown> | null) {
    const changes: { row: string; field: string; cell: RelationBase; present: boolean }[] = [];
    const relations = edit.properties.filter((p) => p.type === "relation" && p.config.twinPropertyId && Object.hasOwn(edit.values, p.id));
    for (const property of relations) {
      if (!this.cells.size) break;
      const field = "p:" + property.config.twinPropertyId;
      const old = new Set(links(before?.[property.id]));
      const next = new Set(links(edit.values[property.id]));
      for (const row of new Set([...old, ...next])) {
        if (old.has(row) === next.has(row)) continue;
        const cell = this.cells.get(key(row, field));
        if (!cell) continue;
        const state = current(ctx, row, field);
        if (!state) this.cells.delete(key(row, field));
        else if (state.revision === cell.revision) changes.push({ row, field, cell, present: next.has(row) });
      }
    }
    return (commandId: string, target: MobileCommandTarget) => {
      for (const { row, field, cell, present } of changes) {
        const updated = current(ctx, row, field);
        if (!updated) {
          this.cells.delete(key(row, field));
          continue;
        }
        if (updated.revision === cell.revision || links(updated.value).includes(target.id) !== present) continue;
        cell.revision = updated.revision;
        cell.backlinks.set(target.id, present);
      }
      for (const property of relations) {
        const field = "p:" + property.id;
        const revision = target.fields[field]?.revision;
        if (revision) this.cells.set(key(target.id, field), { commandId, revision, backlinks: new Map() });
      }
      return target;
    };
  }
}
