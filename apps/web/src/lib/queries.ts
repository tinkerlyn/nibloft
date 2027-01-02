import { useCallback, useSyncExternalStore } from "react";
import { queryOptions, useQuery, useQueryClient, type Query, type QueryClient } from "@tanstack/react-query";
import { atLeast, roleOfRow } from "@nibloft/shared";
import type {
  Backlink,
  DatabaseData,
  FavoriteView,
  GroupSummary,
  LibraryPage,
  LinkedPages,
  KeyedItem,
  PageDetail,
  PageGraph,
  PageSummary,
  UserDirectoryEntry,
  WorkspaceSummary,
} from "@nibloft/shared";
import type { PresentationState } from "@nibloft/shared/presentation";
import { keepWithPage } from "../database/presentation";
import { LINK_LOOKUP_MAX } from "@nibloft/shared";
import type { ItemMark } from "@nibloft/shared/link-kinds";
import { api, ApiError, apiWithSource, isOfflineError } from "./api";
import { setSpaceFeatures } from "./features";
import { liveStream } from "./live-stream";
import { canCacheSavedPage, isQueuedAccessRefusal, observeQueuedPageAccess, useOfflineQueue, withQueuedPage, withQueuedPages } from "./offline";
import { noteRead, readSince } from "./reads";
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
  favoriteViews: ["favorite-views"] as const,
};

/**
 * How long an answer is used again without asking the server: every screen, button and link that shows it would
 * otherwise ask again as it appears. Live events and the person's own changes invalidate what they change before that.
 */
const MINUTE = 60_000;
/**
 * The page lists: each change to them sends an event, so while the stream is up they only go out of date by it. Not a
 * list read before the stream was up: nothing told about the changes in between.
 */
const listFreshness = ({ state }: { state: { dataUpdatedAt: number } }) =>
  liveStream.connected && state.dataUpdatedAt >= liveStream.since ? 5 * MINUTE : 10_000;

export function useWorkspaces() {
  return useQuery({
    queryKey: keys.workspaces,
    queryFn: async () => {
      const { workspaces } = await api<{ workspaces: WorkspaceSummary[] }>("/workspaces");
      setSpaceFeatures(workspaces);
      return workspaces;
    },
    // An event tells about access and names, not about an icon or the order chosen on another device.
    staleTime: MINUTE,
  });
}

export const workspacePagesQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: keys.pages(workspaceId),
    queryFn: async () => (await api<{ pages: PageSummary[] }>(`/workspaces/${workspaceId}/pages`)).pages,
    staleTime: listFreshness,
  });

export function useWorkspacePages(workspaceId: string) {
  const { pending } = useOfflineQueue();
  return useQuery({
    ...workspacePagesQuery(workspaceId),
    select: pending ? (pages) => withQueuedPages(pages) : undefined,
  });
}

export function useSharedPages() {
  const { pending } = useOfflineQueue();
  return useQuery({
    queryKey: keys.shared,
    queryFn: async () => (await api<{ pages: (PageSummary & { shared: boolean })[] }>("/pages/shared")).pages,
    staleTime: listFreshness,
    select: pending ? (pages) => withQueuedPages(pages) : undefined,
  });
}

const listed = new WeakMap<QueryClient, { lists: PageSummary[][]; pages: Map<string, PageSummary> }>();

/** The pages in the lists the sidebar already has, by id (rows are in none). Built again only when a list changes. */
function listedPages(qc: QueryClient) {
  const lists = [qc.getQueryData<PageSummary[]>(keys.shared), ...qc.getQueriesData<PageSummary[]>({ queryKey: ["pages"] }).map(([, list]) => list)].filter(
    (list) => list !== undefined,
  );
  const last = listed.get(qc);
  if (last && last.lists.length === lists.length && lists.every((list, i) => list === last.lists[i])) return last.pages;
  const pages = new Map(lists.flat().map((page) => [page.id, page]));
  listed.set(qc, { lists, pages });
  return pages;
}

