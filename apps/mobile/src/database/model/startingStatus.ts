import { hasConditions, withStartingStatus, type CellValue, type DatabaseProperty } from "../../reuse/database";
import type { Entry } from "../../sync/outbox";
import { linkedRows, pending } from "./overlay";
import type { CellEdits } from "./types";

/**
 * The status a new row starts with, in a column whose options are for some rows only: the server gives it one (the first of
 * "To do" that is offered there, `withStartingStatus`), and this iPad shows the same one until it has. It isn't sent with the
 * row, only kept beside the command: nobody chose it, so the server's own answer counts.
 */
export type StartingStatus = Record<string, CellValue>;

/** What a row made with these cells and links starts with, beside them. Nothing where no status column has such options. */
export function startingStatus(
  properties: readonly DatabaseProperty[],
  values: CellEdits,
  links?: Readonly<Record<string, readonly string[]>>,
): StartingStatus | undefined {
  if (!properties.some((prop) => prop.type === "status" && hasConditions(prop) && !Object.hasOwn(values, prop.id))) return;
  const started = withStartingStatus(properties, { ...linkedRows(properties, links), ...values }, new Set(Object.keys(values)));
  const added = Object.entries(started).filter(([id]) => !Object.hasOwn(values, id) && properties.some((prop) => prop.id === id && prop.type === "status"));
  return added.length ? Object.fromEntries(added) : undefined;
}

/**
 * The status columns of a row that isn't on the server yet which nobody has filled in: what they show came with the row, or
 * followed what the row is of.
 */
function unchosen(properties: readonly DatabaseProperty[], entries: readonly Entry[]): DatabaseProperty[] {
  const create = entries.find((entry) => entry.command.type === "row.create");
  if (!create || !pending(create)) return [];
  return properties.filter((prop) => {
    if (prop.type !== "status" || !hasConditions(prop)) return false;
    const last = entries.findLast(
      ({ command }) =>
        (command.type === "row.create" || command.type === "row.setCells") && !!command.payload.values && Object.hasOwn(command.payload.values, prop.id),
    );
    return !last || Object.hasOwn(last.effect.startingStatus ?? {}, prop.id);
  });
}

/** The statuses that change with these cells of a row that isn't on the server yet: one that a person set, or took off, stays. */
export function followingStatus(
  properties: readonly DatabaseProperty[],
  entries: readonly Entry[],
  shown: CellEdits,
  edits: CellEdits,
): StartingStatus | undefined {
  const free = unchosen(properties, entries).filter(
    ({ id, config }) => !Object.hasOwn(edits, id) && config.options?.some(({ when }) => when && Object.hasOwn(edits, when.propertyId)),
  );
  if (!free.length) return;
  const ids = new Set(free.map(({ id }) => id));
  const next = withStartingStatus(properties, { ...shown, ...edits }, new Set(properties.flatMap(({ id }) => (ids.has(id) ? [] : [id]))));
  const changes = free.flatMap(({ id }) => ((next[id] ?? null) === (shown[id] ?? null) ? [] : [[id, next[id] ?? null] as const]));
  return changes.length ? Object.fromEntries(changes) : undefined;
}
