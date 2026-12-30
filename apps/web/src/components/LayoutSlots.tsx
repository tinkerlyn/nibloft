import { Fragment, type ReactNode } from "react";
import { isPropertiesSection } from "@nibloft/shared/page-arrangement";
import type { KnownSection, PresentationLayout, PresentationSection } from "@nibloft/shared/presentation";

/** Draws a section. A row's properties and its links come together where they are neighbours: they are one block. */
export type LayoutPart = (sections: readonly KnownSection[]) => ReactNode;
/** What a page can show, by the kind of section. The text isn't among them: it has a place of its own. */
export type LayoutParts = Partial<Record<Exclude<KnownSection["kind"], "text">, LayoutPart>>;

/**
 * Stands for all sections with properties, as the database's rows are arranged: for a page whose own layout doesn't have them
 * one by one.
 */
export const ALL_PROPERTIES: KnownSection = { id: "properties", kind: "properties", title: "", folded: false, items: [] };

const standard = (...kinds: Exclude<KnownSection["kind"], "properties" | "view" | "plugin">[]): PresentationLayout => ({
  id: "standard",
  name: "",
  tabs: [
    {
      id: "standard",
      name: "",
      main: [ALL_PROPERTIES, ...kinds.map((kind) => ({ id: kind, kind, title: "", folded: false }))],
      side: [],
    },
  ],
});
/** How a page is arranged unless it was given a layout. The comments of a document are in a panel beside it. */
export const STANDARD_DOCUMENT = standard("links", "text", "backlinks");
/** The same for a page whose body fills the window. It has no panel. */
export const STANDARD_SURFACE = standard("links", "backlinks", "comments", "text");

/**
 * How the page of a row is arranged that is a document, from the layout its database stores (null: none). A stored layout names
 * its sections with properties, and the links if they stand in the side column: everything else has its standard place. Without a
 * side column that is the standard page, where RowProperties finds the sections by itself.
 */
export function documentLayout(stored: PresentationLayout | null): PresentationLayout {
  const inColumn = (name: "main" | "side") =>
    (stored?.tabs ?? []).flatMap((tab) => tab[name].filter((section): section is KnownSection => isPropertiesSection(section) || section.kind === "links"));
  const side = inColumn("side");
  if (!side.length) return STANDARD_DOCUMENT;
  const [, ...others] = STANDARD_DOCUMENT.tabs[0]!.main;
  const properties = inColumn("main").filter(isPropertiesSection);
  // "More" needs a section to stand with.
  const main = properties.length || side.some(isPropertiesSection) ? properties : [ALL_PROPERTIES];
  const linked = side.some(({ kind }) => kind === "links");
  return { id: stored!.id, name: "", tabs: [{ id: "one", name: "", main: [...main, ...others.filter(({ kind }) => kind !== "links" || !linked)], side }] };
}
/** Whether something of the page stands beside the main column, where there is room. */
export const hasSideColumn = (layout: PresentationLayout) => layout.tabs.some(({ side }) => side.length > 0);

const isText = ({ kind }: PresentationSection) => kind === "text";

/** What a section stays the same by when the page gets another layout: what is open in it, or being typed, stays. Not its id: each layout has its own. */
const sameAs = (section: KnownSection) =>
  section.kind === "properties" || section.kind === "links"
    ? "row"
    : section.kind === "view"
      ? `view ${section.databaseId} ${section.viewId}`
      : section.kind === "plugin"
        ? `plugin ${section.pluginId} ${section.name}`
        : section.kind;

/** The sections of a column. Without a part for its kind, a section is skipped. */
function column(sections: readonly PresentationSection[], parts: LayoutParts, name: "main" | "side") {
  const runs: { part: LayoutPart; same: string; sections: KnownSection[] }[] = [];
  for (const each of sections) {
    // Its own entries only: the kind may be one that this version doesn't know, with any name.
    const part = Object.hasOwn(parts, each.kind) ? parts[each.kind as keyof LayoutParts] : undefined;
    if (!part) continue;
    const section = each as KnownSection;
    const same = sameAs(section);
    const last = runs.at(-1);
    if (same === "row" && last?.same === same && last.part === part) last.sections.push(section);
    else runs.push({ part, same, sections: [section] });
  }
  if (!runs.length) return null;
  const seen: Record<string, number> = {};
  return (
    <div data-layout-column={name}>
      {runs.map(({ part, same, sections }) => (
        <Fragment key={`${same} ${(seen[same] = (seen[same] ?? 0) + 1)}`}>{part(sections)}</Fragment>
      ))}
    </div>
  );
}

/**
 * The parts of a page where its layout has them. Each kind of page (pages/PagePage.tsx, page-types/SurfaceFrame.tsx) stays
 * its own host: it brings the parts and the text, and keeps its title, bar and menus.
 *
 * The text has one place, always the third child here, whatever the layout: an editor connects when it is mounted and
 * would lose the cursor and what can be undone if React gave it another parent, or moved it in this one. So the sections
 * are grouped around it, and a tab without the text hides it. New arrangements must keep to that.
 *
 * The side column is made with CSS alone (`nt-columns` in index.css), beside the main one where the pane is wide enough. In the
 * document it comes last, so that it stands below the main column in a narrow pane and on paper.
 */
export function LayoutSlots({
  layout,
  tab: open,
  parts,
  text,
  textClass,
  frame,
  className,
}: {
  layout: PresentationLayout;
  /** The id of the tab shown; the first one if there is none. */
  tab?: string;
  parts: LayoutParts;
  text: ReactNode;
  textClass?: string;
  /** For a text that fills the window: all other sections go in here, above it. */
  frame?: (sections: ReactNode) => ReactNode;
  className?: string;
}) {
  const tab = layout.tabs.find(({ id }) => id === open) ?? layout.tabs[0]!;
  // A layout that doesn't say where the text goes has it at the end of its first tab: it is never missing.
  const home = layout.tabs.find(({ main, side }) => [...main, ...side].some(isText)) ?? layout.tabs[0]!;
  const inMain = tab.main.findIndex(isText);
  const inSide = tab.side.findIndex(isText);
  // Up to the text, then what follows it. The side column comes after the main one, as on a phone.
  const mainEnd = frame || inMain < 0 ? tab.main.length : inMain;
  const sideEnd = frame ? tab.side.length : Math.max(inSide, 0);
  const mainAbove = column(tab.main.slice(0, mainEnd), parts, "main");
  const sideAbove = column(tab.side.slice(0, sideEnd), parts, "side");
  return (
    <div className={[className, !frame && tab.side.length && "nt-columns"].filter(Boolean).join(" ") || undefined} data-layout={layout.id}>
      {frame
        ? frame(
            <>
              {mainAbove}
              {sideAbove}
            </>,
          )
        : mainAbove}
      {!frame && sideAbove}
      <div className={textClass} hidden={tab !== home} data-text-place>
        {text}
      </div>
      {column(tab.main.slice(mainEnd), parts, "main")}
      {column(tab.side.slice(sideEnd), parts, "side")}
    </div>
  );
}