/** A page's title and icon from those lists, following them; `loading` while a first list is on its way. */
export function useListedPage(id: string) {
  const qc = useQueryClient();
  const { pending } = useOfflineQueue();
  const isList = (query: Query) => ["workspaces", "pages", "shared"].includes(String(query.queryKey[0]));
  const subscribe = useCallback((listener: () => void) => qc.getQueryCache().subscribe(({ query }) => isList(query) && listener()), [qc]);
  const find = () => listedPages(qc).get(id);
  const page = useSyncExternalStore(subscribe, find, find);
  const awaited = () => qc.isFetching({ predicate: (query) => isList(query) && query.state.data === undefined }) > 0;
  const loading = useSyncExternalStore(subscribe, awaited, awaited);
  return { page: page && pending ? withQueuedPages([page])[0] : page, loading };
}

/** What is already known of a page not loaded yet, from the lists or the database it was picked in. */
export function knownPage(qc: QueryClient, id: string) {
  const pages = listedPages(qc);
  const page = pages.get(id) ?? qc.getQueryData<PageSummary[]>(keys.favorites)?.find((favorite) => favorite.id === id);
  let known: Pick<PageSummary, "id" | "title" | "icon" | "kind" | "pageType" | "parentId"> | undefined = page;
  let role: string | undefined = page && qc.getQueryData<WorkspaceSummary[]>(keys.workspaces)?.find((space) => space.id === page.workspaceId)?.role;
  if (!known) {
    for (const [, database] of qc.getQueriesData<DatabaseData>({ queryKey: ["database"] })) {
      const row = database?.rows.find((item) => item.id === id);
      if (!row) continue;
      known = { ...row, kind: "row", parentId: database!.id };
      role = roleOfRow(database!, row);
      break;
    }
  }
  if (!known) return;
  const breadcrumb: PageSummary[] = [];
  for (let above = pages.get(known.parentId ?? ""); above && !breadcrumb.includes(above); above = pages.get(above.parentId ?? "")) breadcrumb.unshift(above);
  return { ...withQueuedPages([known])[0]!, breadcrumb, editable: ["owner", "full", "editor"].includes(role ?? "") };
}
export type KnownPage = NonNullable<ReturnType<typeof knownPage>>;

/** Whether it is a list of pages (a space's, shared, favorites) with this page in it. */
const listsPage = ({ queryKey, state }: Query, id: string) =>
  ["pages", "shared", "favorites"].includes(String(queryKey[0])) && Array.isArray(state.data) && (state.data as PageSummary[]).some((page) => page.id === id);

/** Use the same label as PageLinkView on copy, without fetching or changing the stored document. */
export function cachedPageTitle(qc: QueryClient, id: string) {
  const listed = listedPages(qc).get(id);
  const state = qc.getQueryState<PageDetail>(keys.page(id));
  if (!listed && state?.status === "error") return null;
  let linked: LinkedPage | null | undefined;
  for (const [, links] of qc.getQueriesData<LinkMap>({ predicate: isLinkedPages })) linked ??= links?.get(id);
  const page = listed ?? state?.data ?? linked;
  return page && linkLabel(withQueuedPages([page])[0]!.title, linked?.item?.key);
}

/** What a link reads as in plain text: the key of an item comes before its title. */
export const linkLabel = (title: string, key?: string) => (key ? `${key} ${title}`.trimEnd() : title);

/**
 * Shows a change to a page in its cache once the server has taken it (after the request saving it answered). A reload
 * of the page still in flight may have read it before that, and would put the old values back when it lands, so it is
 * cancelled first (the page keeps its data). It may have been bringing someone else's change, and many saves send no
 * live event of their own to reload the page (cover, width, description, database rows…): a cancelled reload is
 * started again after the cache write. It reads the page after the save, so it can't bring the older values back.
 * Only the page itself is touched, not the queries nested under its key (a file's body), and its title and icon in
 * the lists that hold it.
 * `since` (readMark) was taken when the save was sent: a reload that landed after it may have brought someone else's
 * newer value, which this one covers, so the page is read once more.
 */
