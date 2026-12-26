import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  atLeast,
  cellHasValue,
  dependencyProps,
  subItemProps,
  type DatabaseData,
  type DatabaseProperty,
  type PropertiesView,
  type SelectOption,
} from "@nibloft/shared";
import { api, apiWithSource } from "../lib/api";
import { isQueuedAccessRefusal, isQueuedPageHeld, observeQueuedPageAccess, useOfflineQueue, withQueuedRow } from "../lib/offline";
import { Cell } from "./Cell";
import { cellMutation, dbKey, rowFromDatabase, rowKey, useCellEdits, type RowData } from "./hooks";
import { PropertyIcon } from "./icons";
import { newOption } from "./OptionPicker";
import { t } from "@nibloft/shared";
import { RowStructure } from "./subItems";
import { DatabasePluginWorkspace, usePluginResourceWorkspace } from "../plugins/resourceScope";

/**
 * Name of a property in the list of an opened row. A long name goes on a second line, and past that the whole name
 * shows on hover.
 */
export function PropertyLabel({ prop }: { prop: DatabaseProperty }) {
  return (
    <div title={prop.name} className="flex w-32 shrink-0 items-start gap-1.5 py-1.5 text-neutral-500 sm:w-40">
      <span className="mt-[3px] flex">
        <PropertyIcon type={prop.type} size={14} />
      </span>
      <span className="line-clamp-2 min-w-0 break-words">{prop.name}</span>
    </div>
  );
}

/**
 * Property list shown above the content of a database row opened as a page. `view` (chosen per row in its page menu)
 * shows them all, only those with a value, or none.
 */
export function RowProperties({
  databaseId,
  rowId,
  locked = false,
  view = "all",
}: {
  databaseId: string;
  rowId: string;
  locked?: boolean;
  view?: PropertiesView;
}) {
  const qc = useQueryClient();
  const workspaceId = usePluginResourceWorkspace(databaseId, true);
  const key = rowKey(rowId);
  const { pending } = useOfflineQueue();
  const withEdits = useCellEdits(databaseId);
  const q = useQuery({
    queryKey: key,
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
    // Opened from a view of its database: what that view has shows until the answer.
    placeholderData: () => rowFromDatabase(qc, databaseId, rowId),
    // Values on their way to the server, or changed offline, show until the server has them.
    select: withEdits || pending ? (d: RowData) => ({ ...d, row: withQueuedRow(databaseId, withEdits ? withEdits(d.row, d.properties) : d.row) }) : undefined,
  });

  const update = useMutation(cellMutation(qc, databaseId));

  if (!q.data || view === "hidden" || isQueuedPageHeld(rowId)) return null;
  const { properties, row, role, people, related, rollupTargets } = q.data;
  const shown = properties.filter((p) => p.type !== "title" && (view === "all" || cellHasValue(p, row.values[p.id])));
  // A row locked on its own keeps its cells too.
  const editable = atLeast(role, "editor") && !locked;

  const createOption = (prop: DatabaseProperty) => async (name: string): Promise<SelectOption> => {
    const options = prop.config.options ?? [];
    const o = newOption(name, options);
    const { property } = await api<{ property: DatabaseProperty }>(`/databases/${databaseId}/properties/${prop.id}`, {
      method: "PATCH",
      body: { config: { ...prop.config, options: [...options, o] } },
    });
    // Views of the database kept from before name the new option too.
    qc.setQueriesData<DatabaseData>(
      { queryKey: dbKey(databaseId) },
      (d) => d && { ...d, properties: d.properties.map((p) => (p.id === property.id ? property : p)) },
    );
    await qc.invalidateQueries({ queryKey: key });
    return o;
  };

  // With every property empty and "only those with a value", no line is left under the title.
  return (
    <DatabasePluginWorkspace.Provider value={workspaceId ?? null}>
    <div className={shown.length ? "mt-4 space-y-0.5 border-b border-neutral-200 pb-4 text-sm dark:border-neutral-800" : ""} aria-label={t("row.properties")}>
      {shown.map((p) => (
        <div key={p.id} className="flex items-start gap-2">
          <PropertyLabel prop={p} />
          <div className="min-w-0 flex-1">
            <Cell
              prop={p}
              value={row.values[p.id] ?? null}
              rowId={row.id}
              databaseId={databaseId}
              people={people}
              related={related}
              rollupTarget={rollupTargets[p.id]}
              editable={editable}
              variant="panel"
              onChange={(value, pluginId) => update.mutate({ rowId, propId: p.id, value, pluginId })}
              onCreateOption={createOption(p)}
            />
          </div>
        </div>
      ))}
      {(subItemProps(properties) || dependencyProps(properties)) && <RowStructure databaseId={databaseId} rowId={rowId} />}
    </div>
    </DatabasePluginWorkspace.Provider>
  );
}
