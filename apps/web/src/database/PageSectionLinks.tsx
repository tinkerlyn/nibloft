import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { atLeast, t, type PageDetail, type PageLinkEntry, type WebLink } from "@nibloft/shared";
import { AddLink } from "../components/LateDialogs";
import { leaveLink } from "./leaveLink";
import { PageLinkGroup, pageLinkName } from "./PageLinkGroup";
import { pageLinkChanges, pageLinksQuery } from "./pageLinks";
import { WebLinkGroup, webLinkChanges, webLinkName, webLinksQuery } from "./WebLinks";

/**
 * The section "Links" of a page that is no item: the pages and web links added to it. It is there once it has one; the menu
 * of the page is the way to the first.
 */
export function PageSectionLinks({ page }: { page: Pick<PageDetail, "id" | "role" | "locked" | "template"> }) {
  const qc = useQueryClient();
  const webLinks = useQuery(webLinksQuery(page.id)).data?.links ?? [];
  const pages = useQuery(pageLinksQuery(page.id)).data?.links ?? [];
  const [from, setFrom] = useState<HTMLElement | null>(null);
  const [said, setSaid] = useState("");
  const section = useRef<HTMLElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  if (!webLinks.length && !pages.length) return null;

  const edits = atLeast(page.role, "editor") && !page.locked;
  // A template would give them to no page made from it.
  const adds = edits && !page.template;
  const web = webLinkChanges(qc, page.id);
  const other = pageLinkChanges(qc, page.id);
  const sayWeb = (key: "links.linked" | "links.removed", link: WebLink) => setSaid(t(key, { name: webLinkName(link), kind: t("links.web") }));
  const sayPage = (key: "links.linked" | "links.removed", link: PageLinkEntry) => setSaid(t(key, { name: pageLinkName(link), kind: t("links.page") }));
  const leave = (link: string) => leaveLink(section.current, link, addButton.current);
  const removeWeb = (link: WebLink) => {
    leave(`web-${link.id}`);
    sayWeb("links.removed", link);
    void web.remove(link.id).catch(() => setSaid(""));
  };
  const removePage = (link: PageLinkEntry) => {
    leave(`page-${link.id}`);
    sayPage("links.removed", link);
    void other.remove(link.id).catch(() => setSaid(""));
  };
  return (
    <section ref={section} aria-label={t("links.title")} className="mt-4 text-sm" data-links>
      <div className="flex min-h-8 items-center justify-between gap-2">
        <h2 className="font-medium text-neutral-500">{t("links.title")}</h2>
        {adds && (
          <button
            ref={addButton}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={!!from}
            onClick={(event) => setFrom(from ? null : event.currentTarget)}
            data-print-hide
            className="flex items-center gap-1 rounded px-2 py-1 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 aria-expanded:bg-neutral-100 dark:hover:bg-neutral-800 dark:hover:text-neutral-200 dark:aria-expanded:bg-neutral-800"
          >
            <Plus size={14} aria-hidden /> {t("links.addLink")}
          </button>
        )}
      </div>
      <p className="sr-only" aria-live="polite">
        {said}
      </p>
      {pages.length > 0 && <PageLinkGroup links={pages} {...(edits && { onRemove: removePage })} />}
      {webLinks.length > 0 && <WebLinkGroup links={webLinks} {...(edits && { onRemove: removeWeb, onRename: web.rename })} />}
      {from && adds && (
        <AddLink
          pageId={page.id}
          anchor={from}
          actions={{
            addPage: async (targetId) => sayPage("links.linked", await other.add(targetId)),
            addWeb: async (url) => sayWeb("links.linked", await web.add(url)),
          }}
          onClose={() => {
            from.focus();
            setFrom(null);
          }}
        />
      )}
    </section>
  );
}
