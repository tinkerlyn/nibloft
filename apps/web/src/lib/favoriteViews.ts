import { useQueryClient } from "@tanstack/react-query";
import type { FavoriteView } from "@nibloft/shared";
import { toastError } from "../components/Toasts";
import { api } from "./api";
import { keys } from "./queries";

/** The page address that opens a favorite view. */
export const favoriteViewPath = ({ id, database, page }: FavoriteView) => `/page/${page?.id ?? database.id}?${new URLSearchParams({ view: id })}`;

/** Changes to one's own favorite views: shown at once, then as the server has them. */
export function useFavoriteViewActions() {
  const qc = useQueryClient();
  const change = async (shown: ((old: FavoriteView[]) => FavoriteView[]) | null, send: () => Promise<unknown>) => {
    if (shown) qc.setQueryData<FavoriteView[]>(keys.favoriteViews, (old) => old && shown(old));
    await send().catch(toastError);
    await qc.invalidateQueries({ queryKey: keys.favoriteViews });
  };
  return {
    setStarred: (viewId: string, starred: boolean) =>
      change(starred ? null : (old) => old.filter(({ id }) => id !== viewId), () =>
        api(`/favorite-views/${encodeURIComponent(viewId)}`, { method: starred ? "PUT" : "DELETE" }),
      ),
    /** All of them by id, in their new order. */
    reorder: (viewIds: string[]) =>
      change(
        (old) => {
          const byId = new Map(old.map((view) => [view.id, view]));
          return viewIds.flatMap((id) => byId.get(id) ?? []);
        },
        () => api("/favorite-views/order", { method: "POST", body: { viewIds } }),
      ),
  };
}
