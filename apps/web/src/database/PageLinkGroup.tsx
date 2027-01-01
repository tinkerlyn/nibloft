import { Link } from "react-router-dom";
import { X } from "lucide-react";
import { t, type PageLinkEntry } from "@nibloft/shared";
import { PageGlyph } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import { keyedTitle } from "./blocked";
import { OptionChip } from "./OptionPicker";

export const pageLinkName = ({ title, item }: PageLinkEntry) => keyedTitle({ key: item?.key, title });

interface Props {
  links: PageLinkEntry[];
  /** Left out for who may only read. */
  onRemove?: (link: PageLinkEntry) => void;
}

/** The pages that somebody added to the section "Links". */
export function PageLinkGroup({ links, onRemove }: Props) {
  return (
    <section aria-label={t("links.pageGroup")} className="mt-1" data-link-group="page">
      <h3 className="flex items-center gap-2 py-1 text-xs text-neutral-500">
        <span className="font-medium">{t("links.pageGroup")}</span>
        <span className="tabular-nums">{links.length}</span>
      </h3>
      <ul>
        {links.map((link) => (
          <li key={link.id} className="flex items-center rounded hover:bg-neutral-100 dark:hover:bg-neutral-800" data-page-link={link.id}>
            <Link to={`/page/${link.id}`} className="flex min-w-0 flex-1 items-center gap-2 px-1 py-1.5">
              <span className="shrink-0">
                <PageGlyph icon={link.icon} kind={link.kind} pageType={link.pageType} size={14} fallback="📄" />
              </span>
              {link.item && <span className="shrink-0 tabular-nums text-neutral-500">{link.item.key}</span>}
              <span className="min-w-0 flex-1 truncate">{pageTitle(link.title)}</span>
              {link.item?.status && (
                <span className="flex max-w-[40%] shrink-0">
                  <OptionChip option={link.item.status} status />
                </span>
              )}
            </Link>
            {onRemove && (
              <button
                type="button"
                data-unlink={`page-${link.id}`}
                data-print-hide
                aria-label={t("links.remove", { name: pageLinkName(link), kind: t("links.page") })}
                title={t("links.removeShort")}
                onClick={() => onRemove(link)}
                className="mx-1 shrink-0 rounded p-1 text-neutral-400 hover:bg-neutral-200 hover:text-neutral-800 dark:hover:bg-neutral-700 dark:hover:text-neutral-200"
              >
                <X size={14} aria-hidden />
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
