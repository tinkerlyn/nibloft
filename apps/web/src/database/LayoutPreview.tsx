import { t, type CellValue, type DatabaseData } from "@nibloft/shared";
import { isLinkColumn } from "@nibloft/shared/link-kinds";
import { arrangePage, isPropertiesSection, resolveLayout, sectionApplies, shownTabs } from "@nibloft/shared/page-arrangement";
import type { PresentationDocument, PresentationLayout, PresentationSection } from "@nibloft/shared/presentation";
import { isDrawn } from "../components/LayoutSlots";
import { tabName } from "../components/PageTabs";
import { pageTitle } from "../lib/tree";
import { ReadOnlyCell } from "./Cell";
import { sectionName } from "./PropertySections";

/** An item with that layout: the one the dialog was opened from if it is one, else the first. Undefined: there is none yet. */
export const exampleOf = (document: PresentationDocument, { id }: PresentationLayout, { rows, properties }: DatabaseData, rowId: string | undefined) => {
  const fits = rows.filter((row) => resolveLayout(document, properties, row.values)?.id === id);
  return fits.find((row) => row.id === rowId) ?? fits[0];
};

/**
 * What an item with a layout shows, in small: its tabs, columns and sections, with the values of an item it is for. Without such an item, a
 * neutral one that has the first value of the rule. For looking at only.
 */
export function LayoutPreview({
  document,
  layout,
  data,
  rowId,
  nameOf,
}: {
  document: PresentationDocument;
  layout: PresentationLayout;
  data: DatabaseData;
  rowId?: string;
  nameOf: (section: PresentationSection) => string;
}) {
  const example = exampleOf(document, layout, data, rowId);
  const properties = new Map(data.properties.map((property) => [property.id, property]));
  const row = example ?? { id: "", values: neutral(layout, data) };
  const links = data.properties.filter(isLinkColumn);
  const arranged = arrangePage({ document, layout, properties: data.properties, elsewhere: (id) => links.some((link) => link.id === id), values: row.values });
  const lists = new Map(arranged.sections.map((section) => [section.id, section]));
  // "More" stands with the last section of properties.
  const last = layout.tabs
    .flatMap(({ main, side }) => [...main, ...side])
    .filter(isPropertiesSection)
    .at(-1)?.id;
  const shows = (section: PresentationSection) =>
    isPropertiesSection(section)
      ? lists.has(section.id) || (section.id === last && lists.has(null))
      : section.kind === "links"
        ? links.length > 0
        : isDrawn(section) && sectionApplies(section, data.properties, row.values);
  const tabs = shownTabs(layout, shows);

  const list = (id: string | null) => {
    const section = lists.get(id);
    return (
      section && (
        <div key={id ?? "more"}>
          {section.headed && <p className="font-medium text-neutral-500">{sectionName(section)}</p>}
          <dl>
            {section.propertyIds.map((propertyId) => (
              <div key={propertyId} className="flex items-center gap-2">
                <dt className="w-24 shrink-0 truncate text-neutral-500">{properties.get(propertyId)!.name}</dt>
                <dd className="min-w-0 flex-1 truncate">{example && <ReadOnlyCell data={data} prop={properties.get(propertyId)!} row={row} />}</dd>
              </div>
            ))}
          </dl>
        </div>
      )
    );
  };
  const column = (sections: PresentationSection[]) =>
    sections.filter(shows).map((section) =>
      isPropertiesSection(section) ? (
        [list(section.id), section.id === last && list(null)]
      ) : (
        <p key={section.id} className={`rounded bg-neutral-100 px-2 text-neutral-500 dark:bg-neutral-800 ${section.kind === "text" ? "py-4" : "py-1"}`}>
          {nameOf(section)}
        </p>
      ),
    );

  return (
    <div className="space-y-2" data-layout-preview={layout.id}>
      <p className="text-xs text-neutral-500">{example ? t("arrange.previewOf", { title: pageTitle(example.title) }) : t("arrange.previewNeutral")}</p>
      {/* Nothing in it can be used: a button of the item would run. */}
      <div inert className="max-h-80 space-y-2 overflow-y-auto rounded border border-neutral-200 p-3 text-xs dark:border-neutral-700">
        <p className="truncate text-base font-semibold">{example ? pageTitle(example.title) : t("arrange.previewTitle")}</p>
        {arranged.pinned.length > 0 && (
          <p className="truncate text-neutral-500" data-preview-pinned>
            {arranged.pinned.map((id) => properties.get(id)!.name).join(" · ")}
          </p>
        )}
        {tabs.map((tab) => (
          <div key={tab.id} data-preview-tab>
            {tabs.length > 1 && <p className="mb-1 border-b border-neutral-200 pb-0.5 font-medium dark:border-neutral-700">{tabName(layout, tab)}</p>}
            <div className="grid gap-3 sm:auto-cols-fr sm:grid-flow-col">
              <div className="min-w-0 space-y-2">{column(tab.main)}</div>
              {tab.side.some(shows) && <div className="min-w-0 space-y-2">{column(tab.side)}</div>}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** The cells of an item that a layout's rule would fit. */
function neutral({ when }: PresentationLayout, { properties }: DatabaseData): Record<string, CellValue> {
  const type = properties.find(({ id }) => id === when?.propertyId)?.type;
  const [value] = when?.isAnyOf ?? [];
  if (!when || !type || value === undefined) return {};
  return { [when.propertyId]: type === "checkbox" ? value === "true" : type === "select" || type === "status" ? value : [value] };
}
