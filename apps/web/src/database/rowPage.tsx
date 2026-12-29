import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { atLeast, cellHasValue, type DatabaseData, type DatabaseProperty, type PropertiesView } from "@nibloft/shared";
import { isLinkColumn } from "@nibloft/shared/link-kinds";
import { arrangePage, isPropertiesSection, resolveLayout, type PageArrangement } from "@nibloft/shared/page-arrangement";
import { conditionOf } from "@nibloft/shared/show-when";
import type { PresentationDocument, PresentationLayout } from "@nibloft/shared/presentation";
import { api } from "../lib/api";
import { isLost } from "../lib/busy-read";
import { isQueuedPageHeld, useOfflineQueue, withQueuedRow } from "../lib/offline";
import { readMark, readSince } from "../lib/reads";
import { Cell } from "./Cell";
import { cellMutation, changeOf, dbKey, rowFromDatabase, rowKey, rowQuery, useCellEdits, type RowData } from "./hooks";
import { offeredIn, type ChangeOptions } from "./offers";
import { usePresentation } from "./presentation";
import { useEditedProperty } from "./useEditedProperty";

/** What is arranged of the row: all of it, only what has a value, or none, as chosen for this row in its page menu. */
export interface RowPageOptions {
  locked?: boolean;
  view?: PropertiesView;
}

/**
 * The open page of a row: its cells, how the database arranges them, and which of them somebody is editing. A page has one of
 * these for its header and all of its columns, so that a new arrangement waits everywhere while something is edited in one
 * place: what moves from one column into the other is drawn anew, and would lose what was being typed.
 *
 * `databaseId` null: not a row, nothing is asked for.
 */
export function useRowPage(databaseId: string | null, rowId: string, { locked = false, view = "all" }: RowPageOptions = {}) {
  const qc = useQueryClient();
  const id = databaseId ?? "";
  const { pending } = useOfflineQueue();
  const withEdits = useCellEdits(id);
  // Values on their way to the server, or changed offline, show until the server has them.
  const laid = withEdits || pending ? (d: RowData) => ({ ...d, row: withQueuedRow(id, withEdits ? withEdits.row(d.row, d.properties) : d.row) }) : undefined;
  const read = useQuery({
    ...rowQuery(id, rowId),
    enabled: !!databaseId,
    // Opened from a view of its database: what that view has shows until the answer.
    placeholderData: () => (databaseId ? rowFromDatabase(qc, id, rowId) : undefined),
    select: laid,
  });
  const { mutate: write } = useMutation(cellMutation(qc, id));
  const { edited, busy, watch } = useEditedProperty();
  const document = usePresentation(databaseId, rowId);

  // What a view had of the row stays when the server couldn't answer.
  const kept = databaseId && read.error && !isLost(read.error) ? rowFromDatabase(qc, id, rowId) : undefined;
  const data = read.data ?? (kept && laid ? laid(kept) : kept);

  // The row is still on its way, and the database has an arrangement for it.
  const waiting = !!document && !data && !read.failureReason && !read.isError;
  // Without conditions, the layout is the same for all rows.
  const depends = !!document?.layouts.some(({ when }) => when);
  const layout = data ? resolveLayout(document, data.properties, data.row.values) : depends ? null : resolveLayout(document, [], {});
  const side = layout?.tabs.flatMap((tab) => tab.side) ?? [];
  const sideKnown =
    !side.length ||
    (view === "all" &&
      side.some(
        (section) =>
          isPropertiesSection(section) &&
          !section.when &&
          section.items.some(({ propertyId, show }) => show === "always" && !conditionOf(document!, propertyId)),
      ));
  const [held, setHeld] = useState<{ document: PresentationDocument | null | undefined; layout: PresentationLayout | null }>({ document, layout });
  if ((held.document !== document || held.layout !== layout) && !(busy && held.document !== undefined)) setHeld({ document, layout });
  // For this visit of the page: another row starts without the hidden ones.
  const [opened, setOpened] = useState<string | null>(null);

  // Links stand in a section of their own.
  const links = new Set(data?.properties.filter(isLinkColumn).map((property) => property.id));
  const arranged: PageArrangement | null | undefined =
    data &&
    held.document &&
    arrangePage({
      ...held,
      properties: data.properties,
      elsewhere: (propertyId) => links.has(propertyId),
      values: data.row.values,
      keep: edited && !edited.hidden ? edited.propertyId : null,
    });

  const changeOptions =
    (prop: DatabaseProperty): ChangeOptions =>
    async (change) => {
      const since = readMark();
      const { property } = await api<{ property: DatabaseProperty }>(`/databases/${id}/properties/${prop.id}`, {
        method: "PATCH",
        body: changeOf(prop, { ...prop.config, options: change(prop.config.options ?? []) }),
      });
      // Views of the database kept from before name the new option too.
      qc.setQueriesData<DatabaseData>(
        { queryKey: dbKey(id) },
        (d) => d && { ...d, properties: d.properties.map((p) => (p.id === property.id ? property : p)) },
      );
      void qc.invalidateQueries({ queryKey: dbKey(id), predicate: (q) => readSince(q.queryKey, since) });
      await qc.invalidateQueries({ queryKey: rowKey(rowId) });
    };

  const off = view === "hidden" || isQueuedPageHeld(rowId);
  const byId = new Map(data?.properties.map((property) => [property.id, property]));
  return {
    databaseId: id,
    rowId,
    read,
    /** Whether this row shows none of its properties. */
    off,
    /** Undefined while there is nothing to show. */
    data: off ? undefined : data,
    /** Undefined while the arrangement isn't known. It is asked for along with the row, so that what it hides isn't shown first. */
    known: held.document !== undefined,
    /**
     * What an arranged page doesn't show yet, so that nothing on it moves: what stands under the title while its cells are on
     * their way, or all of the page while they also decide which layout it has, or
     * whether anything stands in its side column (the page is wider with one).
     */
    waits: !waiting ? null : depends || (view !== "hidden" && !sideKnown) ? ("page" as const) : view === "hidden" ? null : ("properties" as const),
    /** The layout in use. Null: the standard page. */
    layout: held.layout,
    /** Null: no arrangement, one list. */
    arranged: arranged ?? null,
    property: (propertyId: string) => byId.get(propertyId)!,
    /** Whether this row shows a column that has its place in a list. */
    shows: (property: DatabaseProperty) =>
      property.type !== "title" && !links.has(property.id) && (view === "all" || (!!data && cellHasValue(property, data.row.values[property.id]))),
    edited,
    watch,
    opened: opened === rowId,
    toggleHidden: () => setOpened(opened === rowId ? null : rowId),
    cell: (property: DatabaseProperty) => {
      const { row, role, people, related, rollupTargets, properties } = data!;
      return (
        <Cell
          prop={property}
          value={row.values[property.id] ?? null}
          shownKey={row.keys?.[property.id]}
          rowId={row.id}
          databaseId={id}
          people={people}
          related={related}
          rollupTarget={rollupTargets[property.id]}
          // A row locked on its own keeps its cells too.
          editable={atLeast(role, "editor") && !locked}
          variant="panel"
          onChange={(value, pluginId) => write({ rowId, propId: property.id, value, pluginId })}
          onOptions={changeOptions(property)}
          {...offeredIn(property, properties, row)}
        />
      );
    },
  };
}
export type RowPage = ReturnType<typeof useRowPage>;
