import type { DatabaseProperty } from "../../reuse/database";
import { BULK_ROWS_MAX, isBulkColumn, type MobileManyRowsCommand } from "../../reuse/manyRows";
import type { ReadTransaction, Task } from "../../storage";
import type { Entry } from "../../sync/outbox";
import { pending, rowCommands } from "../model/overlay";
import { frameBodies, frameKey, readableProjection } from "../model/replica";
import { fixedCell, mayWriteRow } from "../model/rights";
import { selectionKey } from "../model/selection";
import type { CellEdits, DatabaseSchema, DatabaseSelection } from "../model/types";
import { EditRefused } from "../refusals";
import { shownSchema } from "../schema/projection";

type Rules = {
  /** Who can be put into a person cell. */
  people: ReadonlySet<string>;
  /** The values as their columns take them, options by their ids. */
  clean(properties: DatabaseProperty[], input: CellEdits): CellEdits;
  /** The unsent commands that the values go after. */
  prerequisites(schema: DatabaseSchema, definitions: readonly Entry[], values: CellEdits): string[];
};

/** A name in place of an option, where several options have it: each row gets the one that is offered there. */
function optionsNamed(prop: DatabaseProperty | undefined, value: unknown): [string, { name: string; options: string[] }][] {
  if (typeof value !== "string" || (prop?.type !== "select" && prop?.type !== "status") || prop.config.options?.some(({ id }) => id === value)) return [];
  const options = (prop.config.options ?? []).flatMap(({ id, name }) => (name.toLowerCase() === value.toLowerCase() ? [id] : []));
  return options.length ? [[prop.id, { name: value, options }]] : [];
}

/** Those of these rows that the list of pages says can't be changed: locked ones, and those this person may only read. */
function* closedRows(tx: ReadTransaction, ids: readonly string[]): Task<Set<string>> {
  const rows = yield* tx.all<{ id: string }>(
    "SELECT substr(key, 6) AS id FROM sync_frames WHERE key IN (SELECT 'page:' || value FROM json_each(?)) AND (json_extract(frame, '$.locked') OR json_extract(frame, '$.role') NOT IN ('editor', 'full'))",
    [JSON.stringify(ids)],
  );
  return new Set(rows.map(({ id }) => id));
}

/** One change of all those of these rows that can have the values, as far as this iPad knows. */
export function* planManyRows(tx: ReadTransaction, selection: DatabaseSelection, wanted: readonly string[], input: CellEdits, rules: Rules) {
  const { databaseId } = selection;
  const state = selection.rowId ? undefined : yield* readableProjection(tx, selectionKey(selection));
  if (!state?.session || !state.generation) throw new EditRefused("mobileDatabase.unavailableHere", "The database is unavailable offline.");
  const asked = [...new Set(wanted)];
  const frames = yield* frameBodies(tx, state.key, ["schema", ...asked.map((id) => frameKey("row", id))]);
  const stored = frames.find((frame): frame is DatabaseSchema => frame.type === "schema");
  if (!stored) throw new EditRefused("mobileDatabase.readOnly", "This database does not permit edits.");
  const { schema, entries: definitions } = yield* shownSchema(tx, databaseId, state, stored);
  const named = new Map(Object.entries(input).flatMap(([id, value]) => optionsNamed(schema.properties.find((prop) => prop.id === id), value)));
  const byId = { ...input, ...Object.fromEntries([...named].map(([id, { options }]) => [id, options[0]!])) };
  const values = { ...rules.clean(schema.properties, byId), ...Object.fromEntries([...named].map(([id, { name }]) => [id, name])) };
  const everyOption = { ...values, ...Object.fromEntries([...named].map(([id, { options }]) => [id, options])) };
  const columns = schema.properties.filter(({ id }) => Object.hasOwn(values, id));
  if (!columns.length || columns.some((prop) => !isBulkColumn(prop) || fixedCell(schema, prop.id)))
    throw new EditRefused("mobileDatabase.propertyReadOnly", "This property cannot be edited.");
  for (const { id, type } of columns) {
    const people = type === "person" ? ((values[id] ?? []) as string[]) : [];
    if (people.length > 1) throw new Error("This column takes one entry.");
    if (people.some((person) => !rules.people.has(person))) throw new EditRefused("mobileDatabase.personUnavailable", "The selected person is unavailable.");
  }
  const rows = new Map(frames.flatMap((frame) => (frame.type === "row" ? [[frame.row.id, frame] as const] : [])));
  const made = new Set(
    (yield* rowCommands(tx, databaseId, state, asked)).flatMap(({ target, entries }) =>
      entries.some((entry) => entry.command.type === "row.create" && (pending(entry) || entry.state === "applied")) ? [target] : [],
    ),
  );
  const closed = yield* closedRows(tx, asked);
  const ids = asked.filter((id) => (rows.has(id) || made.has(id)) && !closed.has(id) && mayWriteRow(stored, rows.get(id), made.has(id)));
  if (!ids.length) throw new EditRefused("mobileDatabase.readOnly", "None of these rows can be changed.");
  if (ids.length > BULK_ROWS_MAX) throw new Error("Too many rows for one change.");
  return {
    context: { session: state.session, generation: state.generation },
    draft: {
      type: "rows.setCells" as const,
      payload: { databaseId, ids, values: values as MobileManyRowsCommand["payload"]["values"] },
      base: {},
      dependsOn: rules.prerequisites(stored, definitions, everyOption),
    },
  };
}
