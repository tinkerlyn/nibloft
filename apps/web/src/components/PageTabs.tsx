import { Component, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { t } from "@nibloft/shared";
import { shownTabs, textTab, type LayoutTab } from "@nibloft/shared/page-arrangement";
import type { PresentationLayout, PresentationSection } from "@nibloft/shared/presentation";

/**
 * The tabs of a page (docs/ARCHITECTURE.md, "The page of an item"). Which one is open is in the address (`?tab=`), and what was
 * last chosen is kept in this browser for each database. An address that names a place in the text (`#block-…`, `#task-…`,
 * `#find=…`) or a comment opens the tab with the text, in the same render, before the editor scrolls to it.
 */

const TAB_KEY = "nibloft-page-tab-";
type Known = Pick<LayoutTab, "id" | "name">;

function lastTab(databaseId: string): Known | null {
  try {
    const kept = JSON.parse(localStorage.getItem(TAB_KEY + databaseId) ?? "null") as Known | null;
    return typeof kept?.id === "string" ? kept : null;
  } catch {
    return null;
  }
}
function keepTab(databaseId: string, { id, name }: Known) {
  try {
    localStorage.setItem(TAB_KEY + databaseId, JSON.stringify({ id, name }));
  } catch {
    // Private browsing: not remembered.
  }
}

/** The one of that name in another layout. A tab without a name has none. */
const namedAs = (tabs: readonly LayoutTab[], { name }: Known) => (name ? tabs.find((tab) => tab.name === name) : undefined);
/** The same tab, or in another layout the one of that name. */
const sameTab = (tabs: readonly LayoutTab[], known: Known | null | undefined) =>
  known ? (tabs.find(({ id }) => id === known.id) ?? namedAs(tabs, known)) : undefined;

/** Its name, or "Tab 2" by its place in the layout. */
export const tabName = (layout: PresentationLayout, { id, name }: Known) =>
  name || t("page.tabNumber", { number: layout.tabs.findIndex((tab) => tab.id === id) + 1 });

export interface PageTabsInput {
  layout: PresentationLayout;
  /** Whether a section has something to show for this row. */
  shows: (section: PresentationSection) => boolean;
  /** Whether that is known. Until then a tab is taken as asked for, and nothing of it is on the page yet. */
  ready: boolean;
  /** Whose last tab is remembered. Null: a page that is no row. */
  databaseId: string | null;
  /** The page. Who is writing in its text stays with that when somebody else moves it to another tab: what isn't saved yet is kept. */
  page: RefObject<HTMLElement | null>;
  /** The tab where a comment is shown that the address names (`?comment=`). Else the one with the text. */
  commentsTab?: LayoutTab;
}

/** Also in a note on a passage of a file, which is drawn over the page. */
function writesInText(page: HTMLElement | null) {
  const { activeElement } = document;
  return !!activeElement && (!!page?.querySelector("[data-text-place]")?.contains(activeElement) || !!activeElement.closest("[data-reader-floating]"));
}

export function usePageTabs({ layout, shows, ready, databaseId, page, commentsTab }: PageTabsInput) {
  const location = useLocation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const home = textTab(layout);
  const asked = params.get("tab");
  // The page takes a comment out of the address once it has seen it, which may be before the tabs are known.
  const [early, setEarly] = useState(false);
  const forComment = params.has("comment") || early;
  if (early === ready && forComment) setEarly(!ready);
  const wanted = forComment ? (commentsTab ?? home) : location.hash ? home : undefined;
  const request = `${location.key} ${location.hash} ${asked} ${forComment}`;
  const [state, setState] = useState<{ request: string; open: Known | null; layout: PresentationLayout; home: string }>({
    request: "",
    open: null,
    layout,
    home: home.id,
  });

  const offered = ready ? shownTabs(layout, shows) : layout.tabs;
  const askedFor = wanted ?? (asked ? sameTab(offered, { id: asked, name: "" }) : undefined);
  let tab = state.open
    ? // The layout of another type, whoever changed that: only a name says that two tabs are for the same.
      ((state.layout.id === layout.id ? sameTab(layout.tabs, state.open) : namedAs(offered, state.open)) ?? home)
    : (askedFor ?? (databaseId ? sameTab(offered, lastTab(databaseId)) : undefined) ?? offered[0]!);
  if (state.open && request !== state.request && askedFor) tab = askedFor;
  // Somebody rearranged the page: who is writing goes on writing.
  if (state.open && layout !== state.layout && tab !== home && state.open.id === state.home && writesInText(page.current)) tab = home;
  if (ready && (state.request !== request || state.open?.id !== tab.id || state.open.name !== tab.name || state.layout !== layout))
    setState({ request, open: { id: tab.id, name: tab.name }, layout, home: home.id });

  const tabs = ready ? shownTabs(layout, shows, tab.id) : layout.tabs;
  const single = tabs.length < 2;
  // The address says which tab is open, for whoever copies it. A place in the text goes when the text is left.
  const hash = tab === home ? location.hash : "";
  useEffect(() => {
    if (!ready || single || forComment || (asked === tab.id && hash === location.hash)) return;
    const search = new URLSearchParams(location.search);
    search.set("tab", tab.id);
    navigate({ search: `?${search}`, hash }, { replace: true, state: location.state });
  }, [ready, single, forComment, asked, tab.id, hash, location, navigate]);

  const open = (next: LayoutTab) => setState({ request, open: { id: next.id, name: next.name }, layout, home: home.id });
  return {
    layout,
    /** Those to choose from. With one there is no bar. */
    tabs,
    single,
    tab,
    /** The one with the text. */
    home,
    /** By a person: remembered. */
    choose(next: LayoutTab) {
      if (databaseId) keepTab(databaseId, next);
      open(next);
    },
    open,
    openText: () => tab !== home && open(home),
  };
}
export type PageTabs = ReturnType<typeof usePageTabs>;

/** The row of tabs. It scrolls sideways where they don't fit. `panel`: the id of what it changes. */
export function PageTabBar({
  tabs: { layout, tabs, tab: open, single, choose },
  panel,
  className = "",
}: {
  tabs: PageTabs;
  panel: string;
  className?: string;
}) {
  const bar = useRef<HTMLDivElement>(null);
  // The open one can be seen, without scrolling the page.
  useLayoutEffect(() => {
    const row = bar.current;
    const button = row?.querySelector<HTMLElement>("[aria-selected=true]");
    if (!row || !button) return;
    const left = button.offsetLeft - row.offsetLeft;
    if (left < row.scrollLeft || left + button.offsetWidth > row.scrollLeft + row.clientWidth) row.scrollLeft = left - 24;
  }, [open.id, single]);
  if (single) return null;
  const onKeyDown = (event: KeyboardEvent) => {
    const at = tabs.indexOf(open);
    const to = { ArrowRight: (at + 1) % tabs.length, ArrowLeft: (at || tabs.length) - 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (to === undefined || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    choose(tabs[to]!);
    bar.current?.querySelectorAll<HTMLElement>("[role=tab]")[to]?.focus({ preventScroll: true });
  };
  return (
    <div
      ref={bar}
      role="tablist"
      aria-label={t("page.tabs")}
      onKeyDown={onKeyDown}
      className={`nt-page-tabs flex overflow-x-auto border-b border-neutral-200 text-sm dark:border-neutral-800 ${className}`}
      data-page-tabs
      data-print-hide
    >
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          id={`${panel}-${tab.id}`}
          aria-selected={tab === open}
          aria-controls={panel}
          tabIndex={tab === open ? 0 : -1}
          onClick={() => choose(tab)}
          className={`max-w-60 shrink-0 truncate border-b-2 px-3 py-2 outline-none focus-visible:bg-neutral-100 dark:focus-visible:bg-neutral-800 ${
            tab === open
              ? "border-neutral-800 font-medium text-neutral-900 dark:border-neutral-200 dark:text-neutral-100"
              : "border-transparent text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200"
          }`}
        >
          {tabName(layout, tab)}
        </button>
      ))}
    </div>
  );
}
export const usePanelId = () => useId();

