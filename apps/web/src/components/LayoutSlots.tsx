import { Fragment, useEffect, useRef, type ReactNode } from "react";
import { completeLayout, isPropertiesSection, layoutSections, textTab, type LayoutTab } from "@nibloft/shared/page-arrangement";
import type { KnownSection, PresentationLayout, PresentationSection } from "@nibloft/shared/presentation";
import { usePrinting } from "../lib/print";
import { TabChange, tabName } from "./PageTabs";

/** Where a section stands. `text`: on the tab with the text, where what is empty needn't say so. */
export interface PartPlace {
  column: "main" | "side";
  text: boolean;
}
/** Draws a section. A row's properties and its links come together where they are neighbours: they are one block. */
export type LayoutPart = (sections: readonly KnownSection[], place: PartPlace) => ReactNode;
/** What a page can show, by the kind of section. The text isn't among them: it has a place of its own. */
export type LayoutParts = Partial<Record<Exclude<KnownSection["kind"], "text">, LayoutPart>>;

/**
 * Stands for all sections with properties, as the database's rows are arranged: for a page whose own layout doesn't have them
 * one by one.
 */
export const ALL_PROPERTIES: KnownSection = { id: "properties", kind: "properties", title: "", folded: false, items: [] };

type SingleKind = Exclude<KnownSection["kind"], "properties" | "view" | "plugin">;
const single = (kind: SingleKind): KnownSection => ({ id: kind, kind, title: "", folded: false });
const standard = (...kinds: SingleKind[]): PresentationLayout => ({
  id: "standard",
  name: "",
  tabs: [
    {
      id: "standard",
      name: "",
      main: [ALL_PROPERTIES, ...kinds.map(single)],
      side: [],
    },
  ],
});
/** How a page is arranged unless it was given a layout. The comments of a document are in a panel beside it. */
export const STANDARD_DOCUMENT = standard("links", "text", "backlinks", "activity");
/** The same for a page whose body fills the window. It has no panel. */
export const STANDARD_SURFACE = standard("links", "backlinks", "comments", "activity", "text");

const DRAWN: ReadonlySet<string> = new Set(["text", "comments", "files", "backlinks", "activity", "view", "plugin"] satisfies KnownSection["kind"][]);
/**
 * Whether the pages draw a section, one that isn't of the row's columns (properties, links). A tab with nothing but others isn't
 * offered. Who gives the pages a part for one more kind (`LayoutParts`) adds it here.
 */
export const isDrawn = ({ kind }: PresentationSection) => DRAWN.has(kind);

/** On the screen only. */
const NEVER_PRINTED: ReadonlySet<string> = new Set(["activity", "files"] satisfies KnownSection["kind"][]);

const isText = ({ kind }: PresentationSection) => kind === "text";
const onTab = ({ main, side }: LayoutTab) => [...main, ...side];
/** Without the sections whose ids are given: those that aren't for this row. */
const without = (layout: PresentationLayout, absent: readonly string[]): PresentationLayout => {
  const rest = (sections: PresentationSection[]) => sections.filter(({ id }) => !absent.includes(id));
  return absent.length ? { ...layout, tabs: layout.tabs.map((tab) => ({ ...tab, main: rest(tab.main), side: rest(tab.side) })) } : layout;
};

/** How the page of a row is arranged that is a document, from the layout its database stores (null: none). */
export const documentLayout = (stored: PresentationLayout | null, absent: readonly string[] = []): PresentationLayout =>
  stored ? without(completeLayout(stored), absent) : STANDARD_DOCUMENT;

/**
 * The same for a page whose body fills the window. Its text's tab has the other sections in the details above the body: in one
 * column, those with properties first. The comments are there too, where the layout names none: there is no panel for them.
 */
export function surfaceLayout(stored: PresentationLayout | null, absent: readonly string[] = []): PresentationLayout {
  if (!stored) return STANDARD_SURFACE;
  const layout = completeLayout(stored);
  const home = textTab(layout);
  const sections = onTab(home);
  const comments = layoutSections(layout).some(({ kind }) => kind === "comments") ? [] : [single("comments")];
  const main = [...sections.filter(isPropertiesSection), ...sections.filter((section) => !isPropertiesSection(section) && !isText(section)), ...comments];
  const tabs = layout.tabs.map((tab) => (tab === home ? { ...tab, main: [...main, ...sections.filter(isText)], side: [] } : tab));
  return without({ ...layout, tabs }, absent);
}
/** Whether something of the page stands beside the main column, where there is room. */
export const hasSideColumn = (layout: PresentationLayout) => layout.tabs.some(({ side }) => side.length > 0);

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
function column(sections: readonly PresentationSection[], parts: LayoutParts, place: PartPlace) {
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
    <div data-layout-column={place.column}>
      {runs.map(({ part, same, sections }) => (
        <Fragment key={`${same} ${(seen[same] = (seen[same] ?? 0) + 1)}`}>{part(sections, place)}</Fragment>
      ))}
    </div>
  );
}

