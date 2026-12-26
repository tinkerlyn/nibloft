import { useMemo, useState, useSyncExternalStore } from "react";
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
} from "@tanstack/react-query";
import type {
  CellValue,
  DatabaseData,
  DatabaseProperty,
  DatabaseRow,
  DatabaseSummary,
  NewRowValues,
  PropertyConfig,
  PropertyType,
  RelatedRow,
  ViewConfig,
  ViewType,
  DatabaseViewInfo,
  ViewOwner,
} from "@nibloft/shared";
import { atLeast } from "@nibloft/shared";
import { api, apiIfChanged, apiWithSource, createRow, jsonRowType } from "../lib/api";
import { isQueuedAccessRefusal, observeQueuedPageAccess, sendOrQueue, useOfflineQueue, withQueuedChanges } from "../lib/offline";
import { hasPageAccessLoss } from "../lib/offline-authorization";

export const dbKey = (id: string) => ["database", id] as const;
/** A linked view's copy: the same database with that block's views (refreshed along with the database's key). */
const linkedKey = (id: string, owner?: ViewOwner | null) => (owner ? (["database", id, owner.pageId, owner.blockId] as const) : dbKey(id));
const linkedQuery = (owner?: ViewOwner | null) => (owner ? `?${new URLSearchParams({ page: owner.pageId, block: owner.blockId })}` : "");

interface RowResponse {
  row: DatabaseRow;
  related: Record<string, RelatedRow>;
  /** Names of the people in the row's cells. */
  people: Record<string, string>;
}

/** One row opened as a page, with what its cells need of its database. */
export interface RowData extends Pick<DatabaseData, "properties" | "role" | "people" | "related" | "rollupTargets"> {
  row: DatabaseRow;
}
export const rowKey = (rowId: string) => ["database-row", rowId] as const;

