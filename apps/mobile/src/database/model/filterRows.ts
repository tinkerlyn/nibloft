import { ConnectionError } from "../../connection/errors";
import {
  filterText,
  FOUND_ROWS,
  parseItemKey,
  rowKeyText,
  searchableRow,
  searchRows,
  viewFilters,
  type DatabaseProperty,
  type FoundRow,
  type MobileDatabaseFrame,
  type MobileDatabaseRows,
  type RelatedRow,
  type RowKeys,
  type SearchableRow,
} from "../../reuse/database";
import type { ReadTransaction, Task } from "../../storage";
import { projectViews, storedViews, viewEntries } from "../view-config/projection";
import { readCopyRow } from "./copyState";
import { overlayRow, rowCommands, rowCreates } from "./overlay";
import { frameBodies, frameKey, manualRowIds, projectionState, readableProjection, type ProjectionState } from "./replica";
import { selectionKey } from "./selection";
import type { DatabaseSelection, DatabaseTransport, RowFrame } from "./types";

/**
 * Rows of a related database to choose from for a filter on exactly these rows. A copy holds a related database in one of
 * two ways: whole, when that database is kept on this iPad itself, or only the rows that cells and filters of this database
 * name. Both hold what the server found readable for this account, so nothing else can be offered from them.
 */
export type FilterRows = {
  databaseId: string;
  /** In the order of the database, or by their titles when only some of them are here. */
  rows: SearchableRow[];
  /** The keys rows had before, by which a whole key typed still finds them. Only of a database that is all here. */
  former: ReadonlyMap<string, readonly string[]>;
  /** Those created or renamed here and not sent yet: the server doesn't know their titles. */
  edited: ReadonlySet<string>;
  /** All rows of the related database are here, as of its last sync. */
  complete: boolean;
};

const idColumn = (properties: readonly DatabaseProperty[]) => properties.find(({ type }) => type === "unique_id");

/** The kept copy of a whole database that `source` may read from: brought by the same sign-in, and not withdrawn since. */
function* wholeCopy(tx: ReadTransaction, source: ProjectionState, databaseId: string): Task<{ state?: ProjectionState; withdrawn: boolean }> {
  const state = yield* projectionState(tx, selectionKey({ databaseId }));
  if (state?.environment && state.session === source.session && state.generation === source.generation) return { state, withdrawn: false };
  return { withdrawn: !!state?.fence };
}

/** The rows of a database that is all on this iPad, in its order, as changed here. */
export function* wholeRows(tx: ReadTransaction, state: ProjectionState, databaseId: string, account: string): Task<Omit<FilterRows, "complete"> | undefined> {
  const [schema] = yield* frameBodies(tx, state.key, ["schema"]);
  if (schema?.type !== "schema") return;
  const numbered = idColumn(schema.properties);
  // Only what a picker shows: whole rows take much longer to read.
  const kept = yield* tx.all<{
    id: string;
    after: string | null;
    title: string;
    icon: string | null;
    pageType: string | null;
    keys: string | null;
    number: string | number | null;
    former: string | null;
  }>(
    `SELECT subject AS id, predecessor AS after, body->>'$.row.title' AS title, body->>'$.row.icon' AS icon, body->>'$.row.pageType' AS pageType,
       body->'$.row.keys' AS keys, body->>? AS number, body->'$.formerKeys' AS former FROM database_frames WHERE selection = ? AND kind = 'row'`,
    [`$.row.values.${JSON.stringify(numbered?.id ?? "")}`, state.key],
  );
  const rows = new Map<string, FoundRow>();
  const byId = new Map(kept.map((row) => [row.id, row]));
  for (const id of manualRowIds(kept)) {
    const { title, icon, pageType, keys, number } = byId.get(id)!;
    const key = numbered && number != null ? rowKeyText(numbered.config, number, keys ? (JSON.parse(keys) as RowKeys)[numbered.id] : undefined) : "";
    rows.set(id, { id, title, icon, pageType: pageType ?? "document", ...(key && { key }) });
  }
  const edited = new Set<string>();
  for (const [id, frame] of yield* changedRows(tx, state, schema.properties, databaseId, account)) {
    edited.add(id);
    const { title, icon, pageType } = frame.row;
    rows.set(id, { ...rows.get(id), id, title, icon, pageType });
  }
  const former = new Map(kept.flatMap(({ id, former }) => (former ? [[id, JSON.parse(former) as string[]] as const] : [])));
  return { databaseId, rows: [...rows.values()].map(searchableRow), former, edited };
}

