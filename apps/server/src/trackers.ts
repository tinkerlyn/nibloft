import { randomUUID } from "node:crypto";
import { t, type DatabaseProperty } from "@nibloft/shared";
import { COLUMN_MEANINGS, holdsOne } from "@nibloft/shared/property-meanings";
import { taskColumns } from "@nibloft/shared/task-columns";
import {
  isRequiredPart,
  TRACKER_MEANINGS,
  TRACKER_PARTS,
  type TrackerColumn,
  type TrackerDatabaseInfo,
  type TrackerDatabases,
  type TrackerInfo,
  type TrackerMeaning,
  type TrackerPart,
  type TrackerPartInfo,
  type TrackerPause,
} from "@nibloft/shared/trackers";
import { and, eq } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { trackerDatabases, trackers } from "./db/schema.js";
import { listProperties } from "./databases.js";
import { HttpError, notFound } from "./http.js";
import { getPageMeta } from "./pages.js";
import { getChain, getPageRole, isTrashed } from "./permissions.js";
import { databaseRoles, setPropertyMeaning } from "./property-meanings.js";

/**
 * The trackers of the feature "Product management", and the one way to find a column of them: by its meaning, checked at each
 * use (docs/TRACKER_CONTRACTS.md, "Trackers"). Reading one never fails and never changes anything: what is missing or no
 * longer fits is said as a pause. It says nothing about whether the feature is on or who may read the databases: a caller
 * has that from space-features.ts.
 */

type ByMeaning<T> = Partial<Record<TrackerMeaning, T>>;

export interface ResolvedPart {
  part: TrackerPart;
  databaseId: string;
  title: string;
  icon: string | null;
  /** In the trash or in another space now: nothing of it can be used, and it has no columns here. */
  pause?: TrackerPause;
  /** For what has questions of its own: `taskColumns`, `keyColumn`, the roles of links. */
  properties: DatabaseProperty[];
  /** The column of each meaning that has one that fits. */
  columns: ByMeaning<DatabaseProperty>;
  /** For every other meaning of this part: why it has none. */
  pauses: ByMeaning<TrackerPause>;
}

export interface Tracker {
  id: string;
  workspaceId: string;
  /** Absent: the tracker has no such database, or it was deleted for good. */
  parts: Partial<Record<TrackerPart, ResolvedPart>>;
}

/** A tracker by its id, as it is now. */
export function resolveTracker(db: DbLike, trackerId: string): Tracker | undefined {
  const line = db.select().from(trackers).where(eq(trackers.id, trackerId)).get();
  if (!line) return undefined;
  const { id, workspaceId } = line;
  const parts: Tracker["parts"] = {};
  const ended: Partial<Record<TrackerPart, (typeof trackerDatabases.$inferSelect)["ended"]>> = {};
  for (const { part, databaseId, ended: before } of db.select().from(trackerDatabases).where(eq(trackerDatabases.trackerId, id)).all()) {
    const page = getPageMeta(db, databaseId);
    if (!page) continue;
    const reason = page.workspaceId !== workspaceId ? "moved" : isTrashed(getChain(db, databaseId)) ? "trashed" : undefined;
    // What a database in another space is called is for those who can read it there.
    const pause: TrackerPause | undefined = reason && { part, reason, ...(reason === "trashed" && { name: page.title }) };
    const properties = reason ? [] : listProperties(db, databaseId);
    parts[part] = {
      part,
      databaseId,
      title: reason === "moved" ? "" : page.title,
      icon: page.icon,
      ...(pause && { pause }),
      properties,
      columns: {},
      pauses: {},
    };
    ended[part] = before;
  }
  for (const found of Object.values(parts)) {
    if (found.pause) continue;
    const { columns, unfit } = databaseRoles(db, found.databaseId);
    for (const { meaning, to } of TRACKER_MEANINGS[found.part]) {
      const resolve = (): DatabaseProperty | TrackerPause => {
        const { part } = found;
        const other = to && parts[to];
        if (to && !other) return { part: to, reason: "no_database" };
        if (other?.pause) return other.pause;
        const column = columns[meaning];
        if (column) return other && column.config.databaseId !== other.databaseId ? { part, meaning, reason: "outside", name: column.name } : column;
        const wrong = unfit.find((one) => one.meaning === meaning);
        if (wrong) return { part, meaning, reason: wrong.problem, name: wrong.column.name };
        const before = ended[part]?.[meaning];
        return before ? { part, meaning, reason: before.by, name: before.name } : { part, meaning, reason: "none" };
      };
      const result = resolve();
      if ("reason" in result) found.pauses[meaning] = result;
      else found.columns[meaning] = result;
    }
  }
  return { id, workspaceId, parts };
}

