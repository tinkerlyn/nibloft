import { z } from "zod";
import type { DatabaseProperty, OptionColor, PropertyConfig, PropertyType, SelectOption, StatusGroup } from "./databases.js";
import { projectKeySchema } from "./row-keys.js";

/**
 * What a column means, whatever its name: settings that package C20 and those after it add to `propertyConfigSchema`. They
 * say nothing about who may read. See docs/TRACKER_CONTRACTS.md, "Meanings of columns".
 */

const id = z.string().min(1).max(64);

/** Categories of a status column's options, in workflow order: the one list of them, which `STATUS_GROUPS` and every order of options follow. */
export const STATUS_CATEGORIES = ["backlog", "todo", "in_progress", "done", "cancelled"] as const;
export type StatusCategory = (typeof STATUS_CATEGORIES)[number];

/** The colour of an option nobody chose one for, and of the category itself where rows are grouped by it. */
export const CATEGORY_COLORS = { backlog: "gray", todo: "gray", in_progress: "blue", done: "green", cancelled: "brown" } as const satisfies Record<StatusCategory, OptionColor>;

/**
 * Category of a status option. One without a category counts as "to do", and so does one whose category only a newer version
 * knows: it is shown there and keeps its own, as a list made without it would delete it. Here, as `views.ts` needs it before
 * `databases.ts`.
 */
export const statusGroupOf = (o: Pick<SelectOption, "group"> | undefined): StatusGroup => STATUS_CATEGORIES.find((category) => category === o?.group) ?? "todo";

/** The categories of an item nobody has to do anything about any more. Only "done" counts as done: see `rowState`. */
export const CLOSED_CATEGORIES = ["done", "cancelled"] as const satisfies readonly StatusCategory[];
export const isClosedCategory = (category: StatusCategory): boolean => (CLOSED_CATEGORIES as readonly StatusCategory[]).includes(category);

/**
 * Kinds of links between rows of one database, by the role of the relation column. `twin` is the role of the other side
 * ("related" is its own), `single` that a row has one such link at most.
 */
export const LINK_ROLES = {
  parent: { twin: "children", loops: false, single: true },
  children: { twin: "parent", loops: false, single: false },
  blocks: { twin: "blockedBy", loops: false, single: false },
  blockedBy: { twin: "blocks", loops: false, single: false },
  duplicates: { twin: "duplicatedBy", loops: false, single: true },
  duplicatedBy: { twin: "duplicates", loops: false, single: false },
  related: { twin: "related", loops: true, single: false },
} as const satisfies Record<string, { twin: string; loops: boolean; single: boolean }>;
export type LinkRole = keyof typeof LINK_ROLES;
export const linkRoleSchema = z.enum(Object.keys(LINK_ROLES) as [LinkRole, ...LinkRole[]]);

/** The meanings a column can have, with the types it may be of. `single`: only a column with "one entry only". */
export const COLUMN_MEANINGS = {
  "number.key": { types: ["text"] },
  "task.status": { types: ["status"] },
  "task.assignee": { types: ["person"] },
  "task.due": { types: ["date"] },
  "tracker.project": { types: ["relation"], single: true },
  "tracker.type": { types: ["select"] },
  "tracker.priority": { types: ["select"] },
  "tracker.sprint": { types: ["relation"], single: true },
  "tracker.estimate": { types: ["number"] },
  "tracker.labels": { types: ["multi_select"] },
  "tracker.reporter": { types: ["person", "created_by"] },
  "tracker.reviewer": { types: ["person"] },
  "tracker.agent": { types: ["person", "select"] },
  "tracker.accepted": { types: ["checkbox"] },
  "tracker.release": { types: ["relation"] },
  "tracker.lead": { types: ["person"] },
  "tracker.project_status": { types: ["status"] },
  "tracker.initiative": { types: ["relation"] },
  "tracker.sprint_dates": { types: ["date"] },
  "tracker.target_date": { types: ["date"] },
  "tracker.owner": { types: ["person"] },
} as const satisfies Record<string, { types: readonly PropertyType[]; single?: true }>;
export type ColumnMeaning = keyof typeof COLUMN_MEANINGS;
export const columnMeaningSchema = z.enum(Object.keys(COLUMN_MEANINGS) as [ColumnMeaning, ...ColumnMeaning[]]);

/** ID column: each row the relation points to (a project) counts for itself, and gives its key as prefix. */
export const numberBySchema = z.strictObject({
  /** A relation of the same database with "one entry only". */
  relationPropertyId: id,
  /** The column of the related database that holds the key. */
  keyPropertyId: id,
  /** For rows that point to nothing. Absent: they get no key. */
  prefix: projectKeySchema.optional(),
});
export type NumberBy = z.infer<typeof numberBySchema>;

