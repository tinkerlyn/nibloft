import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { ArrowDown, ArrowUp, StarOff } from "lucide-react";
import { t, type FavoriteView } from "@nibloft/shared";
import { VIEW_PARAM } from "../database/hooks";
import { ViewIcon } from "../database/icons";
import { viewTypeLabel } from "../database/viewTypeLabel";
import { favoriteViewPath, useFavoriteViewActions } from "../lib/favoriteViews";
import { pageTitle } from "../lib/tree";
import { ActionMenu, actionItem } from "./ActionMenu";

/** A starred view dragged among the others. They have their own order, below the starred pages. */
const FAVORITE_VIEW_TYPE = "application/x-nibloft-favorite-view";

/** The user's starred views: each opens its database, or the page of its linked view, with that view. */
export function FavoriteViews({ views }: { views: FavoriteView[] }) {
  const { pathname, search } = useLocation();
  const shown = new URLSearchParams(search).get(VIEW_PARAM);
  const { setStarred, reorder } = useFavoriteViewActions();
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null);
  const ids = views.map(({ id }) => id);
  /** To this place among the others. */
  const move = (id: string, to: number) => {
    const next = ids.filter((other) => other !== id);
    next.splice(to, 0, id);
    void reorder(next);
  };
  const below = (e: React.DragEvent) => {
    const box = e.currentTarget.getBoundingClientRect();
    return e.clientY > box.top + box.height / 2;
  };

  return views.map((view, at) => {
    const name = view.name || viewTypeLabel(view.type);
    const where = [pageTitle(view.database.title), view.page && t("watch.viewOn", { page: pageTitle(view.page.title) })].filter(Boolean).join(" ");
    const active = shown === view.id && pathname === `/page/${view.page?.id ?? view.database.id}`;
    const line = drop?.id === view.id ? (drop.after ? "shadow-[inset_0_-2px_0_0] shadow-blue-500" : "shadow-[inset_0_2px_0_0] shadow-blue-500") : "";
    return (
      <div
        key={view.id}
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData(FAVORITE_VIEW_TYPE, view.id);
          e.dataTransfer.effectAllowed = "move";
        }}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes(FAVORITE_VIEW_TYPE)) return;
          e.preventDefault();
          setDrop({ id: view.id, after: below(e) });
        }}
        onDragLeave={() => setDrop(null)}
        onDrop={(e) => {
          e.preventDefault();
          setDrop(null);
          const moved = e.dataTransfer.getData(FAVORITE_VIEW_TYPE);
          if (!ids.includes(moved) || moved === view.id) return;
          move(moved, ids.filter((id) => id !== moved).indexOf(view.id) + (below(e) ? 1 : 0));
        }}
        className={`nt-tree-row relative mb-0.5 flex items-center rounded-md pr-1 ${line}`}
        data-favorite-view={view.id}
      >
        <Link
          to={favoriteViewPath(view)}
          title={`${name} · ${where}`}
          aria-current={active ? "page" : undefined}
          className={`flex min-w-0 flex-1 items-center gap-2.5 rounded-md py-1.5 pl-2.5 pr-1.5 text-sm touch:py-2 ${active ? "bg-neutral-200/80 font-medium dark:bg-neutral-800" : "hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60"}`}
        >
          <span className="flex w-4 shrink-0 justify-center">
            <ViewIcon type={view.type} />
          </span>
          <span className="min-w-0 truncate">{name}</span>
          <span className="min-w-0 shrink-[4] truncate text-xs font-normal text-neutral-500">{where}</span>
        </Link>
        {/* A tap on the row opens the view, and fingers can't hover or drag: on touch the menu stays in sight. */}
        <span className="nt-tree-actions touch:pointer-events-auto! touch:static! touch:opacity-100!">
          <ActionMenu className="nt-tree-action" label={t("favorites.viewOptions", { name })} width={220} align="end">
            {(close) => (
              <>
                {at > 0 && (
                  <button role="menuitem" className={actionItem} onClick={() => (close(), move(view.id, at - 1))}>
                    <ArrowUp size={15} /> {t("favorites.moveUp")}
                  </button>
                )}
                {at < views.length - 1 && (
                  <button role="menuitem" className={actionItem} onClick={() => (close(), move(view.id, at + 1))}>
                    <ArrowDown size={15} /> {t("favorites.moveDown")}
                  </button>
                )}
                <button role="menuitem" className={actionItem} onClick={() => (close(), void setStarred(view.id, false))}>
                  <StarOff size={15} /> {t("favorites.remove")}
                </button>
              </>
            )}
          </ActionMenu>
        </span>
      </div>
    );
  });
}
