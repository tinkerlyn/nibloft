import type { PublicLayout, PublicSection } from "@nibloft/shared";
import {
  arrangePage,
  completeLayout,
  headerOf,
  isPropertiesSection,
  layoutSections,
  resolveLayout,
  STANDARD_HEADER,
  type ArrangeInput,
} from "@nibloft/shared/page-arrangement";
import type { PresentationDocument, PresentationSection } from "@nibloft/shared/presentation";

/**
 * How the page of a row looks to visitors of a public link: the one place that builds it, finished, from what the database
 * stores. It says which sections stand on which tabs, and nothing of what it leaves out: no conditions or rules, no other
 * layout, nothing about sections that aren't public (docs/TRACKER_CONTRACTS.md, "The presentation document").
 *
 * What is told of the layout: whether the icon stands above the title or beside it, the title, id and fold of a section that has a
 * property to show, and the names of the tabs with something to show, where there is more than one. `published` says which columns
 * the link gives out, and this only ever takes from them.
 */
export function publicPresentation(input: {
  document: PresentationDocument | null;
  /** All columns, for the conditions. */
  properties: ArrangeInput["properties"];
  /** The cells as they are stored. */
  values: ArrangeInput["values"];
  /** Whether visitors get a column, with this row. */
  published: (propertyId: string) => boolean;
  /** Whether they get a value in it. */
  hasValue: ArrangeInput["hasValue"];
  /** The page is a file, notebook or whiteboard: as in the app, there are no tabs and no header of its own above its content. */
  typed: boolean;
  /** Whether there is a text to show. */
  hasText: boolean;
}): { cover: boolean; layout: PublicLayout } {
  const { document, properties, values, published, hasValue, typed, hasText } = input;
  const stored = resolveLayout(document, properties, values);
  // Without a header, what stands there alone is among the other properties.
  const own = stored && completeLayout(typed ? { ...stored, header: undefined } : stored);
  const arranged = arrangePage({ document, layout: own, properties, elsewhere: (id) => !published(id), values, gone: false, hasValue });
  const sections = arranged.sections.map((section): PublicSection => ({ kind: "properties", ...section }));
  const text: PublicSection[] = [{ kind: "text" }];
  const onePage = { header: { icon: STANDARD_HEADER.icon, pinned: [] }, tabs: [{ name: "", main: [...sections, ...text], side: [] }] };
  if (!own || typed) return { cover: true, layout: onePage };

  // What no section lists stands with the last one that has properties, as in the app.
  const last = layoutSections(own).filter(isPropertiesSection).at(-1);
  const shown = (section: PresentationSection): PublicSection[] => {
    if (section.kind === "text") return hasText ? text : [];
    if (!isPropertiesSection(section)) return [];
    return sections.filter((one) => one.kind === "properties" && (one.id === null ? section === last : one.id === section.id));
  };
  const tabs = own.tabs
    .map(({ name, main, side }) => ({ name, main: main.flatMap(shown), side: side.flatMap(shown) }))
    .filter(({ main, side }) => main.length + side.length > 0)
    // Nothing public is left in the main column: the page isn't half empty for that.
    .map((tab) => (tab.main.length ? tab : { ...tab, main: tab.side, side: [] }));
  // A name says that there are others.
  if (tabs.length < 2) tabs.splice(0, 1, { ...(tabs[0] ?? { main: text, side: [] }), name: "" });
  const { icon, cover } = headerOf(own);
  return { cover, layout: { header: { icon, pinned: arranged.pinned }, tabs } };
}