const meanings = z
  .array(columnMeaningSchema)
  .max(8)
  .refine((list) => new Set(list).size === list.length);

/** The settings as stored in a column. What isn't set is absent, never false or empty. */
export const propertyMeaningSettingsSchema = z.strictObject({
  numberBy: numberBySchema.optional(),
  /** relation, person: one entry at most, from both sides of a relation. */
  single: z.literal(true).optional(),
  role: linkRoleSchema.optional(),
  meaning: meanings.min(1).optional(),
});
export type PropertyMeaningSettings = z.infer<typeof propertyMeaningSettingsSchema>;

/** Room is left above it for the numbers that follow. */
export const NEXT_NUMBER_MAX = 999_999_999_999;

/**
 * The one way to change them, except `role`: a kind of link has its columns, see link-kinds.ts. Absent: unchanged; null,
 * false or an empty list: taken away.
 */
export const setPropertyMeaningInput = z
  .strictObject({
    numberBy: numberBySchema.nullable().optional(),
    single: z.boolean().optional(),
    meaning: meanings.optional(),
    /** Turning `single` on: rows with several entries keep their first one. Absent: refused with a list of those rows. */
    keep: z.literal("first").optional(),
    /** ID column with `numberBy`: the next number of a project, by its id ("" for rows without one). It can be raised only. */
    next: z.record(z.string().max(64), z.number().int().min(1).max(NEXT_NUMBER_MAX)).optional(),
  })
  .refine(({ keep: _keep, ...input }) => Object.values(input).some((value) => value !== undefined));
export type SetPropertyMeaning = z.infer<typeof setPropertyMeaningInput>;

/** The most rows named when `single` is refused; `total` counts them all. */
export const SEVERAL_ENTRIES_MAX = 100;
/** Sent when it is refused (409 `several_entries`, or the refusal of a device command): the rows that have more than one entry. */
export const severalEntriesSchema = z.strictObject({
  total: z.number().int().positive(),
  rows: z
    .array(
      z.strictObject({
        id,
        title: z.string(),
        entries: z.number().int().min(2),
        template: z.literal(true).optional(),
        trashed: z.literal(true).optional(),
      }),
    )
    .max(SEVERAL_ENTRIES_MAX),
});
export type SeveralEntries = z.infer<typeof severalEntriesSchema>;

/** The most projects named in one answer. */
export const UNFIT_KEYS_MAX = 200;
/** Why the key of a project can't be used: not in the form of a key, that of another project, or none where its rows show one. */
export type KeyProblem = "format" | "taken" | "missing";
/** Sent with the 409 `project_keys_unfit`. */
export interface UnfitKeys {
  total: number;
  rows: { id: string; title: string; key: string; problem: KeyProblem; trashed?: true }[];
}

const unfitKeySchema = z.object({
  id: z.string(),
  title: z.string(),
  key: z.string(),
  problem: z.enum(["format", "taken", "missing"]),
  trashed: z.literal(true).optional(),
});
export const unfitKeysSchema = z.object({ total: z.number().int().positive(), rows: z.array(unfitKeySchema).max(UNFIT_KEYS_MAX) }) satisfies z.ZodType<UnfitKeys>;

/** What "number per project" gives, before it is switched on or as it is. */
export interface NumberingPreview {
  /** The relation or the key column is gone or no longer fits: the keys there are stay, and new rows get none. */
  paused?: "relation" | "key";
  /** Rows that name several projects. */
  several: number;
  /** Projects in all; `projects` has the first ones. */
  total: number;
  /** `given`: how many of its rows would get a new key. `next`: the number it goes on with, absent without a key. */
  projects: { id: string; title: string; key: string; items: number; given: number; next?: number; problem?: KeyProblem }[];
  without: { items: number; given: number; next?: number };
  /** Not switched on yet: the title of a project whose key is the prefix the column has now. The texts from before (TASK-4) then mean its rows. */
  replacing?: string;
  /** Projects in the trash whose keys can't be used. */
  trashed?: UnfitKeys["rows"];
}
const count = z.number().int().nonnegative();
/** The same, for a reader that checks what it gets. */
export const numberingPreviewSchema = z.object({
  paused: z.enum(["relation", "key"]).optional(),
  several: count,
  total: count,
  projects: z
    .array(
      z.object({
        id: z.string(),
        title: z.string(),
        key: z.string(),
        items: count,
        given: count,
        next: count.optional(),
        problem: unfitKeySchema.shape.problem.optional(),
      }),
    )
    .max(UNFIT_KEYS_MAX),
  without: z.object({ items: count, given: count, next: count.optional() }),
  replacing: z.string().optional(),
  trashed: z.array(unfitKeySchema).max(UNFIT_KEYS_MAX).optional(),
}) satisfies z.ZodType<NumberingPreview>;

