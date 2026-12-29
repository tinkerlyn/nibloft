import type { ReactNode } from "react";
import type { DatabaseProperty } from "@nibloft/shared";
import { linkedIds } from "@nibloft/shared/link-kinds";
import { isPropertiesSection, layoutSections } from "@nibloft/shared/page-arrangement";
import type { PresentationLayout, PresentationSection } from "@nibloft/shared/presentation";
import { ALL_PROPERTIES, STANDARD_DOCUMENT } from "../components/LayoutSlots";
import { PropertyIcon } from "./icons";
import { PinnedProperties } from "./PinnedProperties";
import { HiddenProperties, PropertySections } from "./PropertySections";
import { t } from "@nibloft/shared";
import { ReadState } from "./ReadState";
import { RowLinks } from "./RowLinks";
import { useRowPage, type RowPage, type RowPageOptions } from "./rowPage";
import { DatabasePluginWorkspace, usePluginResourceWorkspace } from "../plugins/resourceScope";

/**
 * Name of a property in the list of an opened row. A long name goes on a second line, and past that the whole name
 * shows on hover.
 */
export function PropertyLabel({ prop }: { prop: DatabaseProperty }) {
  return (
    <div title={prop.name} data-property-label className="flex w-32 shrink-0 items-start gap-1.5 py-1.5 text-neutral-500 sm:w-40">
      <span className="mt-[3px] flex">
        <PropertyIcon type={prop.type} size={14} />
      </span>
      <span className="line-clamp-2 min-w-0 break-words">{prop.name}</span>
    </div>
  );
}

/** What is watched as being edited while somebody links an item. No property has this id. */
const LINKS = "links";

interface ListProps {
  locked?: boolean;
  /** A row template of the database, not one of its rows. */
  template?: boolean;
  layout?: PresentationLayout;
  /** Those of the layout to draw here, in their order. Only properties and links are. */
  sections?: readonly PresentationSection[];
}

/** The properties of a row in one place, those that its layout pins first: for a page without a header of its own. */
export function RowProperties({ databaseId, rowId, view, ...props }: ListProps & RowPageOptions & { databaseId: string; rowId: string }) {
  const row = useRowPage(databaseId, rowId, { view, locked: props.locked });
  return (
    <>
      <PinnedProperties row={row} />
      <RowPropertyList row={row} {...props} />
    </>
  );
}

/**
 * Property list shown above the content of a database row opened as a page: all of them, only those with a value, or none
 * (chosen per row in its page menu), of what the arrangement of the database's rows leaves (`arrangePage`). Without an
 * arrangement they stand in one list, in the database's order.
 *
 * A page can have several of these for its `row`, each with some `sections` of its `layout`. What no section lists ("More") and
 * the hidden ones are with the last section of properties in the layout, on whichever tab or side that is.
 */
export function RowPropertyList({
  row,
  locked = false,
  template = false,
  layout = STANDARD_DOCUMENT,
  sections = layoutSections(layout),
}: ListProps & { row: RowPage }) {
  const { databaseId, rowId, read, data, arranged, edited, property } = row;
  const workspaceId = usePluginResourceWorkspace(databaseId, true);
  if (row.off) return null;
  // While it loads nothing is shown: many rows have no properties to show.
  if (!data) return read.failureReason ? <ReadState read={read} lost={null} lines={2} className="mt-4" /> : null;
  if (!row.known) return null;
  const { properties, row: item } = data;
  // One that is being filled in among the hidden ones stays there until that is done, though it may show above by now.
  const heldBelow = edited?.hidden && !arranged?.hidden.some(({ propertyId }) => propertyId === edited.propertyId) ? edited.propertyId : null;
  const filled = arranged?.sections.flatMap((section) => {
    const propertyIds = section.propertyIds.filter((id) => id !== heldBelow && (id === edited?.propertyId || row.shows(property(id))));
    return propertyIds.length ? [{ ...section, propertyIds }] : [];
  });
  const below = new Set(arranged && [...arranged.hidden.map(({ propertyId }) => propertyId), ...(heldBelow ? [heldBelow] : [])]);
  // In the database's order: an element that changes its place loses the focus.
  const hidden = properties.filter(({ id }) => below.has(id));
  const listed = properties.filter(row.shows);
  const hasLinks = !!data.links && ((data.links.editable && !locked) || linkedIds(properties, item.values).length > 0);

  const line = (p: DatabaseProperty, isHidden = false) => (
    <div key={p.id} className="flex items-start gap-2" {...row.watch(p.id, isHidden)}>
      <PropertyLabel prop={p} />
      <div className="min-w-0 flex-1">{row.cell(p)}</div>
    </div>
  );
  const blocks: ReactNode[] = [];
  const last = layoutSections(layout).findLast(isPropertiesSection);
  const linksSection = sections.find(({ kind }) => kind === "links");
  for (const section of sections) {
    if (section === linksSection && hasLinks)
      blocks.push(<RowLinks key={`links ${rowId}`} databaseId={databaseId} data={data} locked={locked} template={template} watch={row.watch(LINKS, false)} />);
    if (!isPropertiesSection(section)) continue;
    const rest = section.id === last?.id;
    for (const one of filled ?? [])
      if (one.id === null ? rest : section === ALL_PROPERTIES || one.id === section.id)
        // Each on its own: links can stand between two of them, and come or go without building the next one anew.
        blocks.push(
          <PropertySections key={`section ${one.id}`} databaseId={databaseId} sections={[one]}>
            {(id) => line(property(id))}
          </PropertySections>,
        );
    if (rest && !filled) blocks.push(...listed.map((p) => line(p)));
    if (rest && hidden.length)
      blocks.push(
        <HiddenProperties key="hidden" count={hidden.length} open={row.opened} onToggle={row.toggleHidden}>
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
