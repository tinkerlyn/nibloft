import type { HTMLAttributes, ReactNode } from "react";
import { t, type DatabaseProperty } from "@nibloft/shared";
import { DatabasePluginWorkspace, usePluginResourceWorkspace } from "../plugins/resourceScope";
import { PropertyIcon } from "./icons";
import type { RowPage } from "./rowPage";

/**
 * The properties under the title of a row's page, as its layout pins them: name and value side by side, one after the other.
 * They are edited here as anywhere, and stand in their section too. One that the arrangement hides isn't here either.
 */
export function PinnedProperties({ row }: { row: RowPage }) {
  const { edited } = row;
  // Opened among the hidden ones, it stays there until that is done.
  const shown = (row.data && row.arranged ? row.arranged.pinned : []).filter(
    (id) => !(edited?.hidden && edited.propertyId === id) && (edited?.propertyId === id || row.shows(row.property(id))),
  );
  const workspaceId = usePluginResourceWorkspace(row.databaseId, true);
  if (!shown.length) return null;
  return (
    <DatabasePluginWorkspace.Provider value={workspaceId ?? null}>
      <PinnedList properties={shown.map(row.property)} watch={(id) => row.watch(id, false)}>
        {row.cell}
      </PinnedList>
    </DatabasePluginWorkspace.Provider>
  );
}

/** The same for any page of a row, also a public one. `children`: the cell of each. */
export function PinnedList({
  properties,
  watch,
  children,
}: {
  properties: readonly DatabaseProperty[];
  watch?: (propertyId: string) => HTMLAttributes<HTMLDivElement>;
  children: (property: DatabaseProperty) => ReactNode;
}) {
  if (!properties.length) return null;
  return (
    <div role="group" aria-label={t("arrange.pinned")} className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm" data-pinned-properties>
      {properties.map((property) => (
        <div key={property.id} data-pinned={property.id} className="flex max-w-full min-w-0 items-start gap-0.5" {...watch?.(property.id)}>
          {/* A button has its name on it. */}
          {property.type !== "button" && (
            <div title={property.name} className="flex max-w-40 min-w-0 shrink-0 items-center gap-1.5 py-1.5 text-neutral-500">
              <PropertyIcon type={property.type} size={14} />
              <span className="truncate">{property.name}</span>
            </div>
          )}
          {/* Room to type in, also where the value is short. */}
          <div className={property.type === "checkbox" ? "self-center pl-2" : "max-w-72 min-w-8 has-[input:not([type=checkbox])]:w-56"}>
            {children(property)}
          </div>
        </div>
      ))}
    </div>
  );
}
