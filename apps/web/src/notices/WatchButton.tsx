import { useQuery } from "@tanstack/react-query";
import { t, type DatabaseData, type DatabaseViewInfo, type PageDetail, type WatchedView, type WatchInfo } from "@nibloft/shared";
import { lazyPart } from "../components/LazyPart";
import { inbox } from "../lib/screens";
import { BellButton, PanelLoading } from "./BellButton";
import { watchedViewsKey, watchKey } from "./queries";

const WatchPanel = lazyPart(inbox, (m) => m.WatchPanel, { fallback: <PanelLoading /> });
const ViewWatchPanel = lazyPart(inbox, (m) => m.ViewWatchPanel, { fallback: <PanelLoading /> });

/** The bell of a page or a row: whether one watches it, and who does. What opens under it is loaded then. */
export function WatchButton({ page, className }: { page: PageDetail; className?: string }) {
  // Once the panel was open it knows better than the page, which is read again later.
  const known = useQuery<WatchInfo>({ queryKey: watchKey(page.id), enabled: false }).data;
  if (page.kind === "database" || page.template || page.home) return null;
  const watching = known?.watching ?? page.watching ?? false;
  return (
    <BellButton watching={watching} label={t(watching ? "watch.watching" : "watch.watch")} className={className} data-watch={watching ? "on" : "off"}>
      <WatchPanel page={page} />
    </BellButton>
  );
}

/** The bell of a saved view: whoever watches it is told of what comes into it. */
export function ViewWatchButton({ data, view }: { data: DatabaseData; view: DatabaseViewInfo }) {
  // As above: the database is read again later.
  const known = useQuery<{ views: WatchedView[] }>({ queryKey: watchedViewsKey, enabled: false }).data;
  const watching = known ? known.views.some(({ id }) => id === view.id) : !!data.watchedViews?.includes(view.id);
  return (
    <BellButton
      watching={watching}
      label={t(watching ? "watch.viewing" : "watch.view")}
      className="px-1.5 py-1 text-neutral-500 touch:min-h-9 touch:min-w-9"
      data-watch-view={watching ? "on" : "off"}
    >
      <ViewWatchPanel view={view} data={data} watching={watching} />
    </BellButton>
  );
}
