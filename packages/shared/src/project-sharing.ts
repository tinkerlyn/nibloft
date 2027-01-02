import { z } from "zod";
import type { PageGroupShare } from "./groups.js";
import type { PageRole, PageShare } from "./pages.js";

/** Sharing single projects: who gets the items of a project with it, and what the setting of a database does (docs/TRACKER_CONTRACTS.md, "Access to rows"). */

/** What a share of a project gives on its items: never more than an editor's. */
export const roleOnItems = (role: PageRole): PageRole => (role === "full" ? "editor" : role);

/** From so many projects on that somebody has one by one, sharing the whole tracker is better: each makes their lists slower. */
export const MANY_PROJECTS = 20;

/** The names somebody sees besides the items themselves. */
export interface NamesShown {
  columns: string[];
  options: { column: string; names: string[] }[];
}

/** Who gets access to items by having a project, once access follows the project column; or who loses it. */
export interface ProjectAccess extends NamesShown {
  projects: {
    id: string;
    title: string;
    items: number;
    people: { name: string; role: PageRole }[];
    groups: { name: string; role: PageRole }[];
    /** `ends`: whoever sent it may not give as much, so nobody can use it any more. */
    invitations: { email: string; role: PageRole; ends?: true }[];
  }[];
  /** How many items belong to no project, or to several: nobody gets them by a project. */
  outside: number;
  fingerprint: string;
}

/** Why access can't follow a relation: not one entry only, no full access to both databases, or nothing it could point to. */
export type AccessProblem = "one_entry" | "rights" | "unfit";

/** The setting of a database: which relation gives access to its rows. */
export interface AccessSetting {
  propertyId: string | null;
  /** The relations, for who may change it. Absent for who may only change the columns. */
  columns?: { id: string; problem?: AccessProblem }[];
}

/** Without `confirm` it changes nothing, and answers what it would do. `confirm`: of the list that was shown. */
export const accessColumnInput = z.strictObject({
  propertyId: z.string().min(1).max(64).nullable(),
  confirm: z.string().min(1).max(200).optional(),
  /** People who get access see the past of the items too. */
  earlierHistory: z.boolean().optional(),
});
export type AccessColumnInput = z.infer<typeof accessColumnInput>;
export interface AccessPreview {
  /** Null, only where access ends: who has it is for people with full access to the projects too. */
  access: ProjectAccess | null;
  /** Sent back to carry it out. */
  confirm: string;
}
/** Sent with the 409 `access_changed`: an `AccessPreview` of how it is now. */
export const ACCESS_CHANGED = "access_changed";

/** What comes along when a project is shared, for who manages its sharing. */
export interface ItemsShared {
  /** Access to the items follows the project. False: the project is shared without them. */
  follows: boolean;
  /** The most this person may give on the items. Null: they can't open them, and so can't share the project either. */
  most?: PageRole | null;
  /** The database with the items: for who may open it, whole or a part. */
  database?: { id: string; title: string; propertyId: string; /** The name of the column. */ column: string };
  items?: number;
  names?: NamesShown;
  /** The page of the project shows its items; if not, whether this person may put them there. */
  shown?: boolean;
  mayShow?: boolean;
  /** They may switch the setting on. */
  maySwitch?: boolean;
}

export const itemsSectionInput = z.strictObject({ databaseId: z.string().min(1).max(64) });

/** Who has access to an item by having its project. */
export interface SharedThrough {
  project: { id: string; title: string; mayShare: boolean };
  shares: Omit<PageShare, "inheritedFrom">[];
  groupShares: Omit<PageGroupShare, "inheritedFrom">[];
}

/** An item, or a page below one, came into a project that others have: how many people didn't see it before. */
export interface NewReaders {
  project: string;
  people: number;
  /** It has a past that they aren't shown. */
  earlier?: true;
}