/** All trackers of a space. There can be several: nothing may take one of them for "the" tracker. */
export const trackersIn = (db: DbLike, workspaceId: string): Tracker[] =>
  db
    .select({ id: trackers.id })
    .from(trackers)
    .where(eq(trackers.workspaceId, workspaceId))
    .orderBy(trackers.createdAt, trackers.id)
    .all()
    .flatMap(({ id }) => resolveTracker(db, id) ?? []);

/**
 * The tracker that a database belongs to, or the row with this id (an item, a project, a sprint), and what the database is for
 * there. Nothing for any other page, and for a database that was moved out of the tracker's space.
 */
export function trackerOf(db: DbLike, pageId: string): { tracker: Tracker; part: TrackerPart } | undefined {
  const page = getPageMeta(db, pageId);
  const databaseId = page?.kind === "row" ? page.parentId : page?.id;
  if (!databaseId) return undefined;
  const line = db.select().from(trackerDatabases).where(eq(trackerDatabases.databaseId, databaseId)).get();
  const tracker = line && resolveTracker(db, line.trackerId);
  return tracker && tracker.parts[line.part]?.pause?.reason !== "moved" ? { tracker, part: line.part } : undefined;
}

/**
 * The columns that something needs, all of them, or why it rests. For example what sprints need:
 * `columnsFor(tracker, { items: ["tracker.sprint"], sprints: ["tracker.sprint_dates"] })`.
 */
export function columnsFor<Needed extends Partial<Record<TrackerPart, readonly TrackerMeaning[]>>>(
  { parts }: Tracker,
  needed: Needed,
):
  | { columns: { [Part in keyof Needed]: Record<Extract<Needed[Part], readonly TrackerMeaning[]>[number], DatabaseProperty> }; paused?: undefined }
  | { columns?: undefined; paused: TrackerPause[] } {
  const paused: TrackerPause[] = [];
  const columns: Partial<Record<TrackerPart, ByMeaning<DatabaseProperty>>> = {};
  const add = (pause: TrackerPause) => {
    if (!paused.some((other) => other.part === pause.part && other.meaning === pause.meaning)) paused.push(pause);
  };
  for (const part of TRACKER_PARTS) {
    const meanings = needed[part];
    if (!meanings) continue;
    const found = parts[part];
    if (!found || found.pause) {
      add(found?.pause ?? { part, reason: "no_database" });
      continue;
    }
    columns[part] = {};
    for (const meaning of meanings) {
      const column = found.columns[meaning];
      if (column) columns[part][meaning] = column;
      // A meaning that this database can't have counts as one without a column.
      else add(found.pauses[meaning] ?? { part, meaning, reason: "none" });
    }
  }
  return paused.length ? { paused } : { columns: columns as never };
}

// --- As the settings show it ----------------------------------------------------------------------

const named = ({ id, name }: DatabaseProperty) => ({ id, name });

/** The columns that can be chosen for a meaning. Whether one takes one entry only is settled when it is chosen. */
function fittingColumns({ parts }: Tracker, { properties }: ResolvedPart, { meaning, to }: (typeof TRACKER_MEANINGS)[TrackerPart][number]) {
  const types: readonly string[] = COLUMN_MEANINGS[meaning].types;
  return properties.filter(
    ({ type, config }) => types.includes(type) && (!to || (!parts[to]?.pause && !!config.databaseId && config.databaseId === parts[to]?.databaseId)),
  );
}

