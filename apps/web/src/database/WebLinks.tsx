import { useState } from "react";
import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { Globe, Pencil, X } from "lucide-react";
import { dateTimeFormat, displayHref, t, type WebLink, type WebLinks, type WebLinkState, type WebLinkTone } from "@nibloft/shared";
import { WebLinkName } from "../components/LateDialogs";
import { toastError } from "../components/Toasts";
import { api } from "../lib/api";
import { rowKey, type RowData } from "./hooks";

/** Without a title, its address. */
export const webLinkName = ({ title, url }: WebLink) => title ?? `${displayHref(url)}${new URL(url).hash}`;

/** Those of a page that is no row: a row's come with the row. */
export const webLinksKey = (pageId: string) => ["web-links", pageId] as const;
export const webLinksQuery = (pageId: string) => queryOptions({ queryKey: webLinksKey(pageId), queryFn: () => api<WebLinks>(`/pages/${pageId}/web-links`) });

/** The changes of a page's web links. Each shows at once; then they are read again, for what others changed. */
export function webLinkChanges(qc: QueryClient, rowId: string) {
  const path = `/pages/${rowId}/web-links`;
  const show = (edit: (links: WebLink[]) => WebLink[]) => {
    qc.setQueryData<RowData>(rowKey(rowId), (d) => {
      if (!d) return d;
      const webLinks = edit(d.webLinks ?? []);
      return { ...d, webLinks: webLinks.length ? webLinks : undefined };
    });
    qc.setQueryData<WebLinks>(webLinksKey(rowId), (d) => d && { ...d, links: edit(d.links) });
    void qc.invalidateQueries({ queryKey: rowKey(rowId) });
    void qc.invalidateQueries({ queryKey: webLinksKey(rowId) });
  };
  return {
    add: async (url: string) => {
      const { link } = await api<{ link: WebLink }>(path, { method: "POST", body: { url } });
      show((links) => [...links.filter(({ id }) => id !== link.id), link]);
      return link;
    },
    rename: async (id: string, title: string) => {
      const { link } = await api<{ link: WebLink }>(`${path}/${id}`, { method: "PATCH", body: { title } });
      show((links) => links.map((one) => (one.id === id ? link : one)));
    },
    remove: async (id: string) => {
      try {
        await api(`${path}/${id}`, { method: "DELETE" });
        show((links) => links.filter((one) => one.id !== id));
      } catch (error) {
        toastError(error);
        // Somebody else may have removed it.
        show((links) => links);
        throw error;
      }
    },
  };
}

interface Props {
  links: WebLink[];
  /** Left out, both of them, for who may only read. */
  onRemove?: (link: WebLink) => void;
  onRename?: (id: string, title: string) => Promise<unknown>;
}

export const TONES: Record<WebLinkTone, string> = {
  gray: "bg-neutral-400",
  green: "bg-green-500",
  yellow: "bg-amber-500",
  red: "bg-red-500",
  purple: "bg-purple-500",
  blue: "bg-blue-500",
};
const DAY = 24 * 60 * 60 * 1000;

/** "PR #41 · merged". When that is from more than a day ago, its tooltip says from when. */
function LinkState({ label, tone, at }: WebLinkState) {
  const old = Date.now() - Date.parse(at) > DAY;
  const from = old ? t("links.stateFrom", { time: dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }).format(new Date(at)) }) : undefined;
  return (
    <span title={from} className="flex max-w-[50%] shrink-0 items-center gap-1.5 text-xs text-neutral-500" data-web-link-state>
      <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${TONES[tone]}`} />
      <span className="truncate">{label}</span>
    </span>
  );
}

const iconButton = "shrink-0 rounded p-1 text-neutral-400 hover:bg-neutral-200 hover:text-neutral-800 dark:hover:bg-neutral-700 dark:hover:text-neutral-200";

/**
 * The web links of a page, in its section "Links". The host is always said, as a title can claim anything; only on a phone it makes room
 * for a state, which comes from a provider that knows the address.
 */
export function WebLinkGroup({ links, onRemove, onRename }: Props) {
  const [renaming, setRenaming] = useState<{ link: WebLink; from: HTMLElement } | null>(null);
  const close = () => {
    renaming?.from.focus();
    setRenaming(null);
  };
  return (
    <section aria-label={t("links.webGroup")} className="mt-1" data-link-group="web">
      <h3 className="flex items-center gap-2 py-1 text-xs text-neutral-500">
        <span className="font-medium">{t("links.webGroup")}</span>
        <span className="tabular-nums">{links.length}</span>
      </h3>
      <ul>
        {links.map((link) => (
          <li key={link.id} className="flex items-center rounded hover:bg-neutral-100 dark:hover:bg-neutral-800" data-web-link={link.id}>
            <a href={link.url} target="_blank" rel="noopener noreferrer" title={link.url} className="flex min-w-0 flex-1 items-center gap-2 px-1 py-1.5">
              <Globe size={14} aria-hidden className="shrink-0 text-neutral-400" />
              <span className="min-w-0 flex-1 truncate">{webLinkName(link)}</span>
              {link.state && <LinkState {...link.state} />}
              {link.title !== null && (
                <span className={`max-w-[40%] shrink-0 truncate text-xs text-neutral-500 ${link.state ? "max-sm:hidden" : ""}`}>
                  {new URL(link.url).host.replace(/^www\./, "")}
                </span>
              )}
            </a>
            {onRename && (
              <button
                type="button"
                data-print-hide
                aria-haspopup="dialog"
                aria-label={`${t("common.rename")}: ${webLinkName(link)}`}
                title={t("common.rename")}
                onClick={(event) => setRenaming({ link, from: event.currentTarget })}
                className={`ml-1 ${iconButton}`}
              >
                <Pencil size={14} aria-hidden />
              </button>
            )}
            {onRemove && (
              <button
                type="button"
                data-unlink={`web-${link.id}`}
                data-print-hide
                aria-label={t("links.remove", { name: webLinkName(link), kind: t("links.web") })}
                title={t("links.removeShort")}
                onClick={() => onRemove(link)}
                className={`mr-1 ${iconButton}`}
              >
                <X size={14} aria-hidden />
              </button>
            )}
          </li>
        ))}
      </ul>
      {renaming && onRename && (
        <WebLinkName link={renaming.link} anchor={renaming.from} onRename={(title) => onRename(renaming.link.id, title)} onClose={close} />
      )}
    </section>
  );
}
