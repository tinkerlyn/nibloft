import {
  DATABASE_EVALUATOR_REVISION,
  affectedDatabaseCells,
  snapshotDatabaseEvaluation,
  type DatabaseEvaluationInput,
  evaluateDatabaseRows,
  type CellValue,
  type DatabaseProperty,
  type DatabaseViewInfo,
  type EvaluationInput,
  type EvaluationRelatedDatabase,
  type EvaluationRow,
  type MobileDatabaseFrame,
  type RelatedRow,
  type RowKeys,
} from "../../reuse/database";
import { readKeptDirectory } from "../../people/store";
import type { ReadTransaction, Task } from "../../storage";
import { frameBodies, frameKey, relatedKey, type ProjectionState } from "./replica";
import { overlayRow, rowCommands, sameCell, type RowOverlay } from "./overlay";
import { applyReciprocal, reciprocalEdits, type Reciprocal } from "./reciprocal";
import { groupLabel, namedInGroups } from "./relatedGroupsStore";
import { madeHere, readProjects } from "./rights";
import type { CellMark, DatabaseSchema, DatabaseSelection, RowFrame } from "./types";

type RelatedFrame = Extract<MobileDatabaseFrame, { type: "relatedRow" }>;
type SchemaFrame = Extract<MobileDatabaseFrame, { type: "relatedSchema" }>;
export type Evaluated = { frame: RowFrame; marks: Record<string, CellMark>; references: string[]; clock: boolean; labelsChanged: boolean };
export type EvaluationContext = {
  schema: DatabaseSchema;
  /** The formulas and rollups the server calculated for this copy. One that a row's frame leaves out is empty there. */
  calculated: ReadonlySet<string>;
  views: DatabaseViewInfo[];
  relatedSchemas: Map<string, SchemaFrame>;
  people: Record<string, string>;
  related: Record<string, RelatedRow>;
};

const available = <T>(value: T): EvaluationInput<T> => ({ kind: "available", value });
const unavailable = { kind: "unavailable" } as const;

export function* readEvaluationContext(tx: ReadTransaction, key: string, includeRelated = true): Task<EvaluationContext | undefined> {
  const metadata = yield* tx.all<{ body: string }>(
    "SELECT body FROM database_frames WHERE selection = ? AND kind IN ('schema', 'view', 'relatedSchema', 'person')",
    [key],
  );
  const related = includeRelated
    ? yield* tx.all<{ subject: string; label: string; keys: string | null }>(
        "SELECT subject, body->'label' AS label, body->'$.raw.keys' AS keys FROM database_frames WHERE selection = ? AND kind = 'relatedRow'",
        [key],
      )
    : [];
  const frames = metadata.map(({ body }) => JSON.parse(body) as MobileDatabaseFrame);
  const schema = frames.find((entry): entry is DatabaseSchema => entry.type === "schema");
  if (!schema) return;
  return {
    schema,
    calculated: new Set(schema.properties.flatMap(({ id, type }) => (type === "formula" || type === "rollup" ? [id] : []))),
    views: frames.flatMap((entry) => (entry.type === "view" ? [entry.view] : [])).sort((a, b) => a.position - b.position),
    relatedSchemas: new Map(frames.flatMap((entry) => (entry.type === "relatedSchema" ? [[entry.databaseId, entry]] : []))),
    // The server names the people its cells hold; someone chosen here and not sent yet is named by the kept picker list.
    people: {
      ...(yield* keptPeopleNames(tx, key)),
      ...Object.fromEntries(frames.flatMap((entry) => (entry.type === "person" ? [[entry.id, entry.name]] : []))),
    },
    related: Object.fromEntries(
      related.map(({ subject, label, keys }) => [subject, { ...(JSON.parse(label) as RelatedRow), ...(keys && { keys: JSON.parse(keys) as RowKeys }) }]),
    ),
  };
}

/** What a related row is called where it is named. Its keys come once, with its values. */
export const relatedLabel = ({ label, raw }: RelatedFrame): RelatedRow => ({ ...label, ...(raw.keys && { keys: raw.keys }) });

