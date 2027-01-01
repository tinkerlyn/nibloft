import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { DatabaseProperty } from "@nibloft/shared";
import { linkedIds } from "@nibloft/shared/link-kinds";
import { isPropertiesSection, layoutSections, shownTabs } from "@nibloft/shared/page-arrangement";
import type { PresentationLayout, PresentationSection } from "@nibloft/shared/presentation";
import { ALL_PROPERTIES, isDrawn, STANDARD_DOCUMENT } from "../components/LayoutSlots";
import { pluginPrints, type PluginSection } from "../components/PluginSections";
import { featureOn } from "../lib/features";
import { pullRequestForm } from "../lib/screens";
import { PropertyIcon } from "./icons";
import { PinnedProperties } from "./PinnedProperties";
import { pageLinksQuery } from "./pageLinks";
import { HiddenProperties, PropertySections } from "./PropertySections";
import { t } from "@nibloft/shared";
import { ReadState } from "./ReadState";
import { addsLinks, RowLinks } from "./RowLinks";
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

/**
 * What there is to show in the sections of a layout for this row. A page has one of these, for its tabs and all its lists.
 *
 * What no section lists ("More") and the hidden ones stand with the last section of properties in the layout, on whichever tab or side
 * that is. Hidden ones alone don't keep a tab: they go to the last section on one that has something else.
 */
export function useRowContents(row: RowPage, layout: PresentationLayout, locked = false) {
  const { data, arranged, edited, property } = row;
  // One that is being filled in among the hidden ones stays there until that is done, though it may show above by now.
  const heldBelow = edited?.hidden && !arranged?.hidden.some(({ propertyId }) => propertyId === edited.propertyId) ? edited.propertyId : null;
  /** Null: no arrangement, one list. */
  const filled = arranged?.sections.flatMap((section) => {
    const propertyIds = section.propertyIds.filter((id) => id !== heldBelow && (id === edited?.propertyId || row.shows(property(id))));
    return propertyIds.length ? [{ ...section, propertyIds }] : [];
  });
  const below = new Set(arranged && [...arranged.hidden.map(({ propertyId }) => propertyId), ...(heldBelow ? [heldBelow] : [])]);
  // In the database's order: an element that changes its place loses the focus.
  const hidden = data?.properties.filter(({ id }) => below.has(id)) ?? [];
  const listed = data?.properties.filter(row.shows) ?? [];
  // Asked for along with the row, not after it: the section is there at once.
  const pages = useQuery({ ...pageLinksQuery(row.rowId), enabled: !!row.databaseId && !row.off }).data?.links;
  const hasLinks =
    !!data &&
    (!!data.webLinks || !!pages?.length || (!!data.links && ((addsLinks(data) && !locked) || linkedIds(data.properties, data.row.values).length > 0)));

  const lists = layoutSections(layout).filter(isPropertiesSection);
  const more = filled ? filled.some(({ id }) => id === null) : listed.length > 0;
  const has = (section: PresentationSection): boolean => {
    if (section.kind === "links") return hasLinks;
    if (!isPropertiesSection(section)) return isDrawn(section);
    return !!filled?.some(({ id }) => id !== null && (section === ALL_PROPERTIES || id === section.id)) || (more && section === lists.at(-1));
  };
  const offered = shownTabs(layout, has);
  const place =
    more || layout.tabs.length < 2
      ? lists.at(-1)
      : (lists.findLast((list) => offered.some(({ main, side }) => main.includes(list) || side.includes(list))) ?? lists.at(-1));
  // While somebody edits one of the hidden ones, they stay where they are.
  const [kept, setKept] = useState(place?.id);
  const rest = row.busy && lists.some(({ id }) => id === kept) ? kept : place?.id;
  if (rest !== kept) setKept(rest);

  const known = !row.off && !!data && row.known;
  return {
    filled,
    hidden,
    listed,
    hasLinks,
    /** Whether the page has a place for the links, which this row may have none of. */
    placesLinks: !row.off && layoutSections(layout).some(({ kind }) => kind === "links"),
    /** The id of the section with "More" and the hidden ones. */
    rest,
    /** Whether a section has something to show. */
    shows: (section: PresentationSection) =>
      section.kind === "links" || isPropertiesSection(section) ? known && (has(section) || (hidden.length > 0 && section.id === rest)) : has(section),
    /** The same on paper, where the hidden ones are only when they were opened. */
    prints: (section: PresentationSection) =>
      section.kind === "plugin"
        ? pluginPrints(section as PluginSection)
        : (has(section) && (known || isDrawn(section))) || (known && row.opened && hidden.length > 0 && section.id === rest),
  };
}
export type RowContents = ReturnType<typeof useRowContents>;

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
  const contents = useRowContents(row, props.layout ?? STANDARD_DOCUMENT, props.locked);
  return (
    <>
      <PinnedProperties row={row} />
      <RowPropertyList row={row} contents={contents} {...props} />
    </>
  );
}

/**
 * Property list shown above the content of a database row opened as a page: all of them, only those with a value, or none
 * (chosen per row in its page menu), of what the arrangement of the database's rows leaves (`arrangePage`). Without an
 * arrangement they stand in one list, in the database's order.
 *
 * A page can have several of these for its `row`, each with some `sections` of its layout.
 */
export function RowPropertyList({
  row,
  contents: { filled, hidden, listed, hasLinks, rest: restId },
  locked = false,
  template = false,
  layout = STANDARD_DOCUMENT,
  sections = layoutSections(layout),
}: ListProps & { row: RowPage; contents: RowContents }) {
  const { databaseId, rowId, read, data, property } = row;
  const workspaceId = usePluginResourceWorkspace(databaseId, true);
  if (row.off) return null;
  // While it loads nothing is shown: many rows have no properties to show.
  if (!data) return read.failureReason ? <ReadState read={read} lost={null} lines={2} className="mt-4" /> : null;
  if (!row.known) return null;

  const line = (p: DatabaseProperty, isHidden = false) => (
    <div key={p.id} className="flex items-start gap-2" {...row.watch(p.id, isHidden)}>
      <PropertyLabel prop={p} />
      <div className="min-w-0 flex-1">{row.cell(p)}</div>
    </div>
  );
  const blocks: ReactNode[] = [];
  const pulls = !!workspaceId && !!featureOn(pullRequestForm.feature, workspaceId);
  const linksSection = sections.find(({ kind }) => kind === "links");
  for (const section of sections) {
    if (section === linksSection && hasLinks)
      blocks.push(
        <RowLinks
          key={`links ${rowId}`}
          databaseId={databaseId}
          data={data}
          locked={locked}
          template={template}
          pulls={pulls}
          watch={row.watch(LINKS, false)}
        />,
      );
    if (!isPropertiesSection(section)) continue;
    const rest = section.id === restId;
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