/** The settings changed in that way only. A package that adds one adds it here. */
const MEANING_SETTINGS = ["single", "meaning", "numberBy"] as const satisfies readonly (keyof PropertyMeaningSettings)[];

/** A column's settings from an ordinary change: what the column means stays as stored. A new column or type means nothing yet. */
export function withStoredMeaning(config: PropertyConfig, stored?: PropertyConfig): PropertyConfig {
  const next: Record<string, unknown> = { ...config };
  for (const key of MEANING_SETTINGS) {
    if (stored?.[key] === undefined) delete next[key];
    else next[key] = stored[key];
  }
  return next as PropertyConfig;
}

/** A column's settings with another limit or other meanings, as `setPropertyMeaningInput` describes them. */
export function setMeaning(config: PropertyConfig, change: Pick<SetPropertyMeaning, "single" | "meaning">): PropertyConfig {
  const { single: stored, meaning: had = [], ...rest } = config;
  const meaning = change.meaning ?? had;
  return { ...rest, ...((change.single ?? stored) && { single: true as const }), ...(meaning.length && { meaning }) };
}

type Column = Pick<DatabaseProperty, "type" | "config">;

/** Whether "one entry only" can be chosen for a column. Kinds of links have their limit in `LINK_ROLES`. */
export const canHoldOne = ({ type, config }: Column) => type === "person" || (type === "relation" && !config.role);

/** Whether a cell of the column takes one entry at most: "one entry only", or a kind of link with that limit. */
export function holdsOne({ type, config }: Column): boolean {
  if (type === "relation" && config.role) return LINK_ROLES[config.role].single;
  return (type === "person" || type === "relation") && config.single === true;
}

/** Why a column doesn't fit its meaning: its type, several entries, a database that is gone or in another space, or another column has it too. */
export type MeaningProblem = "type" | "single" | "database" | "twice";

/** The space a database is in; nothing when it doesn't exist or is in the trash. */
export type SpaceOf = (databaseId: string) => string | null | undefined;

/** What speaks against a column having a meaning, whatever the other columns say. */
export function meaningProblem(column: Column, meaning: string, workspaceId: string, spaceOf: SpaceOf): MeaningProblem | undefined {
  // Settings can name a meaning of a later version.
  if (!Object.hasOwn(COLUMN_MEANINGS, meaning)) return "type";
  const { types, single }: { types: readonly PropertyType[]; single?: true } = COLUMN_MEANINGS[meaning as ColumnMeaning];
  if (!types.includes(column.type)) return "type";
  if (single && !holdsOne(column)) return "single";
  if (column.type === "relation" && (!column.config.databaseId || spaceOf(column.config.databaseId) !== workspaceId)) return "database";
  return undefined;
}

export interface DatabaseRoles<P extends Column = DatabaseProperty> {
  /** The column of each meaning. One that is absent is missing: the feature that needs it pauses. */
  columns: Partial<Record<ColumnMeaning, P>>;
  /** Meanings that stand in the settings and count as missing, to say why. */
  unfit: { meaning: ColumnMeaning; column: P; problem: MeaningProblem }[];
}

/**
 * What the columns of a database mean. The only way to read a meaning: it is checked here at each use, because the column
 * and the databases around it change after it was set. It says nothing about who may read the columns or their rows.
 */
export function rolesOf<P extends Column>(database: { workspaceId: string; properties: readonly P[] }, spaceOf: SpaceOf): DatabaseRoles<P> {
  const roles: DatabaseRoles<P> = { columns: {}, unfit: [] };
  const named = database.properties.flatMap((column) => (column.config.meaning ?? []).map((meaning) => ({ meaning, column })));
  for (const { meaning, column } of named) {
    const twice = named.some((other) => other.meaning === meaning && other.column !== column);
    const problem = meaningProblem(column, meaning, database.workspaceId, spaceOf) ?? (twice ? "twice" : undefined);
    if (problem) roles.unfit.push({ meaning, column, problem });
    else roles.columns[meaning] = column;
  }
  return roles;
}

/** The features that use a column, by the first part of its meanings: said before its type changes or it is deleted. */
export type MeaningFeature = "number" | "task" | "tracker";
export const featuresUsing = ({ config }: Pick<Column, "config">): MeaningFeature[] => [
  ...new Set((config.meaning ?? []).map((meaning) => meaning.split(".")[0] as MeaningFeature)),
];
