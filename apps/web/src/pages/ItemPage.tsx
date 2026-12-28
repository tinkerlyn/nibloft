import { useQuery } from "@tanstack/react-query";
import { Link, Navigate, useParams } from "react-router-dom";
import { t } from "@nibloft/shared";
import type { KeyMatch } from "@nibloft/shared/row-keys";
import { PageNotFound } from "../components/PageNotFound";
import { PageSkeleton } from "../components/Skeleton";
import { Button } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { PageGlyph } from "../lib/icons";
import { useWorkspaces } from "../lib/queries";
import { pageTitle } from "../lib/tree";

/** "/item/WEB-12": the item with that key, or the choice between several (two databases can use the same key). */
export function ItemPage() {
  const { key = "" } = useParams();
  const found = useQuery({
    queryKey: ["item-by-key", key],
    queryFn: () => api<{ matches: KeyMatch[] }>(`/items/by-key/${encodeURIComponent(key)}`),
    retry: false,
    // Asked each time the address is opened: an item can move, and what somebody may read can change.
    gcTime: 0,
  });
  if (found.error) {
    // No item, and one this person can't read.
    if (found.error instanceof ApiError && [403, 404].includes(found.error.status)) return <PageNotFound />;
    return (
      <div className="mx-auto flex max-w-3xl flex-col items-start gap-3 px-(--nt-gutter) py-(--nt-gutter-y)">
        <p role="alert" className="text-neutral-500">
          {found.error.message}
        </p>
        <Button onClick={() => void found.refetch()}>{t("surfaceSync.retry")}</Button>
      </div>
    );
  }
  if (!found.data) return <PageSkeleton />;
  const [first, ...others] = found.data.matches;
  if (!others.length) return <Navigate to={`/page/${first!.id}`} replace />;
  return <Choice matches={found.data.matches} />;
}

function Choice({ matches }: { matches: KeyMatch[] }) {
  const spaces = useWorkspaces().data ?? [];
  return (
    <div className="mx-auto max-w-3xl px-(--nt-gutter) py-(--nt-gutter-y)">
      <h1 className="text-xl font-semibold">{t("page.severalKeys", { key: matches[0]!.key })}</h1>
      <p className="mt-2 text-neutral-500">{t("page.severalKeysHelp")}</p>
      <ul className="mt-4 space-y-2" data-key-matches>
        {matches.map((match) => {
          // Where it lives: its space, and the pages above it that this person may open.
          const space = spaces.length > 1 ? spaces.find((w) => w.id === match.workspaceId)?.name : undefined;
          const above = match.path.length ? match.path : match.databaseTitle === null ? [] : [pageTitle(match.databaseTitle)];
          const place = [space, ...above].filter(Boolean).join(" / ");
          return (
            <li key={match.id}>
              <Link
                to={`/page/${match.id}`}
                className="flex items-start gap-3 rounded-lg border border-neutral-200 px-3 py-2.5 hover:bg-neutral-100 dark:border-neutral-800 dark:hover:bg-neutral-800"
              >
                <span className="mt-0.5 flex w-5 shrink-0 justify-center">
                  <PageGlyph icon={match.icon} kind="row" size={16} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-baseline gap-2">
                    <span className="shrink-0 text-sm tabular-nums text-neutral-500">{match.shown}</span>
                    <span className="min-w-0 break-words font-medium">{pageTitle(match.title)}</span>
                  </span>
                  {place && <span className="block truncate text-xs text-neutral-500">{place}</span>}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
