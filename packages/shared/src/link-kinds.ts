import { z } from "zod";
import type { DatabaseProperty } from "./databases.js";
import { linkRoleSchema, type LinkRole } from "./property-meanings.js";

/**
 * Kinds of links between the rows of one database: switched on for the whole database, each with its columns. What holds
 * for each role stands in `LINK_ROLES`. See docs/TRACKER_CONTRACTS.md, "Meanings of columns".
 */

/** The roles of each kind's columns, in the order the columns are made. `related` is one column, its own other side. */
export const LINK_KINDS = {
  subItems: ["parent", "children"],
  dependencies: ["blockedBy", "blocks"],
  duplicates: ["duplicates", "duplicatedBy"],
  related: ["related"],
} as const satisfies Record<string, readonly LinkRole[]>;
export type LinkKind = keyof typeof LINK_KINDS;
const kinds = Object.keys(LINK_KINDS) as LinkKind[];

export const kindOfRole = (role: LinkRole): LinkKind => kinds.find((kind) => (LINK_KINDS[kind] as readonly LinkRole[]).includes(role))!;

type Column = Pick<DatabaseProperty, "id" | "type" | "config">;

/** The columns of a kind that a database has, in the order of `LINK_KINDS`: none when it is off. */
export const columnsOfKind = <P extends Column>(properties: readonly P[], kind: LinkKind): P[] =>
  LINK_KINDS[kind].flatMap((role) => properties.filter((p) => p.type === "relation" && p.config.role === role));

/**
 * Whether a column can become a kind of link: a relation of the database to itself that has no role yet. One that means
 * something else already (a sprint, a project) keeps that.
 */
export function canAdoptLink(databaseId: string, properties: readonly Column[], column: Column): boolean {
  const free = ({ type, config }: Column) => type === "relation" && config.databaseId === databaseId && !config.role && !config.meaning?.length;
  const twin = properties.find((p) => p.id === column.config.twinPropertyId);
  return free(column) && (!twin || free(twin));
}

/** Body of `PUT /api/databases/:id/structure`: kinds switched on or off, then a column that is there made one. */
export const setStructureInput = z.strictObject({
  subItems: z.boolean().optional(),
  dependencies: z.boolean().optional(),
  duplicates: z.boolean().optional(),
  related: z.boolean().optional(),
  adopt: z.strictObject({ propertyId: z.string().min(1).max(64), role: linkRoleSchema }).optional(),
});
export type SetStructure = z.infer<typeof setStructureInput>;

/**
 * Why a column can't become a kind yet: a row linked to itself, several entries where the kind takes one, rows that go
 * round in a circle, or an other side with more than `MAX_LINKED_ROWS` rows.
 */
export type LinkProblem = "self" | "several" | "loop" | "full";
/** The most rows named; `total` counts them all. */
export const LINK_CONFLICTS_MAX = 100;
/** Sent with the 409 `links_conflict`: nothing was changed. `row` is the one the entries of `several` and `full` belong to. */
export interface LinkConflicts {
  total: number;
  rows: { id: string; title: string; problem: LinkProblem; template?: true; trashed?: true }[];
}