/** Those a copy names, and those it could name once somebody chooses them. */
export function* peopleNames(tx: ReadTransaction, key: string): Task<Record<string, string>> {
  const named = yield* tx.all<{ id: string; name: string }>(
    "SELECT subject AS id, body->>'$.name' AS name FROM database_frames WHERE selection = ? AND kind = 'person'",
    [key],
  );
  return { ...(yield* keptPeopleNames(tx, key)), ...Object.fromEntries(named.map(({ id, name }) => [id, name])) };
}

/** The names in the person picker's kept list for this selection (people/store.ts), by account ID. */
function* keptPeopleNames(tx: ReadTransaction, key: string): Task<Record<string, string>> {
  let selection: unknown;
  try {
    selection = JSON.parse(key);
  } catch {
    return {};
  }
  if (!Array.isArray(selection) || typeof selection[0] !== "string") return {};
  const [databaseId, rowId] = selection as [string, string | null];
  const kept = yield* readKeptDirectory(tx, rowId ? "row" : "database", rowId ?? databaseId);
  return Object.fromEntries((kept?.users ?? []).map(({ id, name }) => [id, name]));
}

export const relationRef = (databaseId: string, rowId: string) => JSON.stringify([databaseId, rowId]);
export const relationIds = (value: CellValue | undefined): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);

/** Each one once, though a row can be linked in several columns: blocked by its own sub-item. */
function linkedRows(properties: DatabaseProperty[], row: RowFrame["row"]): string[] {
  const refs = properties.flatMap(({ id, type, config }) =>
    type === "relation" && config.databaseId ? relationIds(row.values[id]).map((target) => relationRef(config.databaseId!, target)) : [],
  );
  return [...new Set(refs)];
}

type FollowedInput = {
  state: ProjectionState;
  properties: DatabaseProperty[];
  /** Undefined: made here, and not sent yet. */
  frame: RowFrame | undefined;
  seq: string;
};

/** Inputs from a separately followed source are available when the same account has a
 * current database-scoped grant. Row-only and linked placements don't enlarge a projection. */
function* followedInputs(
  tx: ReadTransaction,
  refs: readonly string[],
  state: ProjectionState,
): Task<Map<string, FollowedInput>> {
  if (!refs.length) return new Map();
  const inputs = yield* tx.all<{ source: string; subject: string; body: string; schema: string; key: string; seq: string }>(
    `SELECT f.source, f.subject, f.body, schema.body AS schema, s.key, s.state->>'$.watermark.seq' AS seq
     FROM json_each(?) AS targets
     JOIN database_selections AS s ON s.database_id = targets.value->>0 AND s.owner_page IS NULL AND s.row_scope IS NULL
          AND s.generation = ? AND s.session = ? AND s.state IS NOT NULL
     JOIN database_frames AS f ON f.selection = s.key AND f.kind = 'row' AND f.subject = targets.value->>1
     JOIN database_frames AS schema ON schema.selection = s.key AND schema.key = 'schema'`,
    [JSON.stringify(refs.map((ref) => JSON.parse(ref))), state.generation, state.session],
  );
  const found = new Map<string, FollowedInput>(
    inputs.map(({ source, subject, body, schema, key, seq }) => [
      relationRef(source, subject),
      { state: { ...state, key }, properties: (JSON.parse(schema) as DatabaseSchema).properties, frame: JSON.parse(body) as RowFrame, seq },
    ]),
  );
  // Rows that were made here and aren't sent yet, in the same databases.
  const made = yield* tx.all<{ source: string; subject: string; schema: string; key: string; seq: string }>(
    `SELECT targets.value->>0 AS source, targets.value->>1 AS subject, schema.body AS schema, s.key, s.state->>'$.watermark.seq' AS seq
     FROM json_each(?) AS targets
     JOIN database_selections AS s ON s.database_id = targets.value->>0 AND s.owner_page IS NULL AND s.row_scope IS NULL
          AND s.generation = ? AND s.session = ? AND s.state IS NOT NULL
     JOIN database_frames AS schema ON schema.selection = s.key AND schema.key = 'schema'
     WHERE targets.value->>1 IN (SELECT command->>'$.payload.id' FROM sync_outbox
       WHERE command->>'$.type' = 'row.create' AND state IN ('queued', 'sent', 'applied') AND generation = s.generation AND session = s.session)`,
    [JSON.stringify(refs.filter((ref) => !found.has(ref)).map((ref) => JSON.parse(ref))), state.generation, state.session],
  );
  for (const { source, subject, schema, key, seq } of made) {
    const { properties } = JSON.parse(schema) as DatabaseSchema;
    found.set(relationRef(source, subject), { state: { ...state, key }, properties, frame: undefined, seq });
  }
  return found;
}

