import { z } from "zod";
import type { MessageKey } from "./i18n/index.js";
import type { ColumnMeaning, MeaningProblem } from "./property-meanings.js";

/**
 * A tracker: databases of one space that belong together, whose columns are found by what they mean and never by name. See
 * docs/TRACKER_CONTRACTS.md, "Trackers". On the server one service reads them (apps/server/src/trackers.ts).
 */

export const PRODUCT_MANAGEMENT = "product_management";

/** What each database of a tracker is for. A space can have several trackers, and a database is in one at most. */
export const TRACKER_PARTS = ["items", "projects", "sprints", "initiatives", "releases"] as const;
export type TrackerPart = (typeof TRACKER_PARTS)[number];
export const isRequiredPart = (part: TrackerPart) => part === "items" || part === "projects";

export type TrackerMeaning = Extract<ColumnMeaning, `tracker.${string}`>;

/**
 * The meanings that count in each database, in the order they are shown. `to`: the relation has to point to that database of
 * the same tracker, and is asked for as soon as the tracker has it. Types and "one entry only" are in `COLUMN_MEANINGS`.
 */
export const TRACKER_MEANINGS: Record<TrackerPart, readonly { meaning: TrackerMeaning; to?: TrackerPart }[]> = {
  items: [
    { meaning: "tracker.project", to: "projects" },
    { meaning: "tracker.type" },
    { meaning: "tracker.priority" },
    { meaning: "tracker.sprint", to: "sprints" },
    { meaning: "tracker.estimate" },
    { meaning: "tracker.labels" },
    { meaning: "tracker.reporter" },
    { meaning: "tracker.reviewer" },
    { meaning: "tracker.agent" },
    { meaning: "tracker.accepted" },
    { meaning: "tracker.release", to: "releases" },
  ],
  projects: [{ meaning: "tracker.lead" }, { meaning: "tracker.project_status" }, { meaning: "tracker.initiative", to: "initiatives" }],
  sprints: [{ meaning: "tracker.sprint_dates" }],
  initiatives: [{ meaning: "tracker.target_date" }, { meaning: "tracker.owner" }],
  releases: [{ meaning: "tracker.target_date" }, { meaning: "tracker.owner" }],
};

/**
 * Why something of a tracker rests. Of a database: none is chosen, it is in the trash, or in another space now. Of a column: none
 * is chosen, it was deleted or got another type (`retyped`), it points to a database outside the tracker (`outside`), or what
 * `rolesOf` says.
 */
export type PauseReason = "no_database" | "trashed" | "moved" | "none" | "deleted" | "retyped" | "outside" | MeaningProblem;
/** What ended a meaning, remembered with the tracker: the column no longer says so itself. */
export type EndedBy = Extract<PauseReason, "deleted" | "retyped">;

export interface TrackerPause {
  part: TrackerPart;
  /** Absent: it is the whole database. */
  meaning?: TrackerMeaning;
  reason: PauseReason;
  /** The column or the database it is about, where that has a name to say. */
  name?: string;
}

interface Named {
  id: string;
  name: string;
}
export interface TrackerColumn {
  meaning: TrackerMeaning;
  column?: Named;
  /** Present exactly when there is no column that fits. */
  pause?: TrackerPause;
  /** The columns that can be chosen. */
  fitting: Named[];
}
export interface TrackerPartInfo {
  part: TrackerPart;
  database?: { id: string; title: string; icon: string | null };
  /** Why the database can't be used. Its columns aren't listed then. */
  pause?: TrackerPause;
  columns: TrackerColumn[];
}
/** A tracker as its settings show it, with all five parts. */
export interface TrackerInfo {
  id: string;
  /** That of the page its work items are on, or else theirs. */
  title: string;
  /** False: no column of the work items is their status. */
  taskList: boolean;
  parts: TrackerPartInfo[];
}
/** What a database is for in its tracker. `title` is absent for somebody who can't read the work items. */
export type TrackerDatabaseInfo = Pick<TrackerPartInfo, "part" | "columns"> & { title?: string };

const databaseId = z.string().min(1).max(64);
export const createTrackerInput = z.strictObject({
  items: databaseId,
  projects: databaseId,
  sprints: databaseId.nullable().optional(),
  initiatives: databaseId.nullable().optional(),
  releases: databaseId.nullable().optional(),
});
/** Absent: unchanged. Null: the tracker has none any more. */
export const updateTrackerInput = createTrackerInput.partial().refine((input) => Object.values(input).some((value) => value !== undefined));
export type TrackerDatabases = z.infer<typeof updateTrackerInput>;

/** Chooses the column of a meaning, taking it from the one that had it; null for none. */
export const setTrackerColumnInput = z
  .strictObject({
    part: z.enum(TRACKER_PARTS),
    meaning: z.string().max(64),
    propertyId: z.string().min(1).max(64).nullable(),
    /** Where the column has to take one entry only: rows with several keep their first. Absent: refused with the list of them. */
    keep: z.literal("first").optional(),
  })
  .refine(({ part, meaning }) => TRACKER_MEANINGS[part].some((known) => known.meaning === meaning));

type Translate = (key: MessageKey, params?: Record<string, string>) => string;

/** What rests with a meaning or a database, if more than the column itself. */
const RESTS = {
  items: "trackers.rests.all",
  projects: "trackers.rests.projects",
  sprints: "trackers.rests.sprints",
  initiatives: "trackers.rests.initiatives",
  releases: "trackers.rests.releases",
} as const satisfies Record<TrackerPart, MessageKey>;
const restsWith = (part: TrackerPart, meaning?: TrackerMeaning): TrackerPart | undefined =>
  !meaning ? part : meaning === "tracker.sprint_dates" ? "sprints" : TRACKER_MEANINGS[part].find((known) => known.meaning === meaning)?.to;

/** Whether it has to be said: a column that nobody chose matters only if something else rests without it. */
export const isWorthSaying = ({ part, meaning, reason }: TrackerPause) => reason !== "none" || !!restsWith(part, meaning);

/** One line that says what is missing and what rests until then, without the name of the meaning or the database. */
export function pauseText({ part, meaning, reason, name = "" }: TrackerPause, t: Translate): string {
  const rests = restsWith(part, meaning);
  return [t(`trackers.pause.${reason}`, { name }), rests && t(RESTS[rests])].filter(Boolean).join(" ");
}

/** What ends when a column of a tracker is deleted or gets another type: said before, in the column's own dialog. */
export function endsInTracker({ part, title, columns }: TrackerDatabaseInfo, propertyId: string, t: Translate): string[] {
  return columns.flatMap(({ meaning, column }) => {
    if (column?.id !== propertyId) return [];
    const rests = restsWith(part, meaning);
    return [[t("trackers.ends", { meaning: t(meaning), name: title || t("trackers.items") }), rests && t(RESTS[rests])].filter(Boolean).join(" ")];
  });
}