const columnsInfo = (tracker: Tracker, found: ResolvedPart): TrackerPartInfo["columns"] =>
  TRACKER_MEANINGS[found.part].map((wanted) => {
    const { meaning } = wanted;
    const column = found.columns[meaning];
    const pause = found.pauses[meaning];
    return { meaning, ...(column && { column: named(column) }), ...(pause && { pause }), fitting: fittingColumns(tracker, found, wanted).map(named) };
  });

/** What a tracker is called: as the page that its work items are on, or else as these. For who can read them. */
function titleOf(db: DbLike, userId: string, { databaseId, title, pause }: ResolvedPart): string {
  const above = pause?.reason === "moved" ? null : getPageMeta(db, databaseId)?.parentId;
  const page = above && getPageRole(db, userId, above) ? getPageMeta(db, above) : undefined;
  return (page?.kind === "page" && page.title) || title;
}

/** A tracker for somebody who has a role on its databases; nothing for anybody else. */
export function trackerInfo(db: DbLike, userId: string, tracker: Tracker): TrackerInfo | undefined {
  const { id, parts } = tracker;
  const inSpace = Object.values(parts).filter(({ pause }) => pause?.reason !== "moved");
  if (inSpace.some(({ databaseId }) => !getPageRole(db, userId, databaseId, { includeTrashed: true }))) return undefined;
  const { items } = parts;
  return {
    id,
    title: items ? titleOf(db, userId, items) : "",
    taskList: !!items && !!taskColumns(items),
    parts: TRACKER_PARTS.map((part): TrackerPartInfo => {
      const found = parts[part];
      if (!found) return { part, ...(isRequiredPart(part) && { pause: { part, reason: "no_database" as const } }), columns: [] };
      if (found.pause) return { part, pause: found.pause, columns: [] };
      return { part, database: { id: found.databaseId, title: found.title, icon: found.icon }, columns: columnsInfo(tracker, found) };
    }),
  };
}

/**
 * The trackers of a space for its members, who can read all of it, with the databases that can be opened and nothing else of them.
 * Without their columns, because a device asks for it at each sync.
 */
export function trackerLists(db: DbLike, workspaceId: string): { id: string; databases: Partial<Record<TrackerPart, string>> }[] {
  const lines = db
    .select({ id: trackers.id, part: trackerDatabases.part, databaseId: trackerDatabases.databaseId })
    .from(trackers)
    .leftJoin(trackerDatabases, eq(trackerDatabases.trackerId, trackers.id))
    .where(eq(trackers.workspaceId, workspaceId))
    .orderBy(trackers.createdAt, trackers.id)
    .all();
  const found = new Map<string, Partial<Record<TrackerPart, string>>>();
  for (const { id, part, databaseId } of lines) {
    const databases = found.get(id) ?? {};
    found.set(id, databases);
    if (!part || !databaseId) continue;
    const chain = getChain(db, databaseId);
    if (chain[0]?.workspaceId === workspaceId && !isTrashed(chain)) databases[part] = databaseId;
  }
  return [...found].map(([id, databases]) => ({ id, databases }));
}

/** What a database is for in its tracker, for its own settings. Of the others, only the name of the work items, for who can read them. */
export function trackerDatabaseInfo(db: DbLike, userId: string, databaseId: string): TrackerDatabaseInfo | null {
  const { tracker, part } = trackerOf(db, databaseId) ?? {};
  const found = part && tracker?.parts[part];
  if (!found || found.pause || found.databaseId !== databaseId) return null;
  const { items } = tracker.parts;
  // Of another database of the tracker that they can't read, in the trash or moved: as if there was none.
  const told = ({ pause, ...column }: TrackerColumn): TrackerColumn => {
    const other = pause && pause.part !== part && tracker.parts[pause.part];
    const hidden = other && !getPageRole(db, userId, other.databaseId, { includeTrashed: true });
    return { ...column, ...(pause && { pause: hidden ? { part: pause.part, reason: "no_database" } : pause }) };
  };
  return { part, ...(items && getPageRole(db, userId, items.databaseId) && { title: titleOf(db, userId, items) }), columns: columnsInfo(tracker, found).map(told) };
}

// --- Changes, each in a transaction of the caller -------------------------------------------------