export function* evaluateRows(
  tx: ReadTransaction,
  state: ProjectionState,
  selection: DatabaseSelection,
  context: EvaluationContext,
  ids: readonly string[],
  overlays: ReadonlyMap<string, RowOverlay>,
  reciprocal: Reciprocal,
  at: number,
  account: string,
): Task<{ rows: Evaluated[]; rollupTargets: Record<string, DatabaseProperty | null>; labels: Record<string, RelatedRow> }> {
  const raw = new Map(
    (yield* frameBodies(
      tx,
      state.key,
      ids.map((id) => frameKey("row", id)),
    )).flatMap((f) => (f.type === "row" ? [[f.row.id, f] as const] : [])),
  );
  const properties = context.schema.properties;
  const frames = ids.flatMap((id) => {
    const own = { raw: raw.get(id), entries: overlays.get(id)?.entries ?? [] };
    return applyReciprocal(overlayRow(properties, own.raw, own.entries, account), reciprocal.get(id), own) ?? [];
  });
  const refs = new Set(frames.flatMap(({ row }) => linkedRows(properties, row)));
  const newlyLinked = new Set(
    frames.flatMap(({ row }) => {
      const prior = raw.get(row.id);
      const previous = new Set(prior ? linkedRows(properties, prior.row) : []);
      return linkedRows(properties, row).filter((ref) => !previous.has(ref));
    }),
  );
  const relationFrames = yield* frameBodies(
    tx,
    state.key,
    [...refs].map((ref) => {
      const [db, id] = JSON.parse(ref) as [string, string];
      return relatedKey(db, id);
    }),
  );
  const related = new Map(relationFrames.flatMap((f) => (f.type === "relatedRow" ? [[relationRef(f.databaseId, f.raw.id), f] as const] : [])));
  const followed = yield* followedInputs(tx, [...refs], state);
  const byDatabase = new Map<string, Map<string, RelatedFrame | RowFrame>>();
  const relatedProperties = new Map([...context.relatedSchemas].map(([id, schema]) => [id, schema.properties]));
  const complete = new Set<string>();
  const labels: Record<string, RelatedRow> = Object.create(null);
  const followGroups = new Map<string, { state: ProjectionState; ids: string[] }>();
  for (const [ref, input] of followed) {
    const [databaseId, id] = JSON.parse(ref) as [string, string];
    let group = followGroups.get(databaseId);
    if (!group) followGroups.set(databaseId, (group = { state: input.state, ids: [] }));
    group.ids.push(id);
  }
  const targetEdits = new Map<string, RowOverlay>();
  const targetTwins = new Map<string, Reciprocal>();
  for (const [db, { state, ids }] of followGroups) {
    const props = followed.get(relationRef(db, ids[0]!))!.properties;
    targetTwins.set(db, db === selection.databaseId ? reciprocal : yield* reciprocalEdits(tx, state, props, account));
    for (const edit of yield* rowCommands(tx, db, state, ids)) targetEdits.set(relationRef(db, edit.target), edit);
  }
  for (const ref of refs) {
    const [databaseId, id] = JSON.parse(ref) as [string, string];
    let byRow = byDatabase.get(databaseId);
    if (!byRow) byDatabase.set(databaseId, (byRow = new Map()));
    const own = related.get(ref);
    const input = followed.get(ref);
    // The stream's original authorized relation input is coherent with its cached
    // computed output. Use another followed copy for local edits or a newly linked row.
    const twin = targetTwins.get(databaseId)?.get(id);
    const useFollowed = input && (own ? targetEdits.has(ref) || twin || BigInt(input.seq) > BigInt(state.environment!.watermark.seq) : newlyLinked.has(ref));
    const edited = { raw: input?.frame, entries: targetEdits.get(ref)?.entries ?? [] };
    const updated = useFollowed ? applyReciprocal(overlayRow(input.properties, edited.raw, edited.entries, account), twin, edited) : undefined;
    if (input && updated) {
      byRow.set(id, updated);
      relatedProperties.set(databaseId, input.properties);
      if (!context.relatedSchemas.has(databaseId)) complete.add(databaseId);
      const { title, icon, keys } = updated.row;
      labels[id] = { ...own?.label, databaseId, title, icon, ...(keys && { keys }) };
    } else if (own) {
      byRow.set(id, own);
      labels[id] = relatedLabel(own);
    }
  }
  // A card dropped in an empty sprint: only the kept columns of the board name that one, until the edit is sent.
  const unnamed = new Map<string, string[]>();
  for (const ref of newlyLinked) {
    const [databaseId, id] = JSON.parse(ref) as [string, string];
    if (!labels[id]) unnamed.set(databaseId, [...(unnamed.get(databaseId) ?? []), id]);
  }
  for (const [databaseId, ids] of unnamed) {
    // Cells show the keys of rows numbered by project only: as long as no other row of that database has one, nor does this.
    const keyed = Object.values({ ...context.related, ...labels }).some((label) => label.databaseId === databaseId && label.keys);
    for (const row of yield* namedInGroups(tx, state.key, databaseId, ids)) labels[row.id] = groupLabel(databaseId, row, keyed);
  }
  // A project of theirs that no item here has yet: what they may add to is known by name, though the copy has no more of it.
  if ([...unnamed.values()].some((ids) => ids.some((id) => !labels[id]))) {
    for (const { id, title, databaseId } of (yield* readProjects(tx, context.schema)) ?? []) {
      if (!labels[id] && unnamed.get(databaseId)?.includes(id)) labels[id] = { databaseId, title, icon: null };
    }
  }
  const databases = new Map<string, EvaluationRelatedDatabase>();
  for (const [id, props] of relatedProperties) {
    const rows = byDatabase.get(id);
    databases.set(id, {
      properties: props,
      completeProperties: complete.has(id),
      row: (id) => {
        const found = rows?.get(id);
        if (!found) return unavailable;
        if (found.type === "row") return available({ label: found.row.title, raw: available(found.row) });
        const cellAccess: Record<string, "redacted" | "unavailable"> = { ...found.raw.cellAccess };
        for (const p of props) {
          if (p.type !== "title" && p.type !== "formula" && !Object.hasOwn(found.raw.values, p.id)) cellAccess[p.id] = "unavailable";
        }
        const raw: EvaluationRow = { ...found.raw, cellAccess };
        return available({ label: found.label.title, raw: available(raw) });
      },
    });
  }
  const environment = state.environment!;
  const compatible = environment.evaluatorRevision === DATABASE_EVALUATOR_REVISION;
  const computed = properties.filter(({ type }) => type === "formula" || type === "rollup");
  const usesClock = new Set<string>();
  // Evaluate chunks with the same authorized label scope. Projected relation IDs are
  // already stripped of rows the account cannot read.
  const allocated = properties.filter(({ type }) => type === "unique_id");
  const input: DatabaseEvaluationInput = {
    databaseId: selection.databaseId,
    rows: compatible
      ? frames.map(({ row }) =>
          raw.has(row.id) || !allocated.length
            ? row
            : {
                ...row,
                cellAccess: Object.fromEntries(allocated.map(({ id }) => [id, "unavailable" as const])),
              },
        )
      : [],
    properties,
    locale: environment.locale,
    timeZone: environment.timeZone,
    now: () => at,
    personName: (id) => context.people[id] ?? "",
    relatedDatabase: (id) => {
      const database = databases.get(id);
      return database ? available(database) : byDatabase.has(id) ? unavailable : { kind: "empty" };
    },
    visibleRelationLabel: (id) => {
      const entry = labels[id] ?? context.related[id];
      return entry ? available(entry.title) : unavailable;
    },
    functions: () => undefined,
  };
  const staleDatabases = new Set(environment.staleDependencies);
  const staleRows = new Set(
    frames
      .filter(({ row }) => linkedRows(properties, row).some((ref) => staleDatabases.has((JSON.parse(ref) as [string, string])[0])))
      .map(({ row }) => row.id),
  );
  const upstream = frames.flatMap(({ row, computed }) =>
    Object.entries(computed).flatMap(([propertyId, cache]) => (cache.partial ? [{ databaseId: selection.databaseId, rowId: row.id, propertyId }] : [])),
  );
  const snapshot = compatible && upstream.length ? snapshotDatabaseEvaluation({ ...input, contextRevision: 0 }) : undefined;
  const affected = snapshot && affectedDatabaseCells(snapshot, upstream);
  const evaluation = snapshot ?? evaluateDatabaseRows(input);
  const result: Evaluated[] = [];
  for (const frame of frames) {
    const original = raw.get(frame.row.id);
    const calc = evaluation.rows.get(frame.row.id);
    const values = { ...frame.row.values };
    const marks: Record<string, CellMark> = {};
    for (const prop of properties) {
      if (prop.type !== "relation") continue;
      const originalIds = relationIds(original?.row.values[prop.id]);
      const ids = relationIds(values[prop.id]);
      // An optimistic input or a raw command receipt cannot grant access to new labels.
      const known = ids.filter((id) => labels[id] || originalIds.includes(id));
      if (known.length !== ids.length) {
        values[prop.id] = known.length ? known : null;
        marks[prop.id] = { source: "missing", partial: "unavailable", stale: true };
      }
    }
    if (!original) {
      for (const prop of allocated) {
        values[prop.id] = null;
        marks[prop.id] = { source: "missing", partial: "unavailable", stale: true };
      }
    }
    for (const prop of computed) {
      const cache = original && (original.computed[prop.id] ?? (context.calculated.has(prop.id) ? { value: null } : undefined));
      const problem = calc?.incomplete?.[prop.id];
      const reason = !compatible
        ? "revision"
        : (cache?.partial ??
          (problem?.kind === "unknown-function" ? "plugin-function" : problem?.kind) ??
          (staleRows.has(frame.row.id) || affected?.get(frame.row.id)?.has(prop.id) ? "unavailable" : undefined));
      if (reason) {
        values[prop.id] = cache?.value ?? null;
        marks[prop.id] = {
          source: cache ? "server" : "missing",
          partial: reason,
          stale: Boolean(
            !cache ||
            (at !== environment.evaluatedAt && cache.clock) ||
            overlays.has(frame.row.id) ||
            staleRows.has(frame.row.id) ||
            linkedRows(properties, frame.row).some((ref) => targetEdits.has(ref)),
          ),
        };
      } else {
        values[prop.id] = calc?.values[prop.id] ?? null;
      }
      if (cache?.clock) usesClock.add(frame.row.id);
    }
    // A created row has no server clock flags until its first projection.
    if (!original && computed.length) usesClock.add(frame.row.id);
    const references = linkedRows(properties, frame.row);
    const labelsChanged = references.some((ref) => {
      const [, id] = JSON.parse(ref) as [string, string];
      return labels[id] !== undefined && (labels[id].title !== context.related[id]?.title || !sameCell(labels[id].keys, context.related[id]?.keys));
    });
    result.push({ frame: { ...frame, row: madeHere(context.schema, original, { ...frame.row, values }) }, marks, references, clock: usesClock.has(frame.row.id), labelsChanged });
  }
  return { rows: result, rollupTargets: evaluation.rollupTargets, labels };
}
