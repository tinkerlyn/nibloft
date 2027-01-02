import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import {
  mutationOptions,
  queryOptions,
  replaceEqualDeep,
  useMutation,
  useQuery,
  useQueryClient,
  type Mutation,
  type Query,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import type {
  CellInput,
  DatabaseData,
  DatabaseProperty,
  DatabaseRow,
  DatabaseSummary,
  NewRowValues,
  OptionInput,
  PropertyConfig,
  PropertyType,
  FoundRow,
  RelatedRow,
  RowPlace,
  ViewConfig,
  ViewType,
  DatabaseViewInfo,
  ViewOwner,
  WebLink,
} from "@nibloft/shared";
import { atLeast, changeWithout, isLinkChange, roleOfRow, UNSAVED_VIEW, withRowPlaced, writtenCell } from "@nibloft/shared";
import { viewTypeLabel } from "./viewTypeLabel";
import { isLinkColumn, linkedIds, linkedRowOf, type LinkedRow, type RowLinks, type SetStructure } from "@nibloft/shared/link-kinds";
import type { SetPropertyMeaning } from "@nibloft/shared/property-meanings";
import type { OptionBefore } from "@nibloft/shared/narrow-database";
import type { PresentationState } from "@nibloft/shared/presentation";
import { api, apiIfChanged, apiWithSource, createRow, jsonRowType } from "../lib/api";
import { isQueuedAccessRefusal, observeQueuedPageAccess, sendOrQueue, useOfflineQueue, withQueuedChanges } from "../lib/offline";
import { hasPageAccessLoss } from "../lib/offline-authorization";
import { toastError } from "../components/Toasts";
import { useChangePolling } from "../lib/live-stream";
import { noteRead, readMark, readSince } from "../lib/reads";
import { busyRetry, pollingAfter } from "../lib/busy-read";
import { isPart, keepPresentation, presentationKey, rereadPart } from "./presentation";

export const dbKey = (id: string) => ["database", id] as const;
/**
 * Where a database is shown with views of its own: a linked view, or a section on the page of a row. Of a section, `blockId` is its
 * id and `section` says what it shows, so that another choice is read anew.
 */
export type ShownAt = ViewOwner & { section?: string };
/** A linked view's copy: the same database with that block's views (refreshed along with the database's key). */
const linkedKey = (id: string, owner?: ShownAt | null) =>
  owner ? (["database", id, owner.pageId, owner.blockId, ...(owner.section === undefined ? [] : [owner.section])] as const) : dbKey(id);
/** The rows its relations are grouped by. Not under "database": everything there is taken for a database. */
export const relatedGroupsKey = (id: string) => ["database-groups", id] as const;
/** Groups made of the rows of this database, in views of others. */
const groupedByRowsOf = (id: string) => ({ predicate: ({ queryKey: [kind, , target] }: Query) => kind === "database-groups" && target === id });
const linkedQuery = (owner?: ShownAt | null) =>
  owner ? `?${new URLSearchParams({ page: owner.pageId, [owner.section === undefined ? "block" : "section"]: owner.blockId })}` : "";
/** For what else is asked of a view that a section shows: from which page, and in which section. */
export const sectionQuery = ({ linked }: Pick<DatabaseData, "linked">): Record<string, string> =>
  linked?.section ? { page: linked.pageId, section: linked.blockId } : {};

interface RowResponse {
  row: DatabaseRow;
  related: Record<string, RelatedRow>;
  /** Names of the people in the row's cells. */
  people: Record<string, string>;
  /** Where a kind of link is switched on: the rows in its link columns. */
  links?: RowLinks;
}

/** A row as an answer to a change has it, with what only a copy of its database says of it: the role on it. */
const withRoleOf = (row: DatabaseRow, shown: DatabaseRow | undefined): DatabaseRow => (shown?.role ? { ...row, role: shown.role } : row);

/** One row opened as a page, with what its cells need of its database. */
export interface RowData extends Pick<DatabaseData, "properties" | "role" | "people" | "related" | "rollupTargets" | "createIn" | "accessPropertyId" | "limits"> {
  row: DatabaseRow;
  links?: RowLinks;
  /** Left out when there are none, and where the row is known from a copy of its database alone. */
  webLinks?: WebLink[];
}
export const rowKey = (rowId: string) => ["database-row", rowId] as const;

export const rowQuery = (databaseId: string, rowId: string) =>
  queryOptions({
    ...busyRetry,
    queryKey: rowKey(rowId),
    // For lib/live.ts, which is told of changes by database.
    meta: { databaseId },
    queryFn: async ({ client }) => {
      const hold = observeQueuedPageAccess(rowId);
      try {
        const { data, fromOffline } = await apiWithSource<RowData>(`/databases/${databaseId}/rows/${rowId}`);
        if (!fromOffline && !atLeast(data.role, "editor")) hold();
        noteRead(rowKey(rowId));
        rereadPart(client, databaseId, rowId, client.getQueryData<RowData>(rowKey(rowId))?.row.values, data.row.values);
        return data;
      } catch (error) {
        if (isQueuedAccessRefusal(error)) hold();
        throw error;
      }
    },
  });

/** A row as an open (or recently open) table, board or other view of its database has it. */
export function rowFromDatabase(qc: QueryClient, databaseId: string, rowId: string): RowData | undefined {
  for (const [, data] of qc.getQueriesData<DatabaseData>({ queryKey: dbKey(databaseId) })) {
    const row = data?.rows.find((r) => r.id === rowId);
    if (!data || !row) continue;
    const { properties, people, related, rollupTargets, createIn, accessPropertyId, limits } = data;
    // As the server sends it with the row: only to its editor.
    const rights = atLeast(roleOfRow(data, row), "editor") ? { ...(createIn?.length && { createIn, accessPropertyId }), ...(limits && { limits }) } : {};
    return { row, properties, role: roleOfRow(data, row), people, related, rollupTargets, ...rights, ...linksFrom(data, row) };
  }
}

/** The links of a row as the server sends them with it, from a copy of its whole database. */
function linksFrom(data: DatabaseData, row: DatabaseRow): Pick<RowData, "links"> {
  const { properties, rows, role } = data;
  if (!properties.some(isLinkColumn)) return {};
  const ids = new Set(linkedIds(properties, row.values));
  const linked = ids.size ? rows.filter(({ id }) => ids.has(id)).map((r) => linkedRowOf(properties, r)) : [];
  return { links: { rows: linked, editable: atLeast(row.role ?? role, "editor") } };
}

/** Names a row that was just chosen for a cell, in every copy that shows the cell, until the server's answer does. */
export function nameChosen(qc: QueryClient, databaseId: string, rowId: string, target: string, chosen: FoundRow | LinkedRow) {
  const { id, title, icon, pageType } = chosen;
  const named = <T extends Pick<DatabaseData, "related">>(d: T): T =>
    d.related[id] ? d : { ...d, related: { ...d.related, [id]: { title, icon, pageType, databaseId: target } } };
  qc.setQueriesData<DatabaseData>({ queryKey: dbKey(databaseId) }, (d) => d && named(d));
  qc.setQueryData<RowData>(rowKey(rowId), (d) => {
    if (!d) return d;
    const missing = d.links && "done" in chosen && !d.links.rows.some((row) => row.id === id);
    return { ...named(d), ...(missing && { links: { ...d.links!, rows: [...d.links!.rows, chosen] } }) };
  });
}

/**
 * Server version of each database answer, by the object kept for it: a copy changed here is not in the map, so it is
 * asked again in full once.
 */
const versions = new WeakMap<object, string>();
/** Copies with a cell the server has saved since they were read: the browser's offline copy is older than these. */
const savedSince = new WeakSet<object>();

/** How a database is read and kept, for `useQuery` and `prefetchQuery`; with `owner`, as shown in that linked view. */
export const databaseQuery = (id: string, owner?: ShownAt | null) =>
  queryOptions({
    ...busyRetry,
    queryKey: linkedKey(id, owner) as readonly string[],
    queryFn: async ({ client, queryKey }) => {
      const current = client.getQueryData<DatabaseData>(queryKey);
      const res = await apiIfChanged<{ database: DatabaseData; presentation?: PresentationState }>(`/databases/${id}${linkedQuery(owner)}`, current && versions.get(current));
      // Unchanged: the same object, so nothing renders again (or the one changed here in the meantime).
      const kept = client.getQueryData<DatabaseData>(queryKey);
      if (!res.data) return kept ?? current!;
      if (res.data.presentation) keepPresentation(client, id, res.data.presentation);
      // Without network, a saved cell doesn't go back to what it was; rows no longer accessible are left out as ever.
      if (res.fromOffline && kept && savedSince.has(kept) && !kept.rows.some((row) => hasPageAccessLoss(row.id))) return kept;
      if (res.etag) versions.set(res.data.database, res.etag);
      // Something changed, here or in a database it links to: a new sprint is a column, one in the trash no longer is.
      if (kept && !res.fromOffline) void client.invalidateQueries({ queryKey: relatedGroupsKey(id) });
      noteRead(queryKey);
      return res.data.database;
    },
    // What is kept is the answer merged into the copy before it, another object: the version goes with it.
    structuralSharing: (before, answer) => {
      const kept = replaceEqualDeep(before, answer) as object;
      const version = versions.get(answer as object);
      if (version) versions.set(kept, version);
      return kept;
    },
    // Going back from a row read for a while shows its table at once.
    gcTime: 30 * 60_000,
  });

/** A database; with `owner`, as shown in that linked view (its own views). */
export function useDatabase(id: string, owner?: ShownAt | null) {
  const { pending, locked } = useOfflineQueue();
  const withEdits = useCellEdits(id);
  const polling = useChangePolling("database", 5000);
  return useQuery({
    ...databaseQuery(id, owner),
    // Cells on their way to the server, or changed offline, show their new value until the server has them.
    select:
      withEdits || pending || locked
        ? (data) => withQueuedChanges(withEdits ? { ...data, rows: withEdits.inOrder(data.rows.map((row) => withEdits.row(row, data.properties))) } : data)
        : undefined,
    enabled: !!id,
    // Picks up changes made by other people.
    ...polling,
    refetchInterval: ({ state }) => pollingAfter(polling.refetchInterval, state),
  });
}

/** Databases the user can link to with a relation. */
export function useDatabaseList() {
  return useQuery({ queryKey: ["databases"], queryFn: async () => (await api<{ databases: DatabaseSummary[] }>("/databases")).databases });
}

/** One cell, or several cells of a row that are changed together or not at all, and with them its place in the manual order (`values` may be empty then). */
type CellEdit = { rowId: string; pluginId?: string; place?: RowPlace } & ({ propId: string; value: CellInput; values?: undefined } | { values: Cells; propId?: undefined; value?: undefined });
type Cells = Record<string, CellInput>;
const cellsOf = (edit: CellEdit): Cells => edit.values ?? { [edit.propId]: edit.value };
/** Less what the edits wrote: of links that were added or removed one by one, only those that they name as well. */
const without = (cells: Cells, edits: CellEdit[]): Cells => {
  const left = { ...cells };
  for (const [propId, later] of edits.flatMap((edit) => Object.entries(cellsOf(edit)))) {
    const cell = left[propId];
    const rest = isLinkChange(cell) ? changeWithout(cell, later) : null;
    if (rest) left[propId] = rest;
    else delete left[propId];
  }
  return left;
};
type CellMutation = Mutation<RowResponse | null, Error, CellEdit>;

const cellEditKey = (databaseId: string) => ["database-cell", databaseId] as const;
/** The latest cell edits of a database, oldest first. */
const cellMutations = (qc: QueryClient, databaseId: string) =>
  qc.getMutationCache().findAll({ mutationKey: cellEditKey(databaseId) }) as unknown as CellMutation[];
/** Edits of the same row made after this one that the server answered before it. */
const answeredLater = (all: CellMutation[], edit: CellEdit) =>
  all
    .slice(all.findIndex((m) => m.state.variables === edit) + 1)
    .flatMap(({ state }) => (state.status === "success" && state.data && state.variables?.rowId === edit.rowId ? [state.variables] : []));

function withCells(row: DatabaseRow, cells: Cells, properties: DatabaseProperty[]): DatabaseRow {
  const title = properties.find((p) => p.type === "title" && p.id in cells);
  const values = { ...row.values };
  for (const [propId, cell] of Object.entries(cells)) values[propId] = writtenCell(values[propId], cell);
  return { ...row, title: title ? String(cells[title.id] ?? "") : row.title, values };
}

/**
 * Edits the server has not answered yet. They are laid over what is read, like the changes kept offline, so that no
 * answer from before them can bring an old value back, and a refused one leaves nothing to undo.
 */
export function pendingCells(qc: QueryClient, databaseId: string) {
  return pendingEdits(qc, databaseId).map(({ mutation }) => mutation);
}

/** With their cells and their place, without what an edit answered since has changed. */
function pendingEdits(qc: QueryClient, databaseId: string) {
  const all = cellMutations(qc, databaseId);
  return all.flatMap((mutation) => {
    const edit = mutation.state.status === "pending" && mutation.state.variables;
    if (!edit) return [];
    const later = answeredLater(all, edit);
    const cells = without(cellsOf(edit), later);
    const place = later.some((e) => e.place) ? undefined : edit.place;
    return place || Object.keys(cells).length ? [{ mutation, rowId: edit.rowId, cells, place }] : [];
  });
}

/** Puts the edits on their way to the server into a row, and rows into the order they make; null when there are none. */
export function useCellEdits(databaseId: string) {
  const qc = useQueryClient();
  const ids = useSyncExternalStore(qc.getMutationCache().subscribe, () =>
    pendingEdits(qc, databaseId)
      .map(({ mutation, cells, place }) => [mutation.mutationId, !!place, ...Object.entries(cells).map(([propId, cell]) => (isLinkChange(cell) ? propId + JSON.stringify(cell) : propId))].join(" "))
      .join(),
  );
  return useMemo(() => {
    if (!ids) return null;
    const edits = pendingEdits(qc, databaseId);
    return {
      row: (row: DatabaseRow, properties: DatabaseProperty[]) =>
        edits.reduce((shown, { rowId, cells }) => (rowId === row.id ? withCells(shown, cells, properties) : shown), row),
      inOrder: (rows: DatabaseRow[]) => edits.reduce((shown, { rowId, place }) => (place ? withRowPlaced(shown, rowId, place) : shown), rows),
    };
  }, [qc, databaseId, ids]);
}

/** Changes a cell, or several of a row and its place in one write, shown at once (`useCellEdits`) in every view of the database and on the row's page. */
export const cellMutation = (qc: QueryClient, id: string) =>
  mutationOptions({
    mutationKey: cellEditKey(id),
    // Kept for later when the server can't be reached.
    mutationFn: (edit: CellEdit) => sendOrQueue<RowResponse>(`/databases/${id}/rows/${edit.rowId}`, { values: cellsOf(edit), ...edit.place }, edit.pluginId, true),
    onMutate: (edit) => ({
      since: readMark(),
      // Edits of the same row on their way before this one.
      before: cellMutations(qc, id).filter(({ state }) => state.status === "pending" && state.variables !== edit && state.variables?.rowId === edit.rowId),
    }),
    onSuccess: (res, edit, { since, before }) => {
      if (!res) return;
      const { row, related, people, links } = res;
      const later = answeredLater(cellMutations(qc, id), edit);
      // Answered meanwhile, and not taken before this one by the server's clock: this answer may lack their cell; of two
      // edits of the same cell, nothing else tells which one it took last.
      const meanwhile = before.flatMap(({ state: { data, variables } }) =>
        data && data.row.updatedAt >= row.updatedAt ? Object.keys(cellsOf(variables!)).map((propId) => ({ propId, saved: data.row.values })) : [],
      );
      const cells = cellsOf(edit);
      const sameCell = meanwhile.some((e) => e.propId in cells);
      const place = later.some((e) => e.place) ? undefined : edit.place;
      const lacksOne = meanwhile.some(({ propId, saved }) => (!(propId in cells) || isLinkChange(cells[propId])) && replaceEqualDeep(saved[propId], row.values[propId]) !== saved[propId]);
      const shownIn = (key: QueryKey) => {
        const copy = qc.getQueryData<DatabaseData | RowData>(key);
        return copy && ("rows" in copy ? copy.rows.find((r) => r.id === row.id) : copy.row);
      };
      /**
       * What a copy shows may be newer than this answer. Not when it was read before the server took this edit: most reads
       * are for a change to another row, and reading again after each would go on for as long as one keeps editing.
       */
      const newer = (key: QueryKey, r = shownIn(key)) =>
        later.length > 0 || lacksOne || (readSince(key, since) && (!r || (r.updatedAt >= row.updatedAt && replaceEqualDeep(r, withRoleOf(row, r)) !== r)));
      // The same objects when the answer names nobody and nothing new: every cell on screen is given them.
      const merge = <T extends Pick<DatabaseData, "related" | "people">>(d: T) => ({
        ...d,
        related: replaceEqualDeep(d.related, { ...d.related, ...related }),
        people: replaceEqualDeep(d.people, { ...d.people, ...people }),
      });
      // An answer that may be older than what is shown only brings its own cells, those still current.
      const own = without(cells, later);
      const updated = (key: QueryKey, r: DatabaseRow, properties: DatabaseProperty[]) =>
        !newer(key, r) ? withRoleOf(row, r) : Object.keys(own).length ? withCells(r, own, properties) : r;

      // What may be newer than this answer is read again after the update. So is what is being read: a read sent before
      // this answer may still bring the old value.
      const shows = ({ queryKey: [kind, of] }: Query) => (kind === "database" && of === id) || (kind === "database-row" && of === row.id);
      const again = new Set(
        qc.getQueryCache().findAll({ predicate: (q) => shows(q) && (q.state.fetchStatus === "fetching" || sameCell || newer(q.queryKey) || (!!place && q.queryKey[0] === "database" && readSince(q.queryKey, since))) }),
      );
      void qc.cancelQueries({ predicate: (q) => again.has(q) });
      for (const { queryKey } of qc.getQueryCache().findAll({ queryKey: dbKey(id) })) {
        const kept = qc.setQueryData<DatabaseData>(
          queryKey,
          (d) => {
            const rows = d?.rows.map((r) => (r.id === row.id ? updated(queryKey, r, d.properties) : r));
            // Without its place, the row would go back to the old one until the copy is read again.
            return d && { ...merge(d), rows: place ? withRowPlaced(rows!, row.id, place) : rows! };
          },
        );
        if (kept) savedSince.add(kept);
      }
      const older = newer(rowKey(row.id));
      qc.setQueryData<RowData>(
        rowKey(row.id),
        (d) => d && { ...merge(d), ...(links && !older && { links }), row: updated(rowKey(row.id), d.row, d.properties) },
      );

      // Which columns and options somebody with a part of the database gets, and how they are arranged, depends on the row's cells.
      if (isPart(qc, id, row.id)) {
        void qc.invalidateQueries({ queryKey: rowKey(row.id) });
        void qc.invalidateQueries({ queryKey: presentationKey(id) });
      }
      for (const [queryKey, copy] of qc.getQueriesData<DatabaseData>({ queryKey: dbKey(id) })) if (copy?.partial) void qc.invalidateQueries({ queryKey, exact: true });

      const known = qc.getQueryData<RowData>(rowKey(row.id)) ?? rowFromDatabase(qc, id, row.id);
      const touchesOtherRows = !!known?.properties.some((p) => p.id in cells && ((p.type === "relation" && p.config.databaseId === id) || p.type === "date"));
      const changed = known?.properties.filter((p) => p.id in cells);
      // Another row of this database, open beside this one, may show this one among its links.
      const shownInLinks = touchesOtherRows || !changed || changed.some(({ type }) => ["title", "status", "checkbox"].includes(type));
      // Other databases may show this row through relations and rollups; in this one, a relation to itself (sub-items,
      // dependencies) changes the other side, and moving a date can move the rows waiting on it.
      void qc.invalidateQueries({
        predicate: (q) =>
          again.has(q) ||
          (q.queryKey[0] === "database" && (q.queryKey[1] !== id || touchesOtherRows)) ||
          (shownInLinks && q.queryKey[0] === "database-row" && q.queryKey[1] !== row.id && q.meta?.databaseId === id),
      });
    },
    onError: (err, { rowId }) => {
      toastError(err);
      void qc.invalidateQueries({ queryKey: dbKey(id) });
      void qc.invalidateQueries({ queryKey: rowKey(rowId) });
    },
  });

/** The settings of a column as they are sent: null takes away what an option is offered for, and absent leaves it as it is. */
export type ChangedConfig = Omit<PropertyConfig, "options"> & { options?: OptionInput[] };
const settled = ({ options, ...config }: ChangedConfig): PropertyConfig => ({
  ...config,
  ...(options && { options: options.map(({ when, ...option }) => ({ ...option, ...(when && { when }) })) }),
});

/** New settings of a column. With options come those they were made from: the server deletes no other that is missing. */
export const changeOf = (prop: DatabaseProperty, config: ChangedConfig) => ({
  config,
  ...(config.options && { optionsBefore: (prop.config.options ?? []).map(({ id, when }): OptionBefore => ({ id, ...(when && { when }) })) }),
});

/** Views on their way to being stored for the first time, by where they are shown. */
const beingStored = new Map<string, Promise<string>>();

/** A row somebody has just made, who is an editor of some projects only: of this row too, which the answer to it doesn't say. */
const asMaker = ({ role }: DatabaseData, row: DatabaseRow): DatabaseRow => (atLeast(role, "editor") ? row : { ...row, role: "editor" });

/** Mutations of a database, with the local copy updated right away. */
export function useDatabaseActions(id: string, owner?: ShownAt | null) {
  const qc = useQueryClient();
  const key = linkedKey(id, owner);
  const patch = (fn: (d: DatabaseData) => DatabaseData) => qc.setQueryData<DatabaseData>(key, (d) => (d ? fn(d) : d));
  // Every copy of the database: the page itself and its linked views.
  const refresh = () => qc.invalidateQueries({ queryKey: dbKey(id) });
  /**
   * Adds the row, column or view an answer brings. A read that arrived since the change was sent (`since`) may have it
   * already, and newer; if it has not, it may be gone again, so the database is read once more. So it is when a read is
   * under way: one sent before the change would take the item off the screen until the next.
   */
  const add = (since: number, list: "rows" | "properties" | "views", itemId: string, fn: (d: DatabaseData) => DatabaseData) => {
    const read = readSince(key, since);
    if (read && qc.getQueryData<DatabaseData>(key)?.[list].some((item) => item.id === itemId)) return;
    const reading = qc.isFetching({ queryKey: key, exact: true }) > 0;
    patch(fn);
    if (read || reading) void refresh();
  };

  const updateCell = useMutation(cellMutation(qc, id));

  const addRow = useMutation({
    mutationFn: (values: Partial<NewRowValues> = {}) => createRow(id, values),
    onMutate: readMark,
    onSuccess: ({ row, related, people }, _values, since) => {
      add(since, "rows", row.id, (d) => ({ ...d, related: { ...d.related, ...related }, people: { ...d.people, ...people }, rows: [...d.rows, asMaker(d, row)] }));
      void qc.invalidateQueries(groupedByRowsOf(id));
    },
  });

  const deleteRows = useMutation({
    mutationFn: (ids: string[]) => api(`/databases/${id}/rows/delete`, { method: "POST", body: { ids } }),
    onMutate: (ids) => patch((d) => ({ ...d, rows: d.rows.filter((r) => !ids.includes(r.id)) })),
    onSettled: () => Promise.all([refresh(), qc.invalidateQueries(groupedByRowsOf(id)), qc.invalidateQueries({ queryKey: ["trash"] })]),
  });

  /** A new row right after another one (null: first). */
  const insertRow = useMutation({
    mutationFn: ({ values = {}, links, after, pageType }: Partial<NewRowValues> & { after: string | null }) =>
      api<RowResponse>(`/databases/${id}/rows`, { method: "POST", body: { values, links, after, ...jsonRowType(pageType) } }),
    onMutate: readMark,
    onSuccess: ({ row, related, people }, { after }, since) => {
      add(since, "rows", row.id, (d) => {
        const rows = d.rows.filter((r) => r.id !== row.id);
        rows.splice(after === null ? 0 : rows.findIndex((r) => r.id === after) + 1, 0, asMaker(d, row));
        return { ...d, related: { ...d.related, ...related }, people: { ...d.people, ...people }, rows };
      });
      void qc.invalidateQueries(groupedByRowsOf(id));
    },
    onError: toastError,
  });

  /** Copies a row right after it. */
  const duplicateRow = useMutation({
    mutationFn: (rowId: string) => api<RowResponse>(`/databases/${id}/rows/${rowId}/duplicate`, { method: "POST", body: {} }),
    onMutate: readMark,
    onSuccess: ({ row, related, people }, rowId, since) => {
      add(since, "rows", row.id, (d) => {
        const rows = [...d.rows];
        rows.splice(rows.findIndex((r) => r.id === rowId) + 1, 0, asMaker(d, row));
        return { ...d, related: { ...d.related, ...related }, people: { ...d.people, ...people }, rows };
      });
      // Two-way relations show the copy in other databases.
      void qc.invalidateQueries(groupedByRowsOf(id));
      return qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === "database" });
    },
    onError: toastError,
  });

  /** A row's icon is its page's icon. */
  const setRowIcon = useMutation({
    mutationFn: ({ rowId, icon }: { rowId: string; icon: string | null }) => api(`/pages/${rowId}`, { method: "PATCH", body: { icon } }),
    onMutate: ({ rowId, icon }) => patch((d) => ({ ...d, rows: d.rows.map((r) => (r.id === rowId ? { ...r, icon } : r)) })),
    onSettled: refresh,
    onError: toastError,
  });

  const addProperty = useMutation({
    mutationFn: (p: { name: string; type: PropertyType; config?: PropertyConfig; twoWay?: boolean }) =>
      api<{ property: DatabaseProperty }>(`/databases/${id}/properties`, { method: "POST", body: { config: {}, ...p } }),
    onMutate: readMark,
    onSuccess: ({ property }, _sent, since) => {
      add(since, "properties", property.id, (d) => ({ ...d, properties: [...d.properties, property] }));
      // Rollups are computed by the server; a two-way relation adds a column elsewhere.
      if (property.type === "rollup" || property.type === "relation") return qc.invalidateQueries({ queryKey: ["database"] });
    },
    onError: toastError,
  });

  const updateProperty = useMutation({
    mutationFn: ({ propId, ...body }: { propId: string; name?: string; type?: PropertyType; config?: ChangedConfig; optionsBefore?: OptionBefore[]; position?: number }) =>
      api<{ property: DatabaseProperty }>(`/databases/${id}/properties/${propId}`, { method: "PATCH", body }),
    onMutate: ({ propId, name, config }) =>
      patch((d) => ({
        ...d,
        properties: d.properties.map((p) => (p.id === propId ? { ...p, ...(name ? { name } : {}), ...(config ? { config: settled(config) } : {}) } : p)),
      })),
    // Type changes convert values on the server: reload everything.
    onSettled: refresh,
    onError: toastError,
  });

  /** What a column means and "one entry only". The caller shows what is refused: rows with several entries need an answer. */
  const setMeaning = useMutation({
    mutationFn: ({ propId, ...body }: { propId: string } & SetPropertyMeaning) =>
      api<{ property: DatabaseProperty }>(`/databases/${id}/properties/${propId}/meaning`, { method: "PUT", body }),
    onSuccess: ({ property }) => patch((d) => ({ ...d, properties: d.properties.map((p) => (p.id === property.id ? property : p)) })),
    // Cells were cut down to one entry, and the other side of their links with them; numbers per project mark the column of the keys.
    onSettled: (_res, _err, { keep, numberBy }) => (keep || numberBy !== undefined ? qc.invalidateQueries({ queryKey: ["database"] }) : refresh()),
  });

  const deleteProperty = useMutation({
    mutationFn: (propId: string) => api(`/databases/${id}/properties/${propId}`, { method: "DELETE" }),
    onMutate: (propId) => patch((d) => ({ ...d, properties: d.properties.filter((p) => p.id !== propId) })),
    onSettled: refresh,
  });

  /**
   * Stores the view that is shown where none is stored yet, as it is shown, and gives its id. A change made meanwhile is one of
   * the same view. Null: the views there are stored.
   */
  const storeShown = (): Promise<string> | null => {
    const shown = qc.getQueryData<DatabaseData>(key)?.views.find((view) => view.id === UNSAVED_VIEW);
    const at = JSON.stringify(key);
    if (!shown || !owner) return beingStored.get(at) ?? null;
    const { type, config, name } = shown;
    const stored =
      beingStored.get(at) ??
      api<{ view: DatabaseViewInfo }>(`/databases/${id}/views`, { method: "POST", body: { name: name || viewTypeLabel(type), type, config, owner } })
        .then(({ view }) => {
          patch((d) => ({ ...d, views: d.views.map((v) => (v.id === UNSAVED_VIEW ? { ...v, id: view.id, name: v.name || view.name } : v)) }));
          return view.id;
        })
        .finally(() => beingStored.delete(at));
    beingStored.set(at, stored);
    return stored;
  };

  const updateView = useMutation({
    mutationFn: async ({ viewId, ...body }: { viewId: string; config?: ViewConfig; name?: string; type?: ViewType }) => {
      // The first change stores it with that change.
      const first = viewId === UNSAVED_VIEW && !beingStored.has(JSON.stringify(key));
      const stored = viewId === UNSAVED_VIEW ? await storeShown() : viewId;
      return first ? undefined : api(`/databases/${id}/views/${stored}`, { method: "PATCH", body });
    },
    onMutate: ({ viewId, ...changes }) => patch((d) => ({ ...d, views: d.views.map((v) => (v.id === viewId ? { ...v, ...changes } : v)) })),
    // Which related rows are groups is asked of the server by the view: it may have been asked before this arrived.
    onSuccess: (_res, { config }) => config && qc.invalidateQueries({ queryKey: relatedGroupsKey(id) }),
    onError: (err) => {
      toastError(err);
      return refresh();
    },
  });

  const createView = useMutation({
    mutationFn: async (body: { name: string; type: ViewType; duplicateOf?: string }) => {
      // The one on screen stays beside the new one.
      const shown = await storeShown();
      const from = body.duplicateOf === UNSAVED_VIEW && shown ? { ...body, duplicateOf: shown } : body;
      return api<{ view: DatabaseViewInfo }>(`/databases/${id}/views`, { method: "POST", body: owner ? { ...from, owner } : from });
    },
    onMutate: readMark,
    onSuccess: ({ view }, _sent, since) => add(since, "views", view.id, (d) => ({ ...d, views: [...d.views, view] })),
    onError: toastError,
  });

  const deleteView = useMutation({
    mutationFn: (viewId: string) => api(`/databases/${id}/views/${viewId}`, { method: "DELETE" }),
    onMutate: (viewId) => patch((d) => ({ ...d, views: d.views.filter((v) => v.id !== viewId) })),
    onSettled: refresh,
  });

  /** Switches kinds of links on or off (their columns are added or removed). */
  const setStructure = useMutation({
    mutationFn: (body: Omit<SetStructure, "adopt">) => api(`/databases/${id}/structure`, { method: "PUT", body }),
    onSettled: refresh,
    onError: toastError,
  });

  /** Makes a column that is there a kind of link. The caller shows what is refused: rows whose links don't fit. */
  const adoptLinks = useMutation({
    mutationFn: (adopt: NonNullable<SetStructure["adopt"]>) => api(`/databases/${id}/structure`, { method: "PUT", body: { adopt } }),
    onSettled: refresh,
  });

  return { setStructure, adoptLinks, updateCell, addRow, insertRow, duplicateRow, setRowIcon, deleteRows, addProperty, updateProperty, setMeaning, deleteProperty, updateView, createView, deleteView, refresh };
}

