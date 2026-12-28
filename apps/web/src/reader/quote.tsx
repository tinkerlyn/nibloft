import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FileText } from "lucide-react";
import {
  FILE_QUOTE_NODE,
  hasDocumentBody,
  t,
  type FileInfo,
  type FileQuoteAttrs,
  type PageSummary,
  type ReaderSettings,
  type SearchResult,
} from "@nibloft/shared";
import { api } from "../lib/api";
import { findEditor, insertBlocks } from "../lib/editors";
import { useSidePane } from "../lib/panes";
import { readerKeys } from "../lib/reader";
import { pageTitle } from "../lib/tree";
import { pageIcon } from "../lib/icons";
import { Modal } from "../components/ui";
import { toast } from "../components/Toasts";
import { usePageSummaries } from "../components/TabBar";

/**
 * "Quote to page": a passage of the file goes into a page as a quote block (fileQuote), linked to its annotation. Into
 * the page open in the other pane of the split view when there is one (and the settings say so), otherwise into a page
 * chosen in a small list.
 */
export function useQuoteToPage(info: FileInfo, settings: ReaderSettings, canRead: () => boolean) {
  const side = useSidePane();
  const qc = useQueryClient();
  const pages = usePageSummaries();
  const [asking, setAsking] = useState<FileQuoteAttrs | null>(null);

  const done = (pageId: string) => {
    const title = pageTitle(pages.get(pageId)?.title ?? (pageId === info.page.id ? info.page.title : ""));
    toast({ text: t("reader.quotedIn", { page: title }), link: { label: t("common.open"), to: `/page/${pageId}` } });
    void qc.invalidateQueries({ queryKey: readerKeys.references(info.file.id) });
  };

  /** Into a page: its open editor when it has one (the quote shows at once), through the server otherwise. */
  async function quoteInto(pageId: string, attrs: FileQuoteAttrs) {
    if (!canRead()) return;
    const block = { type: FILE_QUOTE_NODE, attrs };
    const editor = findEditor(pageId, side.pane === "side" ? "main" : "side");
    try {
      if (editor) {
        if (!editor.isEditable || !insertBlocks(editor, [block])) throw new Error();
      } else await api(`/pages/${pageId}/content`, { method: "POST", body: { content: { type: "doc", content: [block] } } });
      done(pageId);
    } catch (e) {
      toast({ text: `${t("reader.quoteFailed")} ${e instanceof Error ? e.message : ""}`.trim(), tone: "error" });
    }
  }

  function quote(attrs: FileQuoteAttrs) {
    if (!canRead()) return;
    const beside = settings.quoteTarget === "side-pane" ? side.otherPageId : null;
    if (beside && findEditor(beside, side.pane === "side" ? "main" : "side")) return void quoteInto(beside, attrs);
    setAsking(attrs);
  }

  const dialog =
    asking && canRead() ? (
      <QuotePageDialog
        info={info}
        pages={pages}
        onPick={(id) => {
          const attrs = asking;
          setAsking(null);
          void quoteInto(id, attrs);
        }}
        onClose={() => setAsking(null)}
      />
    ) : null;

  return { quote, dialog };
}

/** Which page to quote into: the file's own page first, then any page found by its title. */
function QuotePageDialog({
  info,
  pages,
  onPick,
  onClose,
}: {
  info: FileInfo;
  pages: Map<string, PageSummary>;
  onPick: (pageId: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const input = query.trim();
  const rows = useQuery({
    queryKey: ["quote-document-rows", input],
    queryFn: () => api<{ results: SearchResult[] }>(`/search?kind=row&q=${encodeURIComponent(input)}`),
    enabled: input.length > 0,
  });
  const choices = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    const candidates = new Map<string, Pick<PageSummary, "id" | "title" | "icon" | "pageType"> & { kind: string; key?: string }>(pages);
    if (hasDocumentBody(info.page)) candidates.set(info.page.id, info.page);
    for (const result of rows.data?.results ?? []) candidates.set(result.id, result);
    // Also a row found by its key, which the search says with `key`.
    const list = [...candidates.values()].filter((p) => hasDocumentBody(p) && (p.key || pageTitle(p.title).toLocaleLowerCase().includes(q)));
    list.sort((a, b) => (a.id === info.page.id ? -1 : b.id === info.page.id ? 1 : pageTitle(a.title).localeCompare(pageTitle(b.title))));
    return list.slice(0, 50);
  }, [pages, query, info.page, rows.data]);
  const row =
    "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-neutral-100 focus-visible:bg-neutral-100 outline-none dark:hover:bg-neutral-800 dark:focus-visible:bg-neutral-800";
  return (
    <Modal title={t("reader.quoteTitle")} onClose={onClose}>
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && choices[0]) onPick(choices[0].id);
        }}
        placeholder={t("page.moveSearch")}
        aria-label={t("page.moveSearch")}
        className="mb-2 w-full rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-neutral-700 dark:bg-neutral-900"
        data-quote-search
      />
      <div className="max-h-72 overflow-y-auto" data-quote-choices>
        {choices.map((p) => (
          <button key={p.id} type="button" className={row} onClick={() => onPick(p.id)}>
            <span className="w-4 shrink-0 text-center">{pageIcon(p.icon) ?? <FileText size={14} className="inline text-neutral-400" />}</span>
            <span className="truncate">{pageTitle(p.title)}</span>
            {p.id === info.page.id && <span className="ml-auto shrink-0 text-xs text-neutral-400">{t("reader.filePage")}</span>}
          </button>
        ))}
        {choices.length === 0 && <p className="px-2 py-1.5 text-sm text-neutral-500">{t("page.moveNone")}</p>}
      </div>
    </Modal>
  );
}
