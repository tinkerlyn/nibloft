import type { MobileCommandOutcome } from "../reuse/contracts";
import type { Task, WriteTransaction } from "../storage";
import type { Entry } from "./outbox";

/**
 * The column of a status that the server refuses in this edit though nobody chose it: it only followed the row's project
 * (`followingStatus`), and somebody deleted that option meanwhile.
 */
export function refusedFollower({ command, effect }: Entry, outcome: MobileCommandOutcome): string | undefined {
  if (outcome.outcome !== "refused" || outcome.reason !== "validation" || command.type !== "row.setCells") return;
  const column = outcome.cell?.propertyId;
  if (!column || !Object.hasOwn(effect.startingStatus ?? {}, column) || !Object.hasOwn(command.payload.values, column)) return;
  // It follows an edit of another cell, and the row was still waiting then: there is one, and the base is an earlier edit.
  return Object.keys(command.payload.values).length > 1 && typeof command.base["p:" + column] === "object" ? column : undefined;
}

/**
 * Sends the edit again without that status: what the person did goes out, and the row keeps the status it has. A later
 * edit of the status that built on this one builds on what this one did.
 */
export function* dropFollower(tx: WriteTransaction, change: { table: string; key?: string }, { id, command, effect }: Entry, column: string): Task<void> {
  const before = command.base["p:" + column];
  if (command.type !== "row.setCells" || typeof before !== "object") return;
  const { ["p:" + column]: _base, ...base } = command.base;
  const { [column]: _value, ...values } = command.payload.values;
  const { [column]: _followed, ...startingStatus } = effect.startingStatus ?? {};
  const later = yield* tx.all<{ id: string; command: string }>(
    `SELECT id, command FROM sync_outbox WHERE state IN ('queued', 'sent') AND id <> ? AND json_extract(command, '$.type') = 'row.setCells'
       AND json_extract(command, '$.payload.id') = ?`,
    [id, command.payload.id],
  );
  for (const entry of later) {
    const next = JSON.parse(entry.command) as typeof command;
    const reference = next.base["p:" + column];
    if (typeof reference !== "object" || reference.commandId !== id) continue;
    const rebased = { ...next, base: { ...next.base, ["p:" + column]: before }, dependsOn: [...new Set([...next.dependsOn, before.commandId])] };
    yield* tx.run(change, "UPDATE sync_outbox SET command = ? WHERE id = ?", [JSON.stringify(rebased), entry.id]);
  }
  yield* tx.run(
    change,
    `UPDATE sync_outbox SET command = ?, effect = ?, state = 'queued', wire_command = NULL, reason = NULL, receipt = NULL, receipt_visible = 0 WHERE id = ?`,
    [JSON.stringify({ ...command, base, payload: { ...command.payload, values } }), JSON.stringify({ ...effect, startingStatus, sentAnew: true }), id],
  );
}
