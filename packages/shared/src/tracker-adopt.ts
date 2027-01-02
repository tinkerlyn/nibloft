import { z } from "zod";
import type { PageRole } from "./pages.js";
import { LINK_KINDS, type LinkKind, type LinkProblem } from "./link-kinds.js";
import { COLUMN_MEANINGS, linkRoleSchema, STATUS_CATEGORIES, type ColumnMeaning, type LinkRole, type StatusCategory } from "./property-meanings.js";
import { projectKeySchema } from "./row-keys.js";

/**
 * Making a tracker of databases that are there (docs/TRACKER_CONTRACTS.md, "Using existing databases"): what can be chosen, and the
 * comparison that the server makes of it before anything is written. Nothing is renamed, deleted or given another value.
 */

/** The databases that can be chosen. Those for initiatives are added in the settings of a tracker. */
export const ADOPT_PARTS = ["items", "projects", "sprints", "releases"] as const;
export type AdoptPart = (typeof ADOPT_PARTS)[number];

/** What a column of each can be for, in the order shown. The key of projects counts only if items are numbered. */
export const ADOPT_MEANINGS = {
  items: [
    "task.status",
    "task.assignee",
    "task.due",
    "tracker.type",
    "tracker.priority",
    "tracker.project",
    "tracker.sprint",
    "tracker.release",
    "tracker.estimate",
    "tracker.labels",
    "tracker.reporter",
    "tracker.reviewer",
    "tracker.agent",
    "tracker.accepted",
  ],
  projects: ["number.key", "tracker.project_status", "tracker.lead"],
  sprints: ["tracker.sprint_dates"],
  releases: ["tracker.target_date", "tracker.owner"],
} as const satisfies Record<AdoptPart, readonly ColumnMeaning[]>;

/** From here on the dialog warns of open items. An iPad keeps about 3,000 items of a database with it, closed ones included. */
export const MANY_OPEN_ITEMS = 2000;
/** The most projects whose keys are asked for, and the most items or rows named in a list. */
export const ADOPT_PROJECTS_MAX = 200;
export const ADOPT_NAMED_MAX = 20;

export const ADOPT_VIEWS = ["board", "backlog", "sprints", "mine", "project"] as const;
export type AdoptView = (typeof ADOPT_VIEWS)[number];

const id = z.string().min(1).max(64);
/** The id of a column that is there, or one of these two. */
export const NEW_COLUMN = "new";
export const NO_COLUMN = "none";
const linkKinds = Object.keys(LINK_KINDS) as [LinkKind, ...LinkKind[]];

/** A kind of link: new columns, none, or a column of links between items and what it says: `<column>:<role>`. */
export const linkChoice = (propertyId: string, role: LinkRole) => `${propertyId}:${role}`;
export function readLinkChoice(choice: string): { propertyId: string; role: LinkRole } | undefined {
  const at = choice.lastIndexOf(":");
  const role = linkRoleSchema.safeParse(choice.slice(at + 1)).data;
  return at > 0 && role ? { propertyId: choice.slice(0, at), role } : undefined;
}

export const FIRST_PROJECT = "first";

const draftShape = {
  databases: z.strictObject({
    items: id,
    /** Null: there are none yet, and a database with a first project is made. */
    projects: id.nullable(),
    sprints: id.nullable().default(null),
    releases: id.nullable().default(null),
  }),
  /** The first project, where no database of projects is chosen. */
  project: z.strictObject({ name: z.string().trim().min(1).max(100), key: projectKeySchema }).optional(),
  /** By database and meaning: a column, "new" or "none". */
  columns: z.partialRecord(z.enum(ADOPT_PARTS), z.partialRecord(z.enum(Object.keys(COLUMN_MEANINGS) as [ColumnMeaning, ...ColumnMeaning[]]), id)).optional(),
  /** Categories of status options, by column and option: those to be set. Options that aren't named stay as they are. */
  statuses: z.record(id, z.record(id, z.enum(STATUS_CATEGORIES))).optional(),
  /** Categories that get an option, as the status of the items has none for them. */
  options: z.array(z.enum(STATUS_CATEGORIES)).max(STATUS_CATEGORIES.length).optional(),
  /**
   * Whether the items that are there get keys, and the column whose numbers they keep. `leaveOut`: projects whose stray numbers
   * (`AdoptCount.stray`) aren't kept, by id.
   */
  numbers: z.strictObject({ on: z.boolean(), from: id.nullable(), leaveOut: z.array(id).max(ADOPT_PROJECTS_MAX).optional() }).optional(),
  /** Keys for projects without one, by their id. Null: none for now. */
  keys: z.record(id, projectKeySchema.nullable()).optional(),
  /** Where items without a project go: a project, the first one that is made, or nowhere. */
  defaultProject: id.nullable().optional(),
  links: z.partialRecord(z.enum(linkKinds), z.string().max(100)).optional(),
  views: z.array(z.enum(ADOPT_VIEWS)).max(ADOPT_VIEWS.length).optional(),
  templates: z.boolean().optional(),
  layouts: z.array(z.enum(ADOPT_PARTS)).max(ADOPT_PARTS.length).optional(),
  /** Lets access follow the project: the `fingerprint` of the list of people that was shown. Null: no. */
  share: z.string().max(100).nullable().optional(),
};

/** What somebody has chosen so far. The comparison fills in the rest. */
export const adoptDraftInput = z.strictObject(draftShape);
export type AdoptDraft = z.output<typeof adoptDraftInput>;
export type AdoptDraftInput = z.input<typeof adoptDraftInput>;

/** All of it, as the comparison answered, with the `basis` of that comparison: another one now, and nothing is written. */
export const adoptInput = z.strictObject({ ...draftShape, basis: z.string().min(1).max(100) });
export type AdoptInput = z.output<typeof adoptInput>;

