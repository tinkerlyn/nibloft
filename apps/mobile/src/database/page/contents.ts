import {
  completeLayout,
  isPropertiesSection,
  layoutSections,
  shownTabs,
  STANDARD_KINDS,
  textTab,
  type LayoutTab,
  type PresentationLayout,
  type PresentationSection,
  type ViewSection,
} from "../../reuse/presentation";
import type { PluginSection } from "../../features/places";
import type { KnownTab } from "../presentation/lastTab";
import type { SectionFolds } from "../presentation/folds";
import type { RowSection } from "../rowSections";

/**
 * What stands on the page of an item, on which tab and where, as on the web (`LayoutSlots`, `PageTabs` and `useRowContents`
 * there). The layouts come complete (`completeLayout`): the stored form is never read.
 */

/**
 * The kinds of sections that the page draws besides properties and links. A tab with nothing else isn't offered, and a section
 * of any other kind is skipped. A new kind gets its place here, in `ItemPart` and in `draw` of `DatabaseRowPage`.
 */
export type DrawnKind = "text" | "comments" | "backlinks" | "files" | "activity" | "view" | "plugin";

/** The section that stands for all properties, on a page whose database has no arrangement. */
export const ALL_PROPERTIES = "properties";
export const STANDARD_LAYOUT: PresentationLayout = {
  id: "standard",
  name: "",
  tabs: [
    {
      id: "standard",
      name: "",
      main: [
        { id: ALL_PROPERTIES, kind: "properties", title: "", folded: false, items: [] },
        ...STANDARD_KINDS.map((kind) => ({ id: kind, kind, title: "", folded: false })),
      ],
      side: [],
    },
  ],
};

/** The page's layout from the one its database stores (null: none), without the sections that aren't for this row. */
export function itemLayout(stored: PresentationLayout | null, absent: readonly string[] = []): PresentationLayout {
  if (!stored) return STANDARD_LAYOUT;
  const layout = completeLayout(stored);
  const rest = (sections: PresentationSection[]) => sections.filter(({ id }) => !absent.includes(id));
  return absent.length ? { ...layout, tabs: layout.tabs.map((tab) => ({ ...tab, main: rest(tab.main), side: rest(tab.side) })) } : layout;
}

export type ItemPart =
  /** Properties of one section. `rest`: also those that no section lists ("More") and the line of the hidden ones. */
  | { kind: "properties"; key: string; sections: RowSection[]; rest: boolean }
  | { kind: "links"; key: string }
  | { kind: "comments" | "backlinks" | "files" | "activity"; key: string; title: string; folded: boolean }
  | { kind: "view"; key: string; section: ViewSection; folded: boolean }
  /** Of a feature of the space, or of a plugin. */
  | { kind: "plugin"; key: string; section: PluginSection; folded: boolean };

type ContentsInput = {
  layout: PresentationLayout;
  /** What the arrangement leaves of the properties (`rowSections`). */
  sections: readonly RowSection[];
  /** How many are hidden. */
  hidden: number;
  /** The section of links has something to show, or somebody may add to it. */
  links: boolean;
  draws: (kind: DrawnKind, section: PresentationSection) => boolean;
  folds: SectionFolds;
  /** The section that had "More" and the hidden ones, while somebody edits: they stay where they are. */
  kept?: string;
  /** The property somebody is at: its section isn't folded over it. */
  edited?: string;
};

/** Also those that "Customise page" lets somebody change here (`presentation/editor.ts`). */
export const drawn: readonly string[] = ["text", "comments", "backlinks", "files", "activity", "view", "plugin"] satisfies DrawnKind[];

