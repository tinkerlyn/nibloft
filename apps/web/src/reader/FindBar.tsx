import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { t } from "@nibloft/shared";
import type { TextContent } from "pdfjs-dist/types/src/display/api";
import { findAll, pageText, type PageText } from "./text";

/**
 * "Find" in the document: every page's text is read once (in the background, a page at a time), the matches are
 * listed in order, and the current one is shown on its page.
 */
export function useFind(pageCount: number, textContent: (page: number) => Promise<TextContent>, open: boolean, fromPage: () => number) {
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState(new Map<number, [number, number][]>());
  const [done, setDone] = useState(true);
  const [index, setIndex] = useState(-1);
  const texts = useRef(new Map<number, PageText>());
  const input = useRef<HTMLInputElement | null>(null);
  const from = useRef(fromPage);
  from.current = fromPage;

  useEffect(() => {
    const q = query.trim();
    if (!open || !q) {
      setMatches(new Map());
      setIndex(-1);
      setDone(true);
      return;
    }
    let alive = true;
    setDone(false);
    const timer = window.setTimeout(async () => {
      const found = new Map<number, [number, number][]>();
      let first = true;
      const start = from.current();
      for (let page = 0; page < pageCount && alive; page++) {
        let text = texts.current.get(page);
        if (!text) {
          const content = await textContent(page).catch(() => null);
          text = pageText((content?.items ?? []).filter((i): i is { str: string; hasEOL: boolean } & typeof i => "str" in i));
          texts.current.set(page, text);
        }
        const m = findAll(text.text, q);
        if (m.length) found.set(page, m);
        // Shown as they come: the first ones quickly, then every few pages.
        if (alive && (page % 15 === 14 || page === pageCount - 1 || (first && found.size))) {
          const snapshot = new Map(found);
          setMatches(snapshot);
          if (first && snapshot.size) {
            first = false;
            // The first match from the page being read.
            const flat = [...snapshot.entries()].sort((a, b) => a[0] - b[0]).flatMap(([p, ms]) => ms.map(() => p));
            const at = flat.findIndex((p) => p >= start);
            setIndex(at === -1 ? 0 : at);
          }
        }
      }
      if (alive) {
        setDone(true);
        if (!found.size) setIndex(-1);
      }
    }, 200);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [query, open, pageCount, textContent]);

  const flat = useMemo(() => [...matches.entries()].sort((a, b) => a[0] - b[0]).flatMap(([page, ms]) => ms.map((_, i) => ({ page, index: i }))), [matches]);
  const current = index >= 0 && index < flat.length ? flat[index]! : null;
  const step = useCallback((d: 1 | -1) => setIndex((i) => (flat.length ? (i + d + flat.length) % flat.length : -1)), [flat.length]);
  const focus = useCallback(() => requestAnimationFrame(() => input.current?.select()), []);

  return useMemo(
    () => ({ query, setQuery, matches, total: flat.length, index, current, done, next: () => step(1), previous: () => step(-1), focus, input }),
    [query, matches, flat.length, index, current, done, step, focus],
  );
}

export type Find = ReturnType<typeof useFind>;

/** The small field under the bar: the words, "3 / 27", previous, next, close. */
export function FindBar({ find, onClose }: { find: Find; onClose: () => void }) {
  const btn =
    "rounded p-1 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 disabled:opacity-40 dark:hover:bg-neutral-800 dark:hover:text-neutral-200";
  const searching = !!find.query.trim();
  return (
    <div
      className="nt-unfold flex h-10 shrink-0 items-center gap-1 border-b border-neutral-200 bg-white px-3 dark:border-neutral-800 dark:bg-neutral-900"
      role="search"
      data-reader-find
    >
      <input
        ref={find.input}
        autoFocus
        value={find.query}
        onChange={(e) => find.setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            if (e.shiftKey) find.previous();
            else find.next();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
        }}
        placeholder={t("reader.findPlaceholder")}
        aria-label={t("reader.find")}
        className="h-7 min-w-0 flex-1 rounded-md bg-neutral-100 px-2 text-sm outline-none placeholder:text-neutral-400 focus:ring-2 focus:ring-neutral-300 sm:max-w-xs dark:bg-neutral-800 dark:focus:ring-neutral-700"
      />
      <span className="min-w-16 px-1 text-center text-xs text-neutral-500 tabular-nums" aria-live="polite" data-reader-find-count>
        {!searching ? "" : find.total ? `${find.index + 1} / ${find.total}${find.done ? "" : "…"}` : find.done ? t("reader.findNone") : "…"}
      </span>
      <button
        type="button"
        className={btn}
        onClick={find.previous}
        disabled={!find.total}
        title={`${t("reader.findPrevious")} (⇧↵)`}
        aria-label={t("reader.findPrevious")}
      >
        <ChevronUp size={16} />
      </button>
      <button type="button" className={btn} onClick={find.next} disabled={!find.total} title={`${t("reader.findNext")} (↵)`} aria-label={t("reader.findNext")}>
        <ChevronDown size={16} />
      </button>
      <button type="button" className={btn} onClick={onClose} title={t("common.close")} aria-label={t("common.close")}>
        <X size={16} />
      </button>
    </div>
  );
}
