import { statusGroupOf } from "@nibloft/shared/property-meanings";
import { taskColumns } from "@nibloft/shared/task-columns";
import type { PartProgress } from "@nibloft/shared/tracker-setup";
import type { TrackerMeaning, TrackerPart } from "@nibloft/shared/trackers";
import { and, sql } from "drizzle-orm";
import { liveRowOf } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { databaseAccess } from "./permissions.js";
import { trackerOf } from "./trackers.js";

const POINTS_TO: Partial<Record<TrackerPart, TrackerMeaning>> = { projects: "tracker.project", sprints: "tracker.sprint", releases: "tracker.release" };

/**
 * How many items of a project, a sprint or a release are done, by the categories of their status. Of the items the person may
 * read: whoever has a part of them gets the numbers of that part, and who has none gets nothing. Null as well for any other
 * page, and while a column for it is missing.
 */
export function partProgress(db: DbLike, userId: string, pageId: string): PartProgress | null {
  const { tracker, part } = trackerOf(db, pageId) ?? {};
  const items = tracker?.parts.items;
  const meaning = part && POINTS_TO[part];
  if (!items || items.pause || !meaning || tracker.parts[part]?.databaseId === pageId) return null;
  const column = items.columns[meaning];
  const status = taskColumns(items)?.status;
  const access = databaseAccess(db, userId, items.databaseId);
  if (!column || !status || !access) return null;
  const cell = (id: string) => sql`json_extract(${pages.props}, ${`$."${id}"`})`;
  const rows = db
    .select({ id: pages.id, status: sql<string | null>`${cell(status.id)}` })
    .from(pages)
    // Each id is in quotes in the list, so that one is never found inside another.
    .where(and(liveRowOf(items.databaseId), sql`instr(${cell(column.id)}, ${JSON.stringify(pageId)}) > 0`))
    .all();
  const count = { done: 0, started: 0, total: 0, cancelled: 0 };
  for (const row of rows) {
    if (access.kind === "part" && !access.rows.has(row.id)) continue;
    const category = statusGroupOf(status.config.options?.find(({ id }) => id === row.status));
    if (category === "cancelled") count.cancelled++;
    else count.total++;
    if (category === "done") count.done++;
    if (category === "in_progress") count.started++;
  }
  return { databaseId: items.databaseId, ...count };
}
