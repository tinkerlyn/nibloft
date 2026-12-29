import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { atLeast, cellHasValue, type DatabaseData, type DatabaseProperty, type PropertiesView } from "@nibloft/shared";
import { isLinkColumn, linkedIds } from "@nibloft/shared/link-kinds";
import { arrangePage, isPropertiesSection, layoutSections } from "@nibloft/shared/page-arrangement";
import type { PresentationLayout, PresentationSection } from "@nibloft/shared/presentation";
import { ALL_PROPERTIES, STANDARD_DOCUMENT } from "../components/LayoutSlots";
import { api } from "../lib/api";
import { isLost } from "../lib/busy-read";
import { isQueuedPageHeld, useOfflineQueue, withQueuedRow } from "../lib/offline";
import { readMark, readSince } from "../lib/reads";
import { Cell } from "./Cell";
import { cellMutation, changeOf, dbKey, rowFromDatabase, rowKey, rowQuery, useCellEdits, type RowData } from "./hooks";
import { PropertyIcon } from "./icons";
import { offeredIn, type ChangeOptions } from "./offers";
import { usePresentation } from "./presentation";
import { HiddenProperties, PropertySections } from "./PropertySections";
import { t } from "@nibloft/shared";
import { ReadState } from "./ReadState";
import { RowLinks } from "./RowLinks";
import { DatabasePluginWorkspace, usePluginResourceWorkspace } from "../plugins/resourceScope";
import { useEditedProperty } from "./useEditedProperty";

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
 * shows them all, only those with a value, or none, of what the arrangement of the database's rows leaves
 * (`arrangePage`). Without an arrangement they stand in one list, in the database's order.
 *
 * A page can have several of these, each with some `sections` of its `layout`. What no section lists ("More") and the hidden ones
 * are with the last section of properties in the layout, on whichever tab or side that is.
 */
