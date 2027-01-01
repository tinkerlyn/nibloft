import { queryOptions, type QueryClient } from "@tanstack/react-query";
import type { PageLinkEntry, PageLinks } from "@nibloft/shared";
import { toastError } from "../components/Toasts";
import { api } from "../lib/api";

/** Live events read all of these again (lib/live.ts): a link shows on two pages. */
export const pageLinksKey = (pageId: string) => ["page-links", pageId] as const;

export const pageLinksQuery = (pageId: string) =>
  queryOptions({ queryKey: pageLinksKey(pageId), queryFn: () => api<PageLinks>(`/pages/${pageId}/page-links`) });

/** The changes of the pages that a page has under "Links". Each shows at once; then the lists are read again. */
export function pageLinkChanges(qc: QueryClient, pageId: string) {
  const path = `/pages/${pageId}/page-links`;
  const show = (edit: (links: PageLinkEntry[]) => PageLinkEntry[]) => {
    qc.setQueryData<PageLinks>(pageLinksKey(pageId), (d) => d && { ...d, links: edit(d.links) });
    void qc.invalidateQueries({ queryKey: ["page-links"] });
  };
  return {
    add: async (targetId: string) => {
      const { link } = await api<{ link: PageLinkEntry }>(path, { method: "POST", body: { pageId: targetId } });
      show((links) => [...links.filter(({ id }) => id !== link.id), link]);
      return link;
    },
    remove: async (targetId: string) => {
      try {
        await api(`${path}/${targetId}`, { method: "DELETE" });
        show((links) => links.filter((one) => one.id !== targetId));
      } catch (error) {
        toastError(error);
        // Somebody else may have removed it.
        show((links) => links);
        throw error;
      }
    },
  };
}