interface Named {
  id: string;
  name: string;
}

/** A database of the space that could be chosen. `refusal`: why it can't be. */
export interface AdoptableDatabase {
  id: string;
  title: string;
  icon: string | null;
  refusal?: "locked" | "no_edit" | "in_tracker";
}
export interface Adoptable {
  databases: AdoptableDatabase[];
  /** Where exactly one fits by its name. */
  suggested: Partial<Record<AdoptPart, string>>;
}

export interface AdoptProblem {
  message: string;
  /** Rows to change first, and how many there are. */
  total?: number;
  rows?: { id: string; title: string; problem?: LinkProblem; where?: RowPlace }[];
}
/** Where a row is that isn't seen in the database itself. */
export type RowPlace = "trash" | "template";
/** Items named in a list: the first of them, and how many there are. */
export interface NamedItems {
  total: number;
  rows: { id: string; title: string }[];
}

export interface AdoptColumn {
  meaning: ColumnMeaning;
  /** As in `answers`. Absent: several fit equally well, and the person chooses. */
  choice?: string;
  /** The columns that can be chosen. */
  fitting: Named[];
  /** Called like it, but of another type, which would have to be changed in the database first. */
  almost?: Named[];
  /** A tracker can't do without it. */
  required?: true;
  /** Why the column that is chosen can't be used yet. */
  problem?: AdoptProblem;
  /** It takes one entry from then on. */
  limited?: true;
}

export interface AdoptStatus extends Named {
  options: {
    id: string;
    name: string;
    /** The category it has. Null: none, which counts as "to do". */
    now: StatusCategory | null;
    category: StatusCategory | null;
  }[];
  /** Categories without an option, for the status of the items. */
  missing: StatusCategory[];
}

export interface AdoptDatabase {
  part: AdoptPart;
  /** Absent: it will be made. */
  id?: string;
  title: string;
  columns: AdoptColumn[];
  statuses: AdoptStatus[];
  /** Columns that will be added, by their names. */
  added: string[];
  /** Columns that are used for nothing. They stay as they are. */
  unused: string[];
  /** Somebody has arranged the pages of its rows already: that stays. */
  arranged: boolean;
  /** People outside can see it through a public link: what is added, they see as well. */
  public?: true;
}

/** "taken": it is an old ID of another item. */
export type KeyRefusal = "format" | "project" | "twice" | "taken";

/** How a project will count. */
export interface AdoptCount {
  /** Of the project, or `FIRST_PROJECT`. */
  id: string;
  title: string;
  key: string;
  /** The highest number that one of its items keeps. */
  highest: number | null;
  /** What the next new item gets, after all that are there. */
  next: number;
  /** Numbers far above all others. Those after them would go on from there, for good, unless they are left out. */
  stray?: { total: number; rows: { id: string; title: string; number: number; where?: RowPlace }[] };
}
export interface AdoptNumbers {
  /** An ID column that is there. `byProject`: its items have keys already, and nothing is asked. */
  column?: Named & { byProject: boolean };
  /** Columns whose numbers can be kept. */
  sources: Named[];
  /** Of the column that is chosen: how many items keep their number, and those that can't. */
  kept: number;
  refused: { total: number; rows: { id: string; title: string; text: string; problem: KeyRefusal }[] };
  /**
   * The projects, with the key each has. `problem`: it can't be used and has to be changed in the database first; "used": other
   * databases of the space have IDs that begin with it. `locked`: it has no key and, being locked, gets none.
   */
  projects: { id: string; title: string; key: string | null; problem?: "format" | "capitals" | "taken" | "used"; locked?: true }[];
  projectCount: number;
  /** For each project with a key, if items get numbers. Those with stray numbers come first. */
  counts: AdoptCount[];
}

export interface AdoptLinks {
  kind: LinkKind;
  /** Its columns are there. */
  there: boolean;
  /** Columns of links between items that could hold it, with what they would say. */
  columns: (Named & { role: LinkRole })[];
  problem?: AdoptProblem;
  /** What changes with the settings of the column that is chosen, in words. */
  notes?: string[];
}

/** Who gets access to items by having a project, once access follows the project column. */
export interface ProjectAccess {
  projects: {
    id: string;
    title: string;
    items: number;
    people: { name: string; role: PageRole }[];
    groups: { name: string; role: PageRole }[];
    invitations: number;
  }[];
  /** What they then see besides the items: the names of all columns. */
  columns: string[];
  fingerprint: string;
}

export interface AdoptComparison {
  /** What the tracker will be called. */
  name: string;
  /** What was chosen, and what is suggested for the rest. */
  answers: AdoptDraft;
  basis: string;
  databases: AdoptDatabase[];
  numbers: AdoptNumbers;
  /**
   * Items that aren't in the trash: all, those not closed by the categories chosen, and those without a project. Of these, `locked`
   * stay without one. `inTrash`: how many belong to a project that is in the trash, and stay there.
   */
  items: { total: number; open: number; many: boolean; withoutProject: number; locked: NamedItems; inTrash: number };
  links: AdoptLinks[];
  /** `there`: the name of a view that does the same. */
  views: { view: AdoptView; there?: string }[];
  /** How many templates the items have: with any, none is added. */
  templates: number;
  sharing: {
    /** This server can. Otherwise it is offered once it can, with the list of people. */
    possible: boolean;
    /** A column of the items gives access already, and stays. */
    column?: string;
    access?: ProjectAccess;
  };
  /** Something has to be chosen or put right before it can start. */
  blocked: boolean;
}

/** Sent with the 409 `tracker_comparison_changed`. */
export const COMPARISON_CHANGED = "tracker_comparison_changed";
