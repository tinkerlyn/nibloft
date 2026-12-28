import { z } from "zod";
import type { PropertyType } from "./databases.js";
import { projectKeySchema } from "./row-keys.js";

/**
 * What a column means, whatever its name: settings that package C20 and those after it add to `propertyConfigSchema`. They
 * say nothing about who may read. See docs/TRACKER_CONTRACTS.md, "Meanings of columns".
 */

const id = z.string().min(1).max(64);

/** Categories of a status column's options, in workflow order. `STATUS_GROUPS` has the middle three until C11. */
export const STATUS_CATEGORIES = ["backlog", "todo", "in_progress", "done", "cancelled"] as const;
export type StatusCategory = (typeof STATUS_CATEGORIES)[number];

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

/** The one way to change them. Absent: unchanged; null, false or an empty list: taken away. */
export const setPropertyMeaningInput = z
  .strictObject({
    numberBy: numberBySchema.nullable().optional(),
    single: z.boolean().optional(),
    role: linkRoleSchema.nullable().optional(),
    meaning: meanings.optional(),
  })
  .refine((input) => Object.values(input).some((value) => value !== undefined));
export type SetPropertyMeaning = z.infer<typeof setPropertyMeaningInput>;