export const rowQuery = (databaseId: string, rowId: string) =>
  queryOptions({
    queryKey: rowKey(rowId),
    queryFn: async () => {
      const hold = observeQueuedPageAccess(rowId);
      try {
        const { data, fromOffline } = await apiWithSource<RowData>(`/databases/${databaseId}/rows/${rowId}`);
        if (!fromOffline && !atLeast(data.role, "editor")) hold();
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
    const { properties, role, people, related, rollupTargets } = data;
    return { row, properties, role, people, related, rollupTargets };
  }
}

/**
 * Server version of each database answer, by the object kept for it: a copy changed here is not in the map, so it is
 * asked again in full once.
 */
const versions = new WeakMap<object, string>();
/** Copies with a cell the server has saved since they were read: the browser's offline copy is older than these. */
const savedSince = new WeakSet<object>();

/** How a database is read and kept, for `useQuery` and `prefetchQuery`; with `owner`, as shown in that linked view. */
export const databaseQuery = (id: string, owner?: ViewOwner | null) =>
  queryOptions({
    queryKey: linkedKey(id, owner) as readonly string[],
    queryFn: async ({ client, queryKey }) => {
      const current = client.getQueryData<DatabaseData>(queryKey);
      const res = await apiIfChanged<{ database: DatabaseData }>(`/databases/${id}${linkedQuery(owner)}`, current && versions.get(current));
      // Unchanged: the same object, so nothing renders again (or the one changed here in the meantime).
      const kept = client.getQueryData<DatabaseData>(queryKey);
      if (!res.data) return kept ?? current!;
      // Without network, a saved cell doesn't go back to what it was; rows no longer accessible are left out as ever.
      if (res.fromOffline && kept && savedSince.has(kept) && !kept.rows.some((row) => hasPageAccessLoss(row.id))) return kept;
      if (res.etag) versions.set(res.data.database, res.etag);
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
export function useDatabase(id: string, owner?: ViewOwner | null) {
  const { pending, locked } = useOfflineQueue();
  const withEdits = useCellEdits(id);
  return useQuery({
    ...databaseQuery(id, owner),
    // Cells on their way to the server, or changed offline, show their new value until the server has them.
    select:
      withEdits || pending || locked
        ? (data) => withQueuedChanges(withEdits ? { ...data, rows: data.rows.map((row) => withEdits(row, data.properties)) } : data)
        : undefined,
    enabled: !!id,
    // Picks up changes made by other people.
    refetchInterval: () => (document.visibilityState === "visible" ? 5000 : false),
  });
}

/** Databases the user can link to with a relation. */
export function useDatabaseList() {
  return useQuery({ queryKey: ["databases"], queryFn: async () => (await api<{ databases: DatabaseSummary[] }>("/databases")).databases });
}

interface CellEdit {
  rowId: string;
  propId: string;
  value: CellValue;
  pluginId?: string;
}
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

function withCell(row: DatabaseRow, { propId, value }: CellEdit, properties: DatabaseProperty[]): DatabaseRow {
  const title = properties.find((p) => p.id === propId)?.type === "title" ? String(value ?? "") : row.title;
  return { ...row, title, values: { ...row.values, [propId]: value } };
}

/**
 * Edits the server has not answered yet. They are laid over what is read, like the changes kept offline, so that no
 * answer from before them can bring an old value back, and a refused one leaves nothing to undo.
 */
export function pendingCells(qc: QueryClient, databaseId: string) {
  const all = cellMutations(qc, databaseId);
  return all.filter(({ state }) => {
    const edit = state.status === "pending" && state.variables;
    return edit && !answeredLater(all, edit).some((later) => later.propId === edit.propId);
  });
}

/** Puts the edits on their way to the server into a row; null when there are none. */
export function useCellEdits(databaseId: string) {
  const qc = useQueryClient();
  const ids = useSyncExternalStore(qc.getMutationCache().subscribe, () =>
    pendingCells(qc, databaseId)
      .map((m) => m.mutationId)
      .join(),
  );
  return useMemo(() => {
    if (!ids) return null;
    const edits = pendingCells(qc, databaseId).map((m) => m.state.variables!);
    return (row: DatabaseRow, properties: DatabaseProperty[]) =>
      edits.reduce((shown, edit) => (edit.rowId === row.id ? withCell(shown, edit, properties) : shown), row);
  }, [qc, databaseId, ids]);
}

/** Changes a cell, shown at once (`useCellEdits`) in every view of the database and on the row's page. */
export const cellMutation = (qc: QueryClient, id: string) =>
  mutationOptions({
    mutationKey: cellEditKey(id),
    // Kept for later when the server can't be reached.
    mutationFn: ({ rowId, propId, value, pluginId }: CellEdit) =>
      sendOrQueue<RowResponse>(`/databases/${id}/rows/${rowId}`, { values: { [propId]: value } }, pluginId),
    onSuccess: (res, edit) => {
      if (!res) return;
      const { row, related, people } = res;
      const later = answeredLater(cellMutations(qc, id), edit);
      const merge = <T extends Pick<DatabaseData, "related" | "people">>(d: T) => ({
        ...d,
        related: { ...d.related, ...related },
        people: { ...d.people, ...people },
      });
      // The answers can come in another order than the edits: an older one only brings its own cell, if still current.
      const updated = (r: DatabaseRow, properties: DatabaseProperty[]) =>
        !later.length ? row : later.some((e) => e.propId === edit.propId) ? r : withCell(r, edit, properties);

      // A read sent before this answer may still bring the old value: it starts again after the update.
      const shows = ({ queryKey: [kind, of] }: Query) => (kind === "database" && of === id) || (kind === "database-row" && of === row.id);
      const reading = new Set(qc.getQueryCache().findAll({ predicate: shows, fetchStatus: "fetching" }));
      void qc.cancelQueries({ predicate: (q) => reading.has(q) });
      qc.setQueriesData<DatabaseData>(
        { queryKey: dbKey(id) },
        (d) => d && { ...merge(d), rows: d.rows.map((r) => (r.id === row.id ? updated(r, d.properties) : r)) },
      );
      for (const [, d] of qc.getQueriesData<DatabaseData>({ queryKey: dbKey(id) })) if (d) savedSince.add(d);
      qc.setQueryData<RowData>(rowKey(row.id), (d) => d && { ...merge(d), row: updated(d.row, d.properties) });

      const known = qc.getQueryData<RowData>(rowKey(row.id)) ?? rowFromDatabase(qc, id, row.id);
      const prop = known?.properties.find((p) => p.id === edit.propId);
      const touchesOtherRows = (prop?.type === "relation" && prop.config.databaseId === id) || prop?.type === "date";
      // Other databases may show this row through relations and rollups; in this one, a relation to itself (sub-items,
      // dependencies) changes the other side, and moving a date can move the rows waiting on it. After answers in another
      // order than the edits, what the server computes from both (formulas, rollups) is read again.
      const again = (q: Query) => reading.has(q) || (later.length > 0 && shows(q));
      void qc.invalidateQueries({ predicate: (q) => again(q) || (q.queryKey[0] === "database" && (q.queryKey[1] !== id || touchesOtherRows)) });
    },
    onError: (err, { rowId }) => {
      alert(err instanceof Error ? err.message : String(err));
      void qc.invalidateQueries({ queryKey: dbKey(id) });
      void qc.invalidateQueries({ queryKey: rowKey(rowId) });
    },
  });

/** Mutations of a database, with the local copy updated right away. */
export function useDatabaseActions(id: string, owner?: ViewOwner | null) {
  const qc = useQueryClient();
  const key = linkedKey(id, owner);
  const patch = (fn: (d: DatabaseData) => DatabaseData) => qc.setQueryData<DatabaseData>(key, (d) => (d ? fn(d) : d));
  // Every copy of the database: the page itself and its linked views.
  const refresh = () => qc.invalidateQueries({ queryKey: dbKey(id) });

  const updateCell = useMutation(cellMutation(qc, id));

  const addRow = useMutation({
    mutationFn: (values: Partial<NewRowValues> = {}) => createRow(id, values),
    onSuccess: ({ row, related, people }) =>
      patch((d) => ({ ...d, related: { ...d.related, ...related }, people: { ...d.people, ...people }, rows: [...d.rows, row] })),
  });

  const deleteRows = useMutation({
    mutationFn: (ids: string[]) => api(`/databases/${id}/rows/delete`, { method: "POST", body: { ids } }),
    onMutate: (ids) => patch((d) => ({ ...d, rows: d.rows.filter((r) => !ids.includes(r.id)) })),
    onSettled: () => Promise.all([refresh(), qc.invalidateQueries({ queryKey: ["trash"] })]),
  });

  /** A new row right after another one (null: first). */
  const insertRow = useMutation({
    mutationFn: ({ values = {}, links, after, pageType }: Partial<NewRowValues> & { after: string | null }) =>
      api<RowResponse>(`/databases/${id}/rows`, { method: "POST", body: { values, links, after, ...jsonRowType(pageType) } }),
    onSuccess: ({ row, related, people }, { after }) =>
      patch((d) => {
        const rows = d.rows.filter((r) => r.id !== row.id);
        rows.splice(after === null ? 0 : rows.findIndex((r) => r.id === after) + 1, 0, row);
        return { ...d, related: { ...d.related, ...related }, people: { ...d.people, ...people }, rows };
      }),
    onError: (err) => alert(err instanceof Error ? err.message : String(err)),
  });

  /** Copies a row right after it. */
  const duplicateRow = useMutation({
    mutationFn: (rowId: string) => api<RowResponse>(`/databases/${id}/rows/${rowId}/duplicate`, { method: "POST", body: {} }),
    onSuccess: ({ row, related, people }, rowId) => {
      patch((d) => {
        const rows = [...d.rows];
        rows.splice(rows.findIndex((r) => r.id === rowId) + 1, 0, row);
        return { ...d, related: { ...d.related, ...related }, people: { ...d.people, ...people }, rows };
      });
      // Two-way relations show the copy in other databases.
      return qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === "database" });
    },
    onError: (err) => alert(err instanceof Error ? err.message : String(err)),
  });

  /** Moves a row right after another one (null: first), in the manual order. */
  const moveRow = useMutation({
    mutationFn: ({ rowId, after }: { rowId: string; after: string | null }) => api(`/databases/${id}/rows/${rowId}/move`, { method: "POST", body: { after } }),
    onMutate: ({ rowId, after }) =>
      patch((d) => {
        const row = d.rows.find((r) => r.id === rowId);
        if (!row) return d;
        const rows = d.rows.filter((r) => r.id !== rowId);
        rows.splice(after === null ? 0 : rows.findIndex((r) => r.id === after) + 1, 0, row);
        return { ...d, rows };
      }),
    onError: (err) => {
      alert(err instanceof Error ? err.message : String(err));
      return refresh();
    },
  });

  /** A row's icon is its page's icon. */
  const setRowIcon = useMutation({
    mutationFn: ({ rowId, icon }: { rowId: string; icon: string | null }) => api(`/pages/${rowId}`, { method: "PATCH", body: { icon } }),
    onMutate: ({ rowId, icon }) => patch((d) => ({ ...d, rows: d.rows.map((r) => (r.id === rowId ? { ...r, icon } : r)) })),
    onSettled: refresh,
    onError: (err) => alert(err instanceof Error ? err.message : String(err)),
  });

  const addProperty = useMutation({
    mutationFn: (p: { name: string; type: PropertyType; config?: PropertyConfig; twoWay?: boolean }) =>
      api<{ property: DatabaseProperty }>(`/databases/${id}/properties`, { method: "POST", body: { config: {}, ...p } }),
    onSuccess: ({ property }) => {
      patch((d) => ({ ...d, properties: [...d.properties, property] }));
      // Rollups are computed by the server; a two-way relation adds a column elsewhere.
      if (property.type === "rollup" || property.type === "relation") return qc.invalidateQueries({ queryKey: ["database"] });
    },
    onError: (err) => alert(err instanceof Error ? err.message : String(err)),
  });

  const updateProperty = useMutation({
    mutationFn: ({ propId, ...body }: { propId: string; name?: string; type?: PropertyType; config?: PropertyConfig; position?: number }) =>
      api<{ property: DatabaseProperty }>(`/databases/${id}/properties/${propId}`, { method: "PATCH", body }),
    onMutate: ({ propId, name, config }) =>
      patch((d) => ({ ...d, properties: d.properties.map((p) => (p.id === propId ? { ...p, ...(name ? { name } : {}), ...(config ? { config } : {}) } : p)) })),
    // Type changes convert values on the server: reload everything.
    onSettled: refresh,
    onError: (err) => alert(err instanceof Error ? err.message : String(err)),
  });

  const deleteProperty = useMutation({
    mutationFn: (propId: string) => api(`/databases/${id}/properties/${propId}`, { method: "DELETE" }),
    onMutate: (propId) => patch((d) => ({ ...d, properties: d.properties.filter((p) => p.id !== propId) })),
    onSettled: refresh,
  });

  const updateView = useMutation({
    mutationFn: ({ viewId, ...body }: { viewId: string; config?: ViewConfig; name?: string; type?: ViewType }) =>
      api(`/databases/${id}/views/${viewId}`, { method: "PATCH", body }),
    onMutate: ({ viewId, ...changes }) => patch((d) => ({ ...d, views: d.views.map((v) => (v.id === viewId ? { ...v, ...changes } : v)) })),
    onError: (err) => {
      alert(err instanceof Error ? err.message : String(err));
      return refresh();
    },
  });

  const createView = useMutation({
    mutationFn: (body: { name: string; type: ViewType; duplicateOf?: string }) => api<{ view: DatabaseViewInfo }>(`/databases/${id}/views`, { method: "POST", body: owner ? { ...body, owner } : body }),
    onSuccess: ({ view }) => patch((d) => ({ ...d, views: [...d.views, view] })),
    onError: (err) => alert(err instanceof Error ? err.message : String(err)),
  });

  const deleteView = useMutation({
    mutationFn: (viewId: string) => api(`/databases/${id}/views/${viewId}`, { method: "DELETE" }),
    onMutate: (viewId) => patch((d) => ({ ...d, views: d.views.filter((v) => v.id !== viewId) })),
    onSettled: refresh,
  });

  /** Turns sub-items or dependencies on or off (their two columns are added or removed). */
  const setStructure = useMutation({
    mutationFn: (body: { subItems?: boolean; dependencies?: boolean }) => api(`/databases/${id}/structure`, { method: "PUT", body }),
    onSettled: refresh,
    onError: (err) => alert(err instanceof Error ? err.message : String(err)),
  });

  return { setStructure, updateCell, addRow, insertRow, duplicateRow, moveRow, setRowIcon, deleteRows, addProperty, updateProperty, deleteProperty, updateView, createView, deleteView, refresh };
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

/** The view shown for a database, remembered per browser. */
export function useActiveView(databaseId: string, views: DatabaseViewInfo[], linkId?: string) {
  const storageKey = VIEW_KEY + databaseId + (linkId ? `-${linkId}` : "");
  const [picked, setPicked] = useState<string | null>(() => {
    try {
      return localStorage.getItem(storageKey);
    } catch {
      return null;
    }
  });
  const view = views.find((v) => v.id === picked) ?? views[0];
  const select = (viewId: string) => {
    setPicked(viewId);
    try {
      localStorage.setItem(storageKey, viewId);
    } catch {
      // Private browsing: the choice just isn't remembered.
    }
  };
  return [view, select] as const;
}
