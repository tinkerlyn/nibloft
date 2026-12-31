import { useMemo, useState } from "react";
import { infiniteQueryOptions, useInfiniteQuery } from "@tanstack/react-query";
import {
  applyView,
  relatedGroupsOf,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseViewInfo,
  type GroupAxis,
  type RelatedGroupRows,
  type RelatedGroups,
  type RelatedGroupsPage,
  type ViewContext,
} from "@nibloft/shared";
import { api } from "../lib/api";
import { hasPageAccessLoss } from "../lib/offline-authorization";
import { relatedGroupsKey, sectionQuery } from "./hooks";
import { mayChange } from "./rowRights";

/** As many as the server gives at once. */
const PAGE = 100;

const groupsQuery = ({ id: databaseId, linked }: DatabaseData, prop: DatabaseProperty | undefined, viewId: string, chosen: RelatedGroups | undefined) => {
  const target = prop?.config.databaseId ?? "";
  return infiniteQueryOptions({
    // The setting too: with another one the view has other groups.
    queryKey: [...relatedGroupsKey(databaseId), target, prop?.id ?? "", viewId, JSON.stringify(chosen)] as const,
    queryFn: async ({ pageParam, signal }) => {
      const asked = new URLSearchParams({ property: prop!.id, ...(viewId && { viewId }), ...sectionQuery({ linked }), ...(pageParam && { cursor: pageParam }) });
      const page = await api<RelatedGroupsPage>(`/databases/${databaseId}/groups?${asked}`, { signal });
      // Kept for use without a connection, from before one of them was lost.
      return { ...page, rows: hasPageAccessLoss(target) ? [] : page.rows.filter(({ id }) => !hasPageAccessLoss(id)) };
    },
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
};

interface BoardGroups {
  /** For `groupRows`. */
  related?: RelatedGroupRows;
  /** Asked for and not answered yet: which columns there are isn't known. */
  waiting: boolean;
  /** Whether cards can be dropped in them. */
  writable: boolean;
  /** In which of them, by key. */
  takes: (key: string) => boolean;
  /** Shows the next ones, when there are more. */
  more?: () => void;
}

/**
 * The rows of a related database that a board shows as columns (or rows of columns), in the order of that database: asked
 * for a page at a time, and again with each new answer of the board's own database (`databaseQuery`). A relation of a
 * database to itself has them on screen already. Without an answer the board shows the ones its cards name.
 */
export function useRelatedGroups(
  data: DatabaseData,
  view: DatabaseViewInfo,
  ctx: ViewContext,
  axis: GroupAxis,
  prop: DatabaseProperty | undefined,
): BoardGroups {
  const relation = prop?.type === "relation" ? prop : undefined;
  const chosen = relation && relatedGroupsOf(view, axis);
  const isPublic = !!view.rowIds;
  const own = relation?.config.databaseId === data.id;
  const query = useInfiniteQuery({ ...groupsQuery(data, relation, view.id, chosen), enabled: !!relation && !own && !isPublic });
  const [shown, setShown] = useState({ of: "", count: PAGE });
  const of = `${view.id} ${relation?.id}`;
  const count = shown.of === of ? shown.count : PAGE;

  const pages = query.data?.pages;
  const published = view.relatedGroups?.[axis];
  const rows = useMemo((): RelatedGroupRows["rows"] | undefined => {
    if (!relation || !chosen) return undefined;
    if (isPublic) return published?.map((id) => ({ id, title: "", icon: null }));
    if (own) return typeof chosen === "object" ? applyView(ctx, chosen) : ctx.rows;
    // Rows moved between two pages while they were asked for can come twice.
    return pages && [...new Map(pages.flatMap((page) => page.rows).map((row) => [row.id, row])).values()];
  }, [relation, chosen, isPublic, published, own, ctx, pages]);
  // Named with the first page, for all that follow it.
  const answered = pages?.[0]?.later;
  const related = useMemo(
    (): RelatedGroupRows | undefined =>
      rows && {
        later: own && chosen === "all" ? rows.slice(count).map(({ id }) => id) : answered,
        rows: own && chosen !== "used" ? rows.slice(0, count) : rows,
        empty: !isPublic && chosen !== "used",
        only: isPublic || typeof chosen === "object",
      },
    [rows, answered, own, count, isPublic, chosen],
  );
  if (!relation || isPublic) return { related, waiting: false, writable: !relation, takes: () => !relation };
  // Of this very database they may be an editor of some rows only.
  const barred = own ? data.rows.filter((row) => !mayChange(data, row)).map(({ id }) => id) : (pages ?? []).flatMap((page) => page.readOnly ?? []);
  const takes = barred.length ? (key: string) => !barred.includes(key) : () => true;
  if (own)
    return { related, waiting: false, writable: true, takes, ...(chosen !== "used" && rows!.length > count && { more: () => setShown({ of, count: count + PAGE }) }) };
  return {
    related,
    waiting: query.isPending && !query.isError,
    // Without an answer the server says no when a card is dropped, if it has to.
    writable: pages?.some((page) => page.writable) ?? true,
    takes,
    ...(chosen !== "used" && query.hasNextPage && { more: () => void (query.isFetchingNextPage || query.fetchNextPage()) }),
  };
}
