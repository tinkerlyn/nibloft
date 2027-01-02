import { TRACKER_PARTS, type MobileFeatureSpace, type TrackerPart } from "../../reuse/features";
import type { PageFrame } from "../../sync/types";

export type TrackerList = { id: string; title: string; databases: { part: TrackerPart; page: PageFrame }[] };

/**
 * The trackers of a space, with the databases of them that this iPad has in its catalog. A tracker is called as the page that its
 * work items are on, or else as these (`titleOf` in apps/server/src/trackers.ts); empty if neither is here.
 */
export function trackerLists({ trackers = [] }: MobileFeatureSpace, pages: ReadonlyMap<string, PageFrame>): TrackerList[] {
  return trackers.map(({ id, databases }) => {
    const found = TRACKER_PARTS.flatMap((part) => {
      const page = databases[part] && pages.get(databases[part]);
      return page ? [{ part, page }] : [];
    });
    const items = found.find(({ part }) => part === "items")?.page;
    const above = items?.parentId ? pages.get(items.parentId) : undefined;
    return { id, title: (above?.kind === "page" && above.title.trim()) || items?.title.trim() || "", databases: found };
  });
}