interface ChangeProps {
  root: RefObject<HTMLElement | null>;
  /** The id of the layout. Another one has other tabs: the page stays scrolled as it is. */
  layout: string;
  tab: string;
  /** Whether the text is on the open tab. */
  text: boolean;
  /** Closes what the text has open over the page. */
  onLeaveText?: (place: HTMLElement) => void;
}
type Before = { left: boolean; top: number } | null;

/**
 * What has to happen around a change of tabs, in the one place that all ways to it pass: a click, a key, a link, somebody else's
 * new arrangement. Before the text is hidden, its menus are closed and it loses the focus, so that the next keys don't go into
 * it. Each tab is scrolled to where it was left; a place that the address asks for is scrolled to after that, by the editor.
 */
export class TabChange extends Component<ChangeProps> {
  private readonly tops = new Map<string, number>();

  private scroller() {
    const root = this.props.root.current;
    return root?.querySelector<HTMLElement>("[data-tab-scroller]") ?? root?.closest<HTMLElement>("[data-pane-scroller]");
  }

  override getSnapshotBeforeUpdate(before: ChangeProps): Before {
    const { root, layout, tab, text, onLeaveText } = this.props;
    const leaves = before.text && !text;
    if ((before.tab === tab || before.layout !== layout) && !leaves) return null;
    const top = this.scroller()?.scrollTop ?? 0;
    this.tops.set(before.tab, top);
    const place = leaves ? root.current?.querySelector<HTMLElement>("[data-text-place]") : null;
    if (!place) return { left: false, top };
    onLeaveText?.(place);
    const { activeElement } = document;
    const left = place.contains(activeElement);
    if (left) (activeElement as HTMLElement).blur();
    // Safari goes on typing at the selection, wherever the focus is. The editor has its own copy of it, for coming back.
    const selection = getSelection();
    if (selection?.anchorNode && place.contains(selection.anchorNode)) selection.removeAllRanges();
    return { left, top };
  }

  override componentDidUpdate(before: ChangeProps, _: unknown, was: Before) {
    if (!was) return;
    const root = this.props.root.current;
    const bar = root?.parentElement?.querySelector<HTMLElement>("[data-page-tabs]");
    const scroller = this.scroller();
    if (scroller && before.tab !== this.props.tab && before.layout === this.props.layout) {
      // The first time, the tabs stay where they are, or come to the top when they were scrolled past.
      const barTop = bar && scroller.contains(bar) ? scroller.scrollTop + bar.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 48 : 0;
      scroller.scrollTo({ top: this.tops.get(this.props.tab) ?? Math.min(was.top, Math.max(0, barTop)), behavior: "instant" });
    }
    if (was.left) bar?.querySelector<HTMLElement>("[aria-selected=true]")?.focus({ preventScroll: true });
  }

  override render() {
    return null;
  }
}
