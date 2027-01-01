import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Link2, MessageSquare } from "lucide-react";
import { t, type Backlink } from "@nibloft/shared";
import { usePrinting } from "../lib/print";
import { backlinksQuery } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { PageGlyph } from "../lib/icons";
import { ReadState } from "../database/ReadState";
import { pageLinksQuery } from "../database/pageLinks";

/**
 * "Linked from": the pages that link to or mention this one, and those that have it under their "Links". Hidden when there are
 * none, unless it has a place of its own (`empty`).
 */
export function Backlinks({ pageId, compact = false, empty = false }: { pageId: string; compact?: boolean; empty?: boolean }) {
  const [unfolded, setOpen] = useState(true);
  const open = usePrinting() || unfolded;
  const links = useQuery(backlinksQuery(pageId));
  const added = useQuery(pageLinksQuery(pageId));
  // Once, also where the text of that page links here too.
  const mentioned = new Set(links.data?.map(({ id }) => id));
  const listed: (Partial<Backlink> & Pick<Backlink, "id" | "title" | "icon" | "kind" | "pageType"> & { key?: string; inLinks?: boolean })[] = [
    ...(links.data ?? []),
    ...(added.data?.linkedFrom ?? []).filter(({ id }) => !mentioned.has(id)).map(({ item, ...page }) => ({ ...page, key: item?.key, inLinks: true })),
  ];
  const pending = links.isPending || added.isPending;
  if (!listed.length)
    return empty ? (
      <section className="mt-4 text-sm text-neutral-500" data-backlinks aria-busy={pending} data-print-wait={pending ? "" : undefined}>
        {links.isError ? <ReadState read={links} lost={null} lines={1} /> : <p className={pending ? "invisible" : ""}>{t("backlinks.none")}</p>}
      </section>
    ) : null;
  return (
    <section className={`${compact ? (empty ? "mt-4" : "mt-2") : "mt-12 border-t border-neutral-200 pt-4 dark:border-neutral-800"}`} data-backlinks>
      <button
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex items-center gap-1.5 text-sm font-medium text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200"
      >
        <ChevronRight size={14} className={`transition print:hidden ${open ? "rotate-90" : ""}`} />
        <Link2 size={14} /> {t("backlinks.title", { count: listed.length })}
      </button>
      {open && (
        <ul className="mt-2 space-y-1">
          {listed.map((p) => (
            <li key={p.id}>
              <Link to={`/page/${p.id}${p.comment ? `?comment=${p.comment.threadId}` : ""}`} className="block rounded px-2 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800">
                <span className="flex items-center gap-2 text-sm font-medium">
                  <span className="w-5 shrink-0 text-center">
                    <PageGlyph icon={p.icon} kind={p.kind} pageType={p.pageType} size={16} fallback="📄" />
                  </span>
                  {p.key && <span className="shrink-0 font-normal tabular-nums text-neutral-500">{p.key}</span>}
                  <span className="truncate">{pageTitle(p.title)}</span>
                </span>
                {p.inLinks && <span className="ml-7 block truncate text-xs text-neutral-500">{t("backlinks.inLinks")}</span>}
                {p.excerpt && (
                  <span className="ml-7 block truncate text-xs text-neutral-500">
                    {p.comment && <MessageSquare size={11} role="img" aria-label={t("backlinks.inComment")} className="mr-1 inline align-[-0.1em]" />}
                    {p.excerpt}
                  </span>
                )}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