export async function showSavedPage(qc: QueryClient, id: string, patch: Partial<PageDetail>, since = Infinity) {
  if (!canCacheSavedPage(id)) return;
  const stamp = sessionStamp();
  const page = { queryKey: keys.page(id), exact: true };
  const reloading = qc.isFetching(page) > 0 || readSince(page.queryKey, since);
  const shown = { ...(patch.title !== undefined && { title: patch.title }), ...(patch.icon !== undefined && { icon: patch.icon }) };
  const lists = Object.keys(shown).length ? qc.getQueryCache().findAll({ predicate: (query) => listsPage(query, id) }) : [];
  const outdated = lists.filter(({ state }) => state.isInvalidated || state.fetchStatus !== "idle");
  await Promise.all([qc.cancelQueries(page), qc.cancelQueries({ predicate: (query) => lists.includes(query) })]);
  if (stamp === sessionStamp() && canCacheSavedPage(id)) {
    qc.setQueryData<PageDetail>(keys.page(id), (current) => current && { ...current, ...patch });
    // As old as before: this says nothing of the other pages in the list.
    for (const { queryKey, state } of lists)
      qc.setQueryData<PageSummary[]>(queryKey, (list) => list?.map((page) => (page.id === id ? { ...page, ...shown } : page)), {
        updatedAt: state.dataUpdatedAt,
      });
  }
  if (Object.keys(shown).length)
    qc.setQueriesData<LinkMap>({ predicate: isLinkedPages }, (linked) => {
      const page = linked?.get(id);
      return page ? new Map(linked).set(id, { ...page, ...shown }) : linked;
    });
  if (outdated.length) void qc.invalidateQueries({ predicate: (query) => outdated.includes(query) });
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

/** A page's detail. Reading it is not opening it: the page view says when a page is opened (pages/PagePage.tsx). */
export const pageQuery = (id: string) =>
  queryOptions({
    queryKey: keys.page(id),
    queryFn: async ({ client }) => {
      const hold = observeQueuedPageAccess(id);
      try {
        const { data, fromOffline } = await apiWithSource<{ page: PageDetail; presentation?: PresentationState }>(`/pages/${id}`);
        if (!fromOffline && !atLeast(data.page.role, "editor")) hold();
        noteRead(keys.page(id));
        // There before the page is, whose first drawing needs it.
        if (data.presentation && data.page.parentId) keepWithPage(client, data.page.parentId, id, data.presentation);
        return data.page;
      } catch (error) {
        if (isQueuedAccessRefusal(error)) hold();
        throw error;
      }
    },
    // Short: others' changes to the cover, width or description send no event. A row is always asked for again: its
    // title and icon also change in its database's table, which says nothing here. So is any page while the event
    // stream is down: nothing would tell that it is no longer shared.
    staleTime: ({ state }) => (state.data?.kind === "row" || !liveStream.connected ? 0 : 10_000),
    // A page opened earlier shows at once, and is read again behind.
    gcTime: 30 * MINUTE,
  });

export function usePage(id: string, enabled = true, meta?: typeof PAGE_VIEW) {
  const { pending } = useOfflineQueue();
  return useQuery({
    ...pageQuery(id),
    // Title or icon changed offline shows until the server has it.
    select: pending ? (page) => withQueuedPage(page) : undefined,
    enabled: !!id && enabled,
    meta,
  });
}

/** A page that a text links to, with the key and the status of an item. */
type LinkedPage = PageSummary & { item?: ItemMark };
/** By id; null for one that isn't there for this person. */
type LinkMap = Map<string, LinkedPage | null>;

/** What a page links to, except those of the sidebar's lists: read once for all the links of the text. */
const linkedPagesKey = (pageId: string) => [...keys.page(pageId), "links"] as const;
export const isLinkedPages = ({ queryKey }: Pick<Query, "queryKey">) => queryKey[0] === "page" && queryKey[2] === "links";
/** The texts read that link to a row of a database: what their links show changes with it. */
export const linksToRowsOf =
  (databaseId: string) =>
  (query: Query): boolean =>
    isLinkedPages(query) && [...((query.state.data as LinkMap | undefined)?.values() ?? [])].some((page) => page?.item && page.parentId === databaseId);
/** The `source` of the links in the comments of a page. They aren't those of its text: `/pages/<id>/comments/links`. */
export const linksInComments = (pageId: string) => `${pageId}/comments`;
async function readLinks(pageId: string, ids?: string[]): Promise<LinkMap> {
  // A copy kept for offline use may be from before items came with it.
  const { pages, unavailable, items = {} } = await api<LinkedPages>(`/pages/${pageId}/links${ids ? `?ids=${ids.join()}` : ""}`);
  return new Map([...pages.map((page) => [page.id, { ...page, item: items[page.id] }] as const), ...unavailable.map((id) => [id, null] as const)]);
}
const linkedPagesQuery = (pageId: string) =>
  queryOptions({
    queryKey: linkedPagesKey(pageId),
    queryFn: () => readLinks(pageId),
    // As a page's own detail: what is renamed elsewhere may send no event.
    staleTime: () => (liveStream.connected ? 10_000 : 0),
    gcTime: 30 * MINUTE,
  });

/** Adds what is known of links written since the text was read. As old as before: this says nothing of the others. */
function addLinks(qc: QueryClient, source: string, found: LinkMap) {
  const key = linkedPagesKey(source);
  qc.setQueryData<LinkMap>(key, (links) => links && new Map([...links, ...found]), { updatedAt: qc.getQueryState(key)?.dataUpdatedAt });
}

/** Items found by their keys show at once what they are when their links are put in the text of `source`. */
export const knowLinkedItems = (qc: QueryClient, source: string, found: KeyedItem[]) =>
  addLinks(qc, source, new Map(found.map(({ page, item }) => [page.id, { ...page, item: item ?? undefined }])));

const newLinks = new Map<string, { ids: Set<string>; answer: Promise<LinkMap> }>();
/** Links written since are asked for together: somebody may paste many at once. */
function readNewLink(qc: QueryClient, source: string, id: string): Promise<LinkedPage | null> {
  let batch = newLinks.get(source);
  if (!batch || batch.ids.size >= LINK_LOOKUP_MAX) {
    const ids = new Set<string>();
    const answer = new Promise((resolve) => setTimeout(resolve, 20)).then(async () => {
      if (newLinks.get(source)?.ids === ids) newLinks.delete(source);
      const found = await readLinks(source, [...ids]);
      addLinks(qc, source, found);
      return found;
    });
    newLinks.set(source, (batch = { ids, answer }));
  }
  batch.ids.add(id);
  return batch.answer.then((found) => found.get(id) ?? null);
}

/**
 * A page that a text links to: null when it isn't there for this person, undefined while that isn't known. `source` is
 * the page the text belongs to; without one, only the lists are looked at. A link written a moment ago may not be in the
 * answer for it: it is asked for with the others written since. The lists know nothing of an item's key and status.
 * `loading`: more may be known in a moment, if only the key.
 */
export function useLinkedPage(
  id: string,
  source: string | undefined,
): { page: Pick<LinkedPage, "title" | "icon" | "kind" | "pageType" | "item"> | null | undefined; loading: boolean } {
  const qc = useQueryClient();
  const { pending } = useOfflineQueue();
  const { page: listed, loading: listing } = useListedPage(id);
  const asks = !!id && !!source && (!listed || listed.kind === "row");
  const ask = asks && !listing;
  const links = useQuery({ ...linkedPagesQuery(source ?? ""), enabled: ask });
  const linked = links.data?.get(id);
  const added = useQuery({
    queryKey: [...keys.page(source ?? ""), "new-link", id],
    queryFn: () => readNewLink(qc, source!, id),
    enabled: ask && linked === undefined && !links.isFetching && !links.isPending,
    staleTime: 10_000,
  });
  const loading = asks && (listing || (linked === undefined && added.data === undefined && (links.isFetching || added.isFetching)));
  if (!id) return { page: null, loading };
  let found: LinkedPage | null | undefined = linked === undefined ? added.data : linked;
  if (found === undefined && added.isError && !isOfflineError(added.error)) found = null;
  if (found === undefined) {
    // Until the answer is there: a page made or opened a moment ago is known already.
    const opened = qc.getQueryState<PageDetail>(keys.page(id));
    if (opened?.status === "success") found = opened.data;
  }
  if (found) return { page: pending ? withQueuedPages([found])[0]! : found, loading };
  return { page: listed ?? found, loading };
}

/** The pages that link to or mention this one. */
export const backlinksQuery = (pageId: string) =>
  queryOptions({
    queryKey: ["backlinks", pageId],
    queryFn: async () => (await api<{ pages: Backlink[] }>(`/pages/${pageId}/backlinks`)).pages,
    staleTime: 0,
  });

export const libraryQuery = queryOptions({ queryKey: ["library"], queryFn: async () => (await api<{ pages: LibraryPage[] }>("/pages/all")).pages });

export const isNotFound = (error: unknown) => error instanceof ApiError && error.status === 404;

/**
 * Reads what belongs to a module. "Not found" can mean that the module was switched off while the app is open: the list of
 * plugins is read again, which takes the feature off the screen.
 */
export const moduleQuery =
  <T>(path: string) =>
  ({ client }: { client: QueryClient }) =>
    api<T>(path).catch((error: unknown) => {
      if (isNotFound(error)) void client.invalidateQueries({ queryKey: ["plugins"] });
      throw error;
    });

export const graphQuery = queryOptions({ queryKey: ["graph"], queryFn: moduleQuery<PageGraph>("/pages/graph") });

/** The current user's starred pages, in their chosen order. */
export function useFavorites() {
  return useQuery({ queryKey: keys.favorites, queryFn: async () => (await api<{ pages: PageSummary[] }>("/favorites")).pages, staleTime: MINUTE });
}

/** The saved views the user starred that they can open, in their chosen order. */
export function useFavoriteViews() {
  return useQuery({ queryKey: keys.favoriteViews, queryFn: async () => (await api<{ views: FavoriteView[] }>("/favorite-views")).views, staleTime: MINUTE });
}

/** Everyone the user can mention or pick. Not enabled: only what is already loaded, without asking the server. */
export function useUserDirectory(enabled = true) {
  return useQuery({ queryKey: keys.users, queryFn: async () => (await api<{ users: UserDirectoryEntry[] }>("/users")).users, enabled, staleTime: MINUTE });
}

/** The groups of people, to share with or mention (not for guests, who don't see them). */
export function useGroups(enabled = true) {
  return useQuery({ queryKey: keys.groups, queryFn: async () => (await api<{ groups: GroupSummary[] }>("/groups")).groups, enabled, staleTime: MINUTE });
}

/** Refreshes everything that shows page lists (sidebar trees, shared section, open pages). */
export function useRefreshPages() {
  const qc = useQueryClient();
  return useCallback(
    () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ["pages"] }),
        qc.invalidateQueries({ queryKey: keys.shared }),
        qc.invalidateQueries({ queryKey: ["page"] }),
        qc.resetQueries({ queryKey: keys.galleryDestinations }),
        qc.invalidateQueries({ queryKey: ["trash"] }),
        qc.invalidateQueries({ queryKey: keys.favorites }),
        qc.invalidateQueries({ queryKey: keys.favoriteViews }),
        qc.invalidateQueries({ queryKey: ["library"] }),
        qc.invalidateQueries({ queryKey: ["graph"] }),
      ]),
    [qc],
  );
}