export function RowProperties({
  databaseId,
  rowId,
  locked = false,
  view = "all",
  template = false,
  layout = STANDARD_DOCUMENT,
  sections = layoutSections(layout),
}: {
  databaseId: string;
  rowId: string;
  locked?: boolean;
  view?: PropertiesView;
  /** A row template of the database, not one of its rows. */
  template?: boolean;
  layout?: PresentationLayout;
  /** Those of the layout to draw here, in their order. Only properties and links are. */
  sections?: readonly PresentationSection[];
}) {
  const qc = useQueryClient();
  const workspaceId = usePluginResourceWorkspace(databaseId, true);
  const key = rowKey(rowId);
  const { pending } = useOfflineQueue();
  const withEdits = useCellEdits(databaseId);
  // Values on their way to the server, or changed offline, show until the server has them.
  const laid =
    withEdits || pending ? (d: RowData) => ({ ...d, row: withQueuedRow(databaseId, withEdits ? withEdits.row(d.row, d.properties) : d.row) }) : undefined;
  const q = useQuery({
    ...rowQuery(databaseId, rowId),
    // Opened from a view of its database: what that view has shows until the answer.
    placeholderData: () => rowFromDatabase(qc, databaseId, rowId),
    select: laid,
  });

  const update = useMutation(cellMutation(qc, databaseId));

  const { edited, busy, watch } = useEditedProperty();
  const presentation = usePresentation(databaseId, rowId);
  // Sections that change places while somebody types would take the field away: the new arrangement waits for the end of it.
  const [arrangement, setArrangement] = useState(presentation);
  if (arrangement !== presentation && !(busy && arrangement !== undefined)) setArrangement(presentation);
  // For this visit of the page: another row starts without them.
  const [opened, setOpened] = useState<string | null>(null);

  if (view === "hidden" || isQueuedPageHeld(rowId)) return null;
  // While it loads nothing is shown: many rows have no properties to show.
  // What a view had of it stays when the server couldn't answer.
  const kept = q.error && !isLost(q.error) ? rowFromDatabase(qc, databaseId, rowId) : undefined;
  const data = q.data ?? (kept && laid ? laid(kept) : kept);
  if (!data) return q.failureReason ? <ReadState read={q} lost={null} lines={2} className="mt-4" /> : null;
  // Asked for along with the row: fields that are hidden aren't shown first.
  if (arrangement === undefined) return null;
  const { properties, row, role, people, related, rollupTargets } = data;
  // Links stand in a section of their own.
  const linkColumns = new Set(properties.filter(isLinkColumn).map(({ id }) => id));
  const wanted = (p: DatabaseProperty) => p.type !== "title" && !linkColumns.has(p.id) && (view === "all" || cellHasValue(p, row.values[p.id]));
  const byId = new Map(properties.map((p) => [p.id, p]));
  const arranged =
    arrangement &&
    arrangePage({
      document: arrangement,
      properties,
      elsewhere: (id) => linkColumns.has(id),
      values: row.values,
      keep: edited && !edited.hidden ? edited.propertyId : null,
    });
  // One that is being filled in among the hidden ones stays there until that is done, though it may show above by now.
  const heldBelow = edited?.hidden && !arranged?.hidden.some(({ propertyId }) => propertyId === edited.propertyId) ? edited.propertyId : null;
  const filled = arranged?.sections.flatMap((section) => {
    const propertyIds = section.propertyIds.filter((id) => id !== heldBelow && (id === edited?.propertyId || wanted(byId.get(id)!)));
    return propertyIds.length ? [{ ...section, propertyIds }] : [];
  });
  const below = new Set(arranged && [...arranged.hidden.map(({ propertyId }) => propertyId), ...(heldBelow ? [heldBelow] : [])]);
  // In the database's order: an element that changes its place loses the focus.
  const hidden = properties.filter(({ id }) => below.has(id));
  const listed = properties.filter(wanted);
  // A row locked on its own keeps its cells too.
  const editable = atLeast(role, "editor") && !locked;
  const hasLinks = !!data.links && ((data.links.editable && !locked) || linkedIds(properties, row.values).length > 0);

  const changeOptions =
    (prop: DatabaseProperty): ChangeOptions =>
    async (change) => {
      const since = readMark();
      const { property } = await api<{ property: DatabaseProperty }>(`/databases/${databaseId}/properties/${prop.id}`, {
        method: "PATCH",
        body: changeOf(prop, { ...prop.config, options: change(prop.config.options ?? []) }),
      });
      // Views of the database kept from before name the new option too.
      qc.setQueriesData<DatabaseData>(
        { queryKey: dbKey(databaseId) },
        (d) => d && { ...d, properties: d.properties.map((p) => (p.id === property.id ? property : p)) },
      );
      void qc.invalidateQueries({ queryKey: dbKey(databaseId), predicate: (q) => readSince(q.queryKey, since) });
      await qc.invalidateQueries({ queryKey: key });
    };

  const line = (p: DatabaseProperty, isHidden = false) => (
    <div key={p.id} className="flex items-start gap-2" {...watch(p.id, isHidden)}>
      <PropertyLabel prop={p} />
      <div className="min-w-0 flex-1">
        <Cell
          prop={p}
          value={row.values[p.id] ?? null}
          shownKey={row.keys?.[p.id]}
          rowId={row.id}
          databaseId={databaseId}
          people={people}
          related={related}
          rollupTarget={rollupTargets[p.id]}
          editable={editable}
          variant="panel"
          onChange={(value, pluginId) => update.mutate({ rowId, propId: p.id, value, pluginId })}
          onOptions={changeOptions(p)}
          {...offeredIn(p, properties, row)}
        />
      </div>
    </div>
  );
  const blocks: ReactNode[] = [];
  const last = layoutSections(layout).findLast(isPropertiesSection);
  const linksSection = sections.find(({ kind }) => kind === "links");
  for (const section of sections) {
    if (section === linksSection && hasLinks)
      blocks.push(<RowLinks key={`links ${rowId}`} databaseId={databaseId} data={data} locked={locked} template={template} />);
    if (!isPropertiesSection(section)) continue;
    const rest = section.id === last?.id;
    for (const one of filled ?? [])
      if (one.id === null ? rest : section === ALL_PROPERTIES || one.id === section.id)
        // Each on its own: links can stand between two of them, and come or go without building the next one anew.
        blocks.push(
          <PropertySections key={`section ${one.id}`} databaseId={databaseId} sections={[one]}>
            {(id) => line(byId.get(id)!)}
          </PropertySections>,
        );
    if (rest && !filled) blocks.push(...listed.map((p) => line(p)));
    if (rest && hidden.length)
      blocks.push(
        <HiddenProperties key="hidden" count={hidden.length} open={opened === rowId} onToggle={() => setOpened(opened === rowId ? null : rowId)}>
          {hidden.map((p) => line(p, true))}
        </HiddenProperties>,
      );
  }
  // With every property empty and "only those with a value", no line is left under the title.
  return (
    <DatabasePluginWorkspace.Provider value={workspaceId ?? null}>
      <div
        className={blocks.length ? "mt-4 space-y-0.5 border-b border-neutral-200 pb-4 text-sm dark:border-neutral-800" : ""}
        aria-label={t("row.properties")}
      >
        {blocks}
      </div>
    </DatabasePluginWorkspace.Provider>
  );
}
