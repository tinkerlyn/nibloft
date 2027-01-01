import type { DatabaseProperty } from "@nibloft/shared";
import type { EndedBy, TrackerMeaning } from "@nibloft/shared/trackers";
import { eq } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { trackerDatabases } from "./db/schema.js";

/*
 * A meaning goes with its column, or with the column's type. A tracker remembers which column that was, so that its settings
 * can say what happened (trackers.ts). Kept also while the feature is off. Nothing depends on it: the columns alone say what
 * they mean.
 */

function change(tx: DbLike, databaseId: string, edit: (ended: (typeof trackerDatabases.$inferSelect)["ended"]) => void) {
  const line = tx.select().from(trackerDatabases).where(eq(trackerDatabases.databaseId, databaseId)).get();
  if (!line) return;
  const ended = { ...line.ended };
  edit(ended);
  tx.update(trackerDatabases).set({ ended }).where(eq(trackerDatabases.databaseId, databaseId)).run();
}

/** A column is deleted or gets another type. */
export function meaningsEnded(tx: DbLike, databaseId: string, { name, config }: Pick<DatabaseProperty, "name" | "config">, by: EndedBy) {
  const had = (config.meaning ?? []).filter((meaning): meaning is TrackerMeaning => meaning.startsWith("tracker."));
  if (!had.length) return;
  change(tx, databaseId, (ended) => {
    for (const meaning of had) ended[meaning] = { name, by };
  });
}

/** Somebody gave a column these meanings, or took them from it: what was before no longer matters. */
export function meaningsChosen(tx: DbLike, databaseId: string, meanings: readonly string[]) {
  const chosen = meanings.filter((meaning): meaning is TrackerMeaning => meaning.startsWith("tracker."));
  if (!chosen.length) return;
  change(tx, databaseId, (ended) => {
    for (const meaning of chosen) delete ended[meaning];
  });
}
