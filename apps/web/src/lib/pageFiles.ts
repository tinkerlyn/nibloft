import { queryOptions } from "@tanstack/react-query";
import type { PageFiles } from "@nibloft/shared";
import { api } from "./api";

export const pageFilesKey = (pageId: string) => ["page-files", pageId] as const;

/** The files attached to a page. Read again when the server tells of a change of them (live.ts), never by the clock. */
export const pageFilesQuery = (pageId: string) =>
  queryOptions({
    queryKey: pageFilesKey(pageId),
    queryFn: async () => (await api<PageFiles>(`/pages/${pageId}/attachments`)).files,
    staleTime: 0,
    // What the text shows changes without a word from the server.
    refetchOnWindowFocus: true,
  });