/** The rows with changes made here, as they are shown. */
export function* changedRows(
  tx: ReadTransaction,
  state: ProjectionState,
  properties: readonly DatabaseProperty[],
  databaseId: string,
  account: string,
  ids?: readonly string[],
): Task<Map<string, RowFrame>> {
  const overlays = yield* rowCommands(tx, databaseId, state, ids);
  const created = new Set(rowCreates(overlays).flatMap(({ command }) => (command.type === "row.create" ? [command.payload.id] : [])));
  const frames = new Map(
    (yield* frameBodies(
      tx,
      state.key,
      overlays.map(({ target }) => frameKey("row", target)),
    )).flatMap((frame) => (frame.type === "row" ? [[frame.row.id, frame] as const] : [])),
  );
  const changed = new Map<string, RowFrame>();
  for (const { target, entries } of overlays) {
    const row = overlayRow(properties, frames.get(target), entries, account);
    if (row && (created.has(target) || row.row.title !== frames.get(target)?.row.title)) changed.set(target, row);
  }
  return changed;
}

/** The rows of the related database that this copy names, in cells and in filters. */
export function* namedRows(tx: ReadTransaction, source: ProjectionState, databaseId: string): Task<Omit<FilterRows, "complete">> {
  const related = yield* tx.all<{ body: string }>(
    "SELECT body FROM database_frames WHERE selection = ? AND kind IN ('relatedRow', 'relatedSchema') AND source = ?",
    [source.key, databaseId],
  );
  const frames = related.map(({ body }) => JSON.parse(body) as MobileDatabaseFrame);
  const schema = frames.find((frame) => frame.type === "relatedSchema");
  const numbered = schema && idColumn(schema.properties);
  const rows = frames.flatMap((frame): SearchableRow[] => {
    if (frame.type !== "relatedRow") return [];
    const { id, values, keys } = frame.raw;
    const key = (numbered && rowKeyText(numbered.config, values[numbered.id], keys?.[numbered.id])) || Object.values(keys ?? {})[0];
    return [searchableRow({ id, title: frame.label.title, icon: frame.label.icon, pageType: frame.label.pageType ?? "document", ...(key && { key }) })];
  });
  return { databaseId, rows: rows.sort((a, b) => (a.titleText < b.titleText ? -1 : a.titleText > b.titleText ? 1 : a.id < b.id ? -1 : 1)), former: new Map(), edited: new Set() };
}

export function* readFilterRows(tx: ReadTransaction, selection: DatabaseSelection, propertyId: string, account: string): Task<FilterRows | undefined> {
  const source = yield* readableProjection(tx, selectionKey(selection));
  if (!source) return;
  const [schema] = yield* frameBodies(tx, source.key, ["schema"]);
  const databaseId =
    schema?.type === "schema" ? schema.properties.find(({ id, type }) => id === propertyId && type === "relation")?.config.databaseId : undefined;
  if (!databaseId) return;
  const { state, withdrawn } = yield* wholeCopy(tx, source, databaseId);
  if (state) {
    const whole = yield* wholeRows(tx, state, databaseId, account);
    // A copy that is no longer brought up to date lacks what was added since.
    if (whole) return { ...whole, complete: !(yield* readCopyRow(tx, state.key))?.stopped };
  }
  if (withdrawn) return { databaseId, rows: [], former: new Map(), edited: new Set(), complete: false };
  return { ...(yield* namedRows(tx, source, databaseId)), complete: false };
}

export type FilterNames = {
  /** The rows that filters name, beside those the copy sent. */
  named: Record<string, RelatedRow>;
  /** Named by a view as the server sent it, but without a title: rows this account can't see, or that are gone. */
  hidden: string[];
};

/** What rows are called: `wanted` by their databases. Beside `related`, those chosen here and those of databases kept whole on this iPad. */
export function* namesOf(
  tx: ReadTransaction,
  source: ProjectionState,
  wanted: ReadonlyMap<string, ReadonlySet<string>>,
  related: Record<string, RelatedRow>,
  chosen: Record<string, RelatedRow>,
  account: string,
): Task<Record<string, RelatedRow>> {
  const named: Record<string, RelatedRow> = {};
  for (const [databaseId, ids] of wanted) {
    for (const id of ids) if (!related[id] && chosen[id]?.databaseId === databaseId) named[id] = chosen[id];
    const { state } = yield* wholeCopy(tx, source, databaseId);
    const [schema] = state ? yield* frameBodies(tx, state.key, ["schema"]) : [];
    if (!state || schema?.type !== "schema") continue;
    const missing = [...ids].filter((id) => !related[id]);
    const rows = yield* frameBodies(
      tx,
      state.key,
      missing.map((id) => frameKey("row", id)),
    );
    const changed = yield* changedRows(tx, state, schema.properties, databaseId, account, [...ids]);
    for (const { row } of [...rows.flatMap((frame) => (frame.type === "row" ? [frame] : [])), ...changed.values()]) {
      named[row.id] = { ...related[row.id], title: row.title, icon: row.icon, pageType: row.pageType, databaseId, ...(row.keys && { keys: row.keys }) };
    }
  }
  return named;
}