/**
 * The parts of a page where its layout has them. Each kind of page (pages/PagePage.tsx, page-types/SurfaceFrame.tsx) stays
 * its own host: it brings the parts and the text, and keeps its title, bar, tabs and menus.
 *
 * The text has one place, always the same child here, whatever the layout: an editor connects when it is mounted and
 * would lose the cursor and what can be undone if React gave it another parent, or moved it in this one. So the sections
 * are grouped around it, and a tab without the text hides it. New arrangements must keep to that.
 *
 * On paper all tabs with something to print follow each other, each under its name. The text, hidden on another tab, is shown there by
 * index.css. The other tabs are drawn when printing starts, opened before or not: what they must load for it is marked with
 * `data-print-wait`, for `printPage` (lib/print.ts) to wait.
 *
 * The side column is made with CSS alone (`nt-columns` in index.css), beside the main one where the pane is wide enough. In the
 * document it comes last, so that it stands below the main column in a narrow pane and on paper.
 */
export function LayoutSlots({
  layout,
  tab: open,
  tabs = layout.tabs,
  panel,
  keepSide = false,
  parts,
  text,
  textClass,
  frame,
  className,
  onLeaveText,
  prints = () => true,
}: {
  layout: PresentationLayout;
  /** The id of the tab shown; the first one if there is none. */
  tab?: string;
  /** Those with something to show. */
  tabs?: readonly LayoutTab[];
  /** The id of this element, for the row of tabs above it. */
  panel?: string;
  /** Another tab has a side column: the main one keeps the width it has beside it, and the title above stays where it is. */
  keepSide?: boolean;
  parts: LayoutParts;
  text: ReactNode;
  textClass?: string;
  /** For a text that fills the window: all other sections go in here, above it. `isHome`: whether the text is on this tab. */
  frame?: (sections: ReactNode, isHome: boolean) => ReactNode;
  className?: string;
  onLeaveText?: (place: HTMLElement) => void;
  /** Whether a section has something for the paper. Activity and files never do. */
  prints?: (section: PresentationSection) => boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  // Safari's own undo changes the text wherever the focus is, by key, menu or shake. While the text is hidden nobody would see it.
  useEffect(() => {
    const page = root.current!;
    const refuse = (event: InputEvent) => {
      if (event.inputType.startsWith("history") && (event.target as Element).closest("[data-text-place][hidden]")) event.preventDefault();
    };
    page.addEventListener("beforeinput", refuse, true);
    return () => page.removeEventListener("beforeinput", refuse, true);
  }, []);
  const home = textTab(layout);
  const tabbed = tabs.length > 1;
  const paper = usePrinting() && tabbed && !frame;
  const sheets = paper ? tabs.filter((one) => one === home || onTab(one).some((section) => !NEVER_PRINTED.has(section.kind) && prints(section))) : [];
  const chosen = layout.tabs.find(({ id }) => id === open) ?? layout.tabs[0]!;
  const tab = paper ? home : chosen;
  const inMain = tab.main.findIndex(isText);
  const inSide = tab.side.findIndex(isText);
  // Up to the text, then what follows it. The side column comes after the main one, as on a phone.
  const mainEnd = frame || inMain < 0 ? tab.main.length : inMain;
  const sideEnd = frame ? tab.side.length : Math.max(inSide, 0);
  const [main, side] = (["main", "side"] as const).map((column): PartPlace => ({ column, text: tab === home }));
  const mainAbove = column(tab.main.slice(0, mainEnd), parts, main!);
  const sideAbove = column(tab.side.slice(0, sideEnd), parts, side!);

  const heading = (one: LayoutTab) => (
    <h2 className="mt-8 border-b border-neutral-300 pb-1 break-after-avoid text-lg font-semibold" data-print-tab>
      {tabName(layout, one)}
    </h2>
  );
  const at = sheets.indexOf(home);
  const printed = (some: readonly LayoutTab[]) =>
    some.map((one) => (
      <section key={one.id}>
        {heading(one)}
        {column(one.main, parts, { column: "main", text: false })}
        {column(one.side, parts, { column: "side", text: false })}
      </section>
    ));
  const columns = !frame && !paper && [(tab.side.length || keepSide) && "nt-columns", keepSide && "nt-columns-kept"];
  return (
    <div
      ref={root}
      id={panel}
      {...(tabbed && panel ? { role: "tabpanel", "aria-labelledby": `${panel}-${chosen.id}` } : {})}
      className={[className, ...(columns || [])].filter(Boolean).join(" ") || undefined}
      data-layout={layout.id}
    >
      {printed(sheets.slice(0, Math.max(at, 0)))}
      {sheets.length > 1 && heading(home)}
      {frame
        ? frame(
            <>
              {mainAbove}
              {sideAbove}
            </>,
            tab === home,
          )
        : mainAbove}
      {!frame && sideAbove}
      <div className={textClass} hidden={chosen !== home} data-text-place>
        {text}
      </div>
      {column(tab.main.slice(mainEnd), parts, main!)}
      {column(tab.side.slice(sideEnd), parts, side!)}
      {printed(sheets.slice(at + 1))}
      <TabChange root={root} layout={layout.id} tab={chosen.id} text={chosen === home} onLeaveText={onLeaveText} />
    </div>
  );
}