export function itemContents({ layout, sections, hidden, links, draws, folds, kept, edited }: ContentsInput) {
  const lists = layoutSections(layout).filter(isPropertiesSection);
  const more = sections.some(({ key }) => key === "more");
  const has = (section: PresentationSection): boolean => {
    if (section.kind === "links") return links;
    if (!isPropertiesSection(section)) return drawn.includes(section.kind) && draws(section.kind as DrawnKind, section);
    return sections.some(({ key }) => key === section.id) || (more && section === lists.at(-1));
  };
  // The hidden ones alone don't keep a tab: they go to the last section on one that has something else.
  const offered = shownTabs(layout, has);
  const place =
    more || layout.tabs.length < 2
      ? lists.at(-1)
      : (lists.findLast((list) => offered.some(({ main, side }) => main.includes(list) || side.includes(list))) ?? lists.at(-1));
  const rest = kept !== undefined && lists.some(({ id }) => id === kept) ? kept : place?.id;
  const shows = (section: PresentationSection) => has(section) || (hidden > 0 && isPropertiesSection(section) && section.id === rest);
  /** The parts of some sections, in their order. `folded`: they start folded, until somebody unfolds them on this iPad. */
  const parts = (from: readonly PresentationSection[], folded = false): ItemPart[] =>
    from.flatMap((section): ItemPart[] => {
      if (section.kind === "text" || !shows(section)) return [];
      if (section.kind === "links") return [{ kind: "links", key: "links" }];
      if (isPropertiesSection(section)) {
        const own = sections
          .filter(({ key }) => key === section.id || (key === "more" && section.id === rest))
          .map((one) =>
            folded && folds[one.key] === undefined && !one.properties.some(({ id }) => id === edited) ? { ...one, headed: true, folded: true } : one,
          );
        return [{ kind: "properties", key: section.id, sections: own, rest: section.id === rest }];
      }
      const { id, title, folded: starts } = section as { id: string; title: string; folded: boolean };
      const isFolded = folds[id] ?? (starts || folded);
      if (section.kind === "view") return [{ kind: "view", key: id, section: section as ViewSection, folded: isFolded }];
      if (section.kind === "plugin") return [{ kind: "plugin", key: id, section: section as PluginSection, folded: isFolded }];
      return [{ kind: section.kind as "comments" | "backlinks" | "files" | "activity", key: id, title, folded: isFolded }];
    });
  return { rest, shows, parts };
}
export type ItemContents = ReturnType<typeof itemContents>;

/** The same tab, or in another layout the one of that name: among `named`, if some of `tabs` don't count there. */
export const sameTab = (tabs: readonly LayoutTab[], known: KnownTab | null | undefined, named = tabs) =>
  known ? (tabs.find(({ id }) => id === known.id) ?? (known.name ? named.find(({ name }) => name === known.name) : undefined)) : undefined;

const isText = ({ kind }: PresentationSection) => kind === "text";

/**
 * Where the parts of a tab stand. The text scrolls by itself while it can be written (`fills`), so everything else on its tab
 * stands above it: in their order, what the layout has below the text after what it has above it, and folded until somebody
 * unfolds it. `wide`: the side column has room beside the main one.
 */
export function tabParts(tab: LayoutTab, home: boolean, { parts }: Pick<ItemContents, "parts">, { fills, wide }: { fills: boolean; wide: boolean }) {
  const at = tab.main.findIndex(isText);
  const above = at < 0 ? tab.main : tab.main.slice(0, at);
  const below = at < 0 ? [] : tab.main.slice(at + 1);
  if (home && fills)
    return { above: [...parts(above), ...parts(below, true), ...(wide ? [] : parts(tab.side, true))], below: [], side: wide ? parts(tab.side) : [] };
  return { above: parts(above), below: [...parts(below), ...(wide ? [] : parts(tab.side))], side: wide ? parts(tab.side) : [] };
}

/** Its name, or its place among the tabs of the layout, from 1. */
export const tabNumber = (layout: PresentationLayout, tab: KnownTab) => layout.tabs.findIndex(({ id }) => id === tab.id) + 1;

/**
 * Which tab is open. `chosen`: what was opened on this page, by a person or because something in the text was asked for; else the
 * one last chosen in this database. In another layout, because the type of the item changed, it is the tab of the same name if that
 * has something to show, else the one with the text. `writing`: somebody types in the text. Who writes goes on writing when the page is
 * rearranged meanwhile: the text's tab stays open wherever that is now.
 */
export function openTab({ layout, contents, chosen, lastTab, writing }: {
  layout: PresentationLayout;
  contents: Pick<ItemContents, "shows">;
  chosen?: KnownTab;
  lastTab?: KnownTab;
  writing: boolean;
}) {
  const home = textTab(layout);
  const offered = shownTabs(layout, contents.shows);
  const tab = writing ? home : chosen ? (sameTab(layout.tabs, chosen, offered) ?? home) : (sameTab(offered, lastTab) ?? offered[0] ?? home);
  return { home, tab, tabs: shownTabs(layout, contents.shows, tab.id) };
}
