import type { RowPlace } from "../reuse/database";
import { placeOf } from "../reuse/database";
import type { WriteTransaction, Task } from "../storage";
import type { JournalCommand, LocalEffect } from "./types";

type Placed = { id: string; command: JournalCommand; effect: LocalEffect };

/** The place in the manual order that a queued edit gives its row. */
export function rowPlace(command: JournalCommand): RowPlace | undefined {
  return command.type === "row.setCells" ? placeOf(command.payload) : undefined;
}

/** An edit that only orders a row: it has no cell anybody could lose. */
export function placeOnly(command: JournalCommand) {
  return command.type === "row.setCells" && !!rowPlace(command) && !Object.keys(command.payload.values).length;
}

/** The cells of a queued edit that are compared with the server's: not those that only add and remove links. */
export function basedCells({ command, effect }: Pick<Placed, "command" | "effect">): string[] {
  return command.type === "row.setCells" ? Object.keys(command.payload.values).filter((id) => !effect.links?.["p:" + id]) : [];
}

/**
 * An edit without a proof from this sign-in, which can be sent twice: a place of a row, links to add and remove, or both; and
 * the columns of a task list, where the command says which ones the person saw.
 */
export function withoutBase(entry: Pick<Placed, "command" | "effect">): boolean {
  if (entry.command.type === "properties.setTaskColumns") return true;
  return entry.command.type === "row.setCells" && (!!rowPlace(entry.command) || !!entry.effect.links) && !basedCells(entry).length;
}

/**
 * The same edit without its place, for when the row beside it is gone: the cells still go out, as from the web
 * (apps/web/src/lib/offline.ts). None when the place was all there was.
 */
export function withoutPlace<T extends Placed>(entry: T): T | undefined {
  const { command, effect } = entry;
  if (command.type !== "row.setCells" || placeOnly(command)) return;
  const { after: _after, before: _before, ...payload } = command.payload;
  const { placeOn, ...rest } = effect;
  return {
    ...entry,
    command: { ...command, payload, dependsOn: placeOn ? command.dependsOn.filter((id) => id !== placeOn) : command.dependsOn },
    effect: { ...rest, sentAnew: true },
  };
}

/** Why an edit that only orders a row can be forgotten: the row, or the one beside it, isn't there (any more). */
const gone = new Set(["unknown_place", "dependency_failed", "access_changed", "target_deleted", "target_trashed"]);
export const forgetsPlace = (command: JournalCommand, reason: string | null) => reason !== null && gone.has(reason) && placeOnly(command);

/** Keeps an edit without its place, or takes it out of the queue when nothing is left of it. `requeue`: the server refused it. */
export function* dropPlace(tx: WriteTransaction, change: { table: string; key?: string }, entry: Placed, requeue = false): Task<void> {
  const kept = withoutPlace(entry);
  if (!kept) {
    yield* tx.run(change, "DELETE FROM sync_outbox WHERE id = ? AND state IN ('queued', 'sent')", [entry.id]);
    return;
  }
  yield* tx.run(change, "UPDATE sync_outbox SET command = ?, effect = ? WHERE id = ?", [JSON.stringify(kept.command), JSON.stringify(kept.effect), entry.id]);
  if (requeue) {
    yield* tx.run(change, "UPDATE sync_outbox SET state = 'queued', wire_command = NULL, reason = NULL, receipt = NULL, receipt_visible = 0 WHERE id = ?", [
      entry.id,
    ]);
  }
}
