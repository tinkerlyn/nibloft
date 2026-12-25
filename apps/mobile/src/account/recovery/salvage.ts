import { captureFromRow } from "../../capture/queue";
import type { QuarantineSalvage, Row } from "../../storage";

type Salvaged = QuarantineSalvage["featureWork"][string][string];

/** Rows of the table are missing, or storage can't tell whether any are. */
export const damaged = (table: Salvaged | undefined) => !!table && (table.exact === false || table.unreadable > 0);

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // A damaged row must not hide the readable ones.
  }
}

/** The commands of a set-aside copy. `whole` is false when the list lacks a row, or a part of one. */
export function salvagedCommands(table: Salvaged | undefined) {
  let whole = !damaged(table);
  const commands = (table?.rows ?? []).flatMap(({ command, effect, reason }) => {
    const parsed = record(command);
    const local = record(effect);
    const readable = typeof parsed?.type === "string";
    whole &&= readable && !!local;
    return readable ? [{ command: parsed, effect: local ?? {}, reason }] : [];
  });
  return { commands, whole };
}

const captureStates: readonly unknown[] = ["queued", "dispatching", "refused"];
const captureDestinations: readonly unknown[] = ["inbox", "target"];
const textOrNull = (value: unknown) => value === null || typeof value === "string";
const wholeCapture = (row: Row) =>
  [row.id, row.client_id, row.local_time].every((value) => typeof value === "string" && value) &&
  [row.destination_id, row.title, row.url, row.reason].every(textOrNull) &&
  captureDestinations.includes(row.destination_kind) &&
  captureStates.includes(row.state);

/** The captured notes of a set-aside copy. A note whose text is readable is kept, also when the rest of it is damaged. */
export function salvagedCaptures(table: Salvaged | undefined) {
  const rows = table?.rows ?? [];
  const captures = rows.filter(({ text }) => typeof text === "string").map((row) => captureFromRow(row as Parameters<typeof captureFromRow>[0]));
  return { captures, whole: !damaged(table) && captures.length === rows.length && rows.every(wholeCapture) };
}