const VIEW_KEY = "nibloft-view-";

/** The view last shown for a database in this browser, if any. */
export function rememberedView(databaseId: string): string | null {
  try {
    return localStorage.getItem(VIEW_KEY + databaseId);
  } catch {
    return null;
  }
}

/** The query parameter of a page's address that names the view to show (a favorite view's link). */
export const VIEW_PARAM = "view";

/**
 * The view shown for a database: the one the address names, else the one remembered by this browser. `ofAddress`: the
 * database is the page of the address itself, where a name that is none of its views shows the first view, whatever was
 * remembered: nothing tells a view of another database, or one that somebody can't open, from one that never was.
 */
export function useActiveView(databaseId: string, views: DatabaseViewInfo[], linkId?: string, ofAddress = false) {
  const storageKey = VIEW_KEY + databaseId + (linkId ? `-${linkId}` : "");
  const [picked, setPicked] = useState<string | null>(() => {
    try {
      return localStorage.getItem(storageKey);
    } catch {
      return null;
    }
  });
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const asked = params.get(VIEW_PARAM);
  const named = asked ? views.find((v) => v.id === asked) : undefined;
  const view = named ?? (asked && ofAddress ? views[0] : (views.find((v) => v.id === picked) ?? views[0]));
  const remember = (viewId: string) => {
    setPicked(viewId);
    try {
      localStorage.setItem(storageKey, viewId);
    } catch {
      // Private browsing: the choice just isn't remembered.
    }
  };
  const namedId = named?.id;
  useEffect(() => {
    if (namedId) remember(namedId);
    // Once for each view the address names.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [namedId, storageKey]);
  const select = (viewId: string) => {
    remember(viewId);
    // The address no longer says what is shown. One that names a view of another table on the page is that table's.
    if (!asked || !(named || ofAddress)) return;
    setParams(
      (now) => {
        const next = new URLSearchParams(now);
        next.delete(VIEW_PARAM);
        return next;
      },
      { replace: true, state },
    );
  };
  return [view, select, namedId] as const;
}