/**
 * What the rows are called that the filters of the views name: also those chosen here and not sent yet, by the title they
 * had then, and those renamed here in a copy of their own.
 */
export function* readFilterNames(
  tx: ReadTransaction,
  key: string,
  properties: readonly DatabaseProperty[],
  related: Record<string, RelatedRow>,
  account: string,
): Task<FilterNames | undefined> {
  const source = yield* readableProjection(tx, key);
  if (!source) return;
  const saved = yield* storedViews(tx, key);
  const entries = yield* viewEntries(tx, source);
  const wanted = new Map<string, Set<string>>();
  for (const f of projectViews(saved, entries, false).flatMap((view) => viewFilters(view.config))) {
    const databaseId = properties.find(({ id }) => id === f.propertyId)?.config.databaseId;
    if (databaseId) for (const id of f.rowIds ?? []) wanted.set(databaseId, (wanted.get(databaseId) ?? new Set()).add(id));
  }
  const chosen = Object.assign({}, ...entries.map(({ effect }) => effect.view?.named)) as Record<string, RelatedRow>;
  const named = yield* namesOf(tx, source, wanted, related, chosen, account);
  const sent = new Set(saved.flatMap((view) => viewFilters(view.config).flatMap((f) => f.rowIds ?? [])));
  return { named, hidden: [...sent].filter((id) => !related[id] && !named[id]) };
}

/** What the server found for a text. */
export type FoundRows = MobileDatabaseRows & { text: string };
export type OfferedRows = {
  rows: FoundRow[];
  more: boolean;
  /** Every row the text can mean had a say: the server answered for this very text, or the whole database is here. */
  sure: boolean;
};

/**
 * The rows offered for a text: at once those of the copy, and with `seen` those the server found before while the menu was
 * open. Once it answers for the text, its answer, with the rows it doesn't know as they are here.
 */
export function offeredRows(
  source: FilterRows | undefined,
  text: string,
  seen: readonly SearchableRow[] = [],
  answer?: FoundRows,
  /** Rows that aren't a choice: the ones linked already. */
  without: ReadonlySet<string> = new Set(),
): OfferedRows {
  // As on the server (`findRows`): the row that had this very key is as good as the one that has it.
  const wanted = parseItemKey(text)?.key;
  const choices = source?.rows.filter(({ id }) => !without.has(id)) ?? [];
  const local = !wanted || !source?.former.size
    ? choices
    : choices.map((row) => (source.former.get(row.id)?.includes(wanted) ? { ...row, keyText: filterText(text) } : row));
  const strip = ({ titleText: _title, keyText: _key, ...row }: SearchableRow): FoundRow => row;
  if (answer?.text === text) {
    const edited = source
      ? searchRows(
          local.filter(({ id }) => source.edited.has(id)),
          text,
        ).rows
      : [];
    const rows = [...answer.rows.filter(({ id }) => !source?.edited.has(id) && !without.has(id)), ...edited.map(strip)];
    if (answer.more && answer.rows.some(({ id }) => without.has(id))) {
      // The server sends a number of rows and doesn't know which of them are no choice: the ones here take their places.
      const found = new Set(rows.map(({ id }) => id));
      const others = searchRows(local.filter(({ id }) => !found.has(id)), text, Math.max(0, FOUND_ROWS - rows.length));
      return { rows: [...rows, ...others.rows.map(strip)], more: true, sure: true };
    }
    return { rows, more: answer.more, sure: true };
  }
  const here = new Set(source?.rows.map(({ id }) => id));
  const known = seen.length ? [...local, ...seen.filter(({ id }) => !here.has(id) && !without.has(id))] : local;
  const { rows, more } = searchRows(known, text);
  return { rows: rows.map(strip), more, sure: !!source?.complete };
}

/** The picker's question to the server, for the rows that aren't here. One sign-in check serves all of them. */
export class RowSearch {
  private session: Promise<string> | undefined;

  constructor(
    private readonly transport: DatabaseTransport,
    private readonly canRead: () => boolean,
  ) {}

  supported() {
    return !!this.transport.rows && this.transport.supportsRowSearch?.() === true;
  }

  async find(databaseId: string, text: string, signal?: AbortSignal): Promise<FoundRows> {
    if (!this.supported() || !this.canRead()) throw new ConnectionError("cancelled");
    const session = (this.session ??= this.transport.session());
    try {
      const found = await this.transport.rows!(databaseId, text, await session, signal);
      if (!this.canRead()) throw new ConnectionError("cancelled");
      return { ...found, text };
    } catch (error) {
      // Another sign-in, or no connection: the next text asks for the session again.
      if (!signal?.aborted && this.session === session) this.session = undefined;
      throw error;
    }
  }
}