/** Makes a tracker of these databases. The caller has asked for the rights on them. */
export function createTracker(tx: DbLike, workspaceId: string, databases: TrackerDatabases, id: string = randomUUID()): string {
  tx.insert(trackers).values({ id, workspaceId }).run();
  setTrackerDatabases(tx, id, databases);
  return id;
}

/** Gives a tracker other databases: absent stays, null is taken out. The databases and their columns stay as they are. */
export function setTrackerDatabases(tx: DbLike, trackerId: string, databases: TrackerDatabases) {
  const { workspaceId } = tx.select().from(trackers).where(eq(trackers.id, trackerId)).get()!;
  const wanted = TRACKER_PARTS.flatMap((part) => (databases[part] === undefined ? [] : [{ part, databaseId: databases[part] }]));
  const lineOf = (databaseId: string) => tx.select().from(trackerDatabases).where(eq(trackerDatabases.databaseId, databaseId)).get();
  const before = new Map(wanted.flatMap(({ databaseId }) => (databaseId === null ? [] : [[databaseId, lineOf(databaseId)] as const])));
  // First all that change place, so that two can swap theirs.
  for (const { part } of wanted)
    tx.delete(trackerDatabases)
      .where(and(eq(trackerDatabases.trackerId, trackerId), eq(trackerDatabases.part, part)))
      .run();
  for (const { part, databaseId } of wanted) {
    if (databaseId === null) continue;
    const page = getPageMeta(tx, databaseId);
    if (page?.kind !== "database" || page.workspaceId !== workspaceId) throw notFound();
    const line = lineOf(databaseId);
    if (line) {
      const other = tx.select().from(trackers).where(eq(trackers.id, line.trackerId)).get()!;
      if (other.workspaceId === workspaceId)
        throw new HttpError(409, "database_in_tracker", t("error.databaseInTracker", { name: page.title || t("common.untitled") }));
      // It was moved out of the space of that tracker, which can't use it any more.
      tx.delete(trackerDatabases).where(eq(trackerDatabases.databaseId, databaseId)).run();
    }
    const kept = before.get(databaseId);
    tx.insert(trackerDatabases)
      .values({ databaseId, trackerId, part, ...(kept?.trackerId === trackerId && { ended: kept.ended }) })
      .run();
  }
}

/** Takes the line away. The databases, their columns and what these mean stay. */
export const removeTracker = (tx: DbLike, trackerId: string) => void tx.delete(trackers).where(eq(trackers.id, trackerId)).run();

/** Gives a meaning to a column and takes it from the one that had it, or from all (null). What it needs for that, one entry only, is set with it. */
export function setTrackerColumn(
  tx: DbLike,
  userId: string,
  tracker: Tracker,
  { part, meaning, propertyId, keep }: { part: TrackerPart; meaning: string; propertyId: string | null; keep?: "first" },
) {
  const found = tracker.parts[part];
  const wanted = TRACKER_MEANINGS[part].find((known) => known.meaning === meaning);
  if (!found || found.pause || !wanted) throw notFound();
  const { databaseId, properties } = found;
  const chosen = propertyId === null ? undefined : properties.find(({ id }) => id === propertyId);
  if (propertyId !== null && !chosen) throw notFound();
  if (chosen && !fittingColumns(tracker, found, wanted).includes(chosen))
    throw new HttpError(400, "meaning_unfit", t("error.meaningUnfit", { name: chosen.name }));
  for (const { id, config } of properties) {
    if (id === propertyId || !config.meaning?.includes(wanted.meaning)) continue;
    setPropertyMeaning(tx, userId, databaseId, id, { meaning: config.meaning.filter((other) => other !== wanted.meaning) });
  }
  if (!chosen) return;
  const had = chosen.config.meaning ?? [];
  const single = "single" in COLUMN_MEANINGS[wanted.meaning] && !holdsOne(chosen);
  if (had.includes(wanted.meaning) && !single) return;
  setPropertyMeaning(tx, userId, databaseId, chosen.id, { meaning: [...new Set([...had, wanted.meaning])], ...(single && { single, keep }) });
}
