import { useEffect, useEffectEvent, useId, useRef, useState, type KeyboardEvent } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { t, type SearchResult } from "@nibloft/shared";
import { toastError } from "../components/Toasts";
import { api } from "../lib/api";
import { PageGlyph } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import { pageLinksQuery } from "./pageLinks";
import { Popover } from "./Popover";
import { useSettled } from "./rowSearch";

/**
 * Finds a page to add to the section "Links", by its title or key, among those that the reader can read (the search). It
 * stays open when the server refuses, which is said.
 */
export function PageLinkForm({ pageId, onAdd, onClose }: { pageId: string; onAdd: (targetId: string) => Promise<unknown>; onClose: () => void }) {
  const [query, setQuery] = useState("");
  /** What the arrow keys went to. */
  const [picked, setPicked] = useState<string | null>(null);
  /** Enter was pressed before the search had answered. */
  const [entered, setEntered] = useState(false);
  const [busy, setBusy] = useState(false);
  const base = useId();
  const active = useRef<HTMLDivElement>(null);
  const text = useSettled(query.trim());
  const linked = useQuery(pageLinksQuery(pageId)).data;
  const found = useQuery({
    queryKey: ["page-picker", "link", text],
    queryFn: async ({ signal }) => (await api<{ results: SearchResult[] }>(`/search?q=${encodeURIComponent(text)}&limit=20`, { signal })).results,
    enabled: !!text,
    placeholderData: keepPreviousData,
  });
  // Neither the page itself nor one that is linked with it already, and no file of a page.
  const taken = new Set([pageId, ...(linked?.links ?? []).map(({ id }) => id), ...(linked?.linkedFrom ?? []).map(({ id }) => id)]);
  const pages = text ? (found.data ?? []).filter(({ id, file }) => !file && !taken.has(id)) : [];
  // Enter waits for what belongs to the text.
  const current = text === query.trim() && !found.isPlaceholderData && !found.isFetching;
  const chosen = Math.max(
    0,
    pages.findIndex(({ id }) => id === picked),
  );
  useEffect(() => {
    active.current?.scrollIntoView({ block: "nearest" });
  }, [chosen]);

  const take = async (result: SearchResult | undefined) => {
    if (!result || busy) return;
    setBusy(true);
    try {
      await onAdd(result.id);
      onClose();
    } catch (error) {
      toastError(error);
      setBusy(false);
    }
  };
  const answered = useEffectEvent(() => {
    setEntered(false);
    // Of several, the first is only marked now: nobody has seen yet which one it is.
    if (pages.length === 1) void take(pages[0]);
  });
  useEffect(() => {
    if (entered && current) answered();
  }, [entered, current]);
  const onKeyDown = (event: KeyboardEvent) => {
    const { length } = pages;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setEntered(false);
      if (length) setPicked(pages[(chosen + (event.key === "ArrowDown" ? 1 : length - 1)) % length]!.id);
    } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (event.repeat) return;
      if (current) void take(pages[chosen]);
      else if (query.trim()) setEntered(true);
    }
  };

  return (
    <div data-page-link-form>
      <input
        autoFocus
        value={query}
        role="combobox"
        aria-expanded
        aria-autocomplete="list"
        aria-controls={`${base}-list`}
        aria-activedescendant={pages.length ? `${base}-${chosen}` : undefined}
        aria-label={t("button.searchPage")}
        placeholder={t("button.searchPage")}
        maxLength={200}
        onChange={(event) => {
          setQuery(event.target.value);
          setPicked(null);
          setEntered(false);
        }}
        onKeyDown={onKeyDown}
        className="mb-1 w-full rounded border border-neutral-200 bg-transparent px-2 py-1.5 outline-none focus:border-neutral-400 dark:border-neutral-700"
      />
      <div id={`${base}-list`} role="listbox" aria-label={t("links.pageGroup")} className="max-h-64 overflow-y-auto">
        {pages.map((page, index) => (
          <div
            key={page.id}
            id={`${base}-${index}`}
            role="option"
            aria-selected={index === chosen}
            ref={index === chosen ? active : undefined}
            data-target={page.id}
            onClick={() => void take(page)}
            className={`flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 ${index === chosen ? "bg-neutral-100 dark:bg-neutral-800" : "hover:bg-neutral-50 dark:hover:bg-neutral-800/50"} ${busy ? "opacity-50" : ""}`}
          >
            <span className="shrink-0">
              <PageGlyph icon={page.icon} kind={page.kind} pageType={page.pageType} size={14} fallback="📄" />
            </span>
            {page.key && <span className="shrink-0 tabular-nums text-neutral-500">{page.key}</span>}
            <span className="min-w-0 flex-1 truncate">{pageTitle(page.title)}</span>
            {page.path.length > 0 && <span className="max-w-[40%] shrink-0 truncate text-xs text-neutral-500">{page.path.join(" / ")}</span>}
          </div>
        ))}
      </div>
      {found.isError && <p className="px-2 py-1 text-neutral-500">{t("cell.relatedUnavailable")}</p>}
      {current && !found.isError && !!text && !pages.length && <p className="px-2 py-1 text-neutral-500">{t("search.noResults")}</p>}
    </div>
  );
}

/** The same in a panel of its own, opened from the menu of a page. */
export function AddPageLink({ anchor, ...form }: { anchor: HTMLElement; pageId: string; onAdd: (targetId: string) => Promise<unknown>; onClose: () => void }) {
  return (
    <Popover anchor={anchor} onClose={form.onClose} width={380} align="end">
      <div role="dialog" aria-label={t("links.pageAdd")} data-add-page-link>
        <div className="px-1 pb-1 font-medium">{t("links.pageAdd")}</div>
        <PageLinkForm {...form} />
      </div>
    </Popover>
  );
}
