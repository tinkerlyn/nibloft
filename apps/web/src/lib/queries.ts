import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { atLeast } from "@nibloft/shared";
import type { DatabaseData, GroupSummary, PageDetail, PageSummary, UserDirectoryEntry, WorkspaceSummary } from "@nibloft/shared";
import { api, apiWithSource } from "./api";
import { canCacheSavedPage, isQueuedAccessRefusal, observeQueuedPageAccess, useOfflineQueue, withQueuedPage, withQueuedPages } from "./offline";
import { sessionStamp } from "./session-change";

export const keys = {
  workspaces: ["workspaces"] as const,
  pages: (workspaceId: string) => ["pages", workspaceId] as const,
  shared: ["shared"] as const,
  galleryDestinations: ["gallery-destination"] as const,
  page: (id: string) => ["page", id] as const,
  users: ["users"] as const,
  groups: ["groups"] as const,
  favorites: ["favorites"] as const,
};

export function useWorkspaces() {
  return useQuery({ queryKey: keys.workspaces, queryFn: async () => (await api<{ workspaces: WorkspaceSummary[] }>("/workspaces")).workspaces });
}

export const fetchWorkspacePages = async (workspaceId: string) =>
  (await api<{ pages: PageSummary[] }>(`/workspaces/${workspaceId}/pages`)).pages;

export function useWorkspacePages(workspaceId: string) {
  const { pending } = useOfflineQueue();
  return useQuery({
    queryKey: keys.pages(workspaceId),
    queryFn: () => fetchWorkspacePages(workspaceId),
    select: pending ? (pages) => withQueuedPages(pages) : undefined,
  });
}

export function useSharedPages() {
  const { pending } = useOfflineQueue();
  return useQuery({
    queryKey: keys.shared,
    queryFn: async () => (await api<{ pages: (PageSummary & { shared: boolean })[] }>("/pages/shared")).pages,
    select: pending ? (pages) => withQueuedPages(pages) : undefined,
  });
}

/** Use the same label as PageLinkView on copy, without fetching or changing the stored document. */
export function cachedPageTitle(qc: QueryClient, id: string) {
  const state = qc.getQueryState<PageDetail>(keys.page(id));
  if (state?.status === "error") return null;
  return state?.data ? withQueuedPage(state.data).title : undefined;
}

/**
 * Shows a change to a page in its cache once the server has taken it (after the request saving it answered). A reload
 * of the page still in flight may have read it before that, and would put the old values back when it lands, so it is
 * cancelled first (the page keeps its data). It may have been bringing someone else's change, and many saves send no
 * live event of their own to reload the page (cover, width, description, database rows…): a cancelled reload is
 * started again after the cache write. It reads the page after the save, so it can't bring the older values back.
 * Only the page itself is touched, not the queries nested under its key (a file's body).
 */
export async function showSavedPage(qc: QueryClient, id: string, patch: Partial<PageDetail>) {
  if (!canCacheSavedPage(id)) return;
  const stamp = sessionStamp();
  const page = { queryKey: keys.page(id), exact: true };
  const reloading = qc.isFetching(page) > 0;
  await qc.cancelQueries(page);
  if (stamp === sessionStamp() && canCacheSavedPage(id)) qc.setQueryData<PageDetail>(keys.page(id), (current) => current && { ...current, ...patch });
  if (reloading) void qc.invalidateQueries(page);
  // A row's title and icon are also in the databases kept from before: going back to one shows them at once.
  const { title, icon } = patch;
  if (title === undefined && icon === undefined) return;
  qc.setQueriesData<DatabaseData>({ queryKey: ["database"] }, (d) => {
    if (!d?.rows.some((r) => r.id === id)) return;
    const titleProp = d.properties.find((p) => p.type === "title")?.id;
    const values = titleProp && title !== undefined ? { [titleProp]: title } : {};
    const saved = { ...(title !== undefined && { title }), ...(icon !== undefined && { icon }) };
    return { ...d, rows: d.rows.map((r) => (r.id === id ? { ...r, ...saved, values: { ...r.values, ...values } } : r)) };
  });
}

/** Marks the page view's own use of a page (not a link or a tab showing it): live changes reload only those. */
export const PAGE_VIEW = { pageView: true } as const;
export const isPageView = (meta: Record<string, unknown> | undefined) => meta?.pageView === true;

export function usePage(id: string, enabled = true, meta?: typeof PAGE_VIEW) {
  const { pending } = useOfflineQueue();
  return useQuery({
    queryKey: keys.page(id),
    queryFn: async () => {
      const hold = observeQueuedPageAccess(id);
      try {
        const { data, fromOffline } = await apiWithSource<{ page: PageDetail }>(`/pages/${id}`);
        if (!fromOffline && !atLeast(data.page.role, "editor")) hold();
        return data.page;
      } catch (error) {
        if (isQueuedAccessRefusal(error)) hold();
        throw error;
      }
    },
    // Title or icon changed offline shows until the server has it.
    select: pending ? (page) => withQueuedPage(page) : undefined,
    enabled: !!id && enabled,
    meta,
  });
}

/** The current user's starred pages, in their chosen order. */
export function useFavorites() {
  return useQuery({ queryKey: keys.favorites, queryFn: async () => (await api<{ pages: PageSummary[] }>("/favorites")).pages });
}

/** Everyone the user can mention or pick. Not enabled: only what is already loaded, without asking the server. */
export function useUserDirectory(enabled = true) {
  return useQuery({ queryKey: keys.users, queryFn: async () => (await api<{ users: UserDirectoryEntry[] }>("/users")).users, enabled });
}

/** The groups of people, to share with or mention (not for guests, who don't see them). */
export function useGroups(enabled = true) {
  return useQuery({ queryKey: keys.groups, queryFn: async () => (await api<{ groups: GroupSummary[] }>("/groups")).groups, enabled });
}

/** Refreshes everything that shows page lists (sidebar trees, shared section, open pages). */
export function useRefreshPages() {
  const qc = useQueryClient();
  return () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ["pages"] }),
      qc.invalidateQueries({ queryKey: keys.shared }),
      qc.invalidateQueries({ queryKey: ["page"] }),
      qc.resetQueries({ queryKey: keys.galleryDestinations }),
      qc.invalidateQueries({ queryKey: ["trash"] }),
      qc.invalidateQueries({ queryKey: keys.favorites }),
      qc.invalidateQueries({ queryKey: ["library"] }),
      qc.invalidateQueries({ queryKey: ["graph"] }),
    ]);
}
