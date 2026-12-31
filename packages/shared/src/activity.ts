import type { SelectOption, PropertyConfig, PropertyType } from "./databases.js";
import type { MessageKey } from "./i18n/index.js";
import type { ChangeSource, RowChangeKind } from "./row-events.js";

/**
 * The activity of a row as one reader gets it (`GET /api/pages/:id/activity`): made by the server from the change record, the
 * comments and the versions of the text (activity.ts there). Everything in it is for this reader, names included, and nothing
 * says what was left out. And the sentence for each entry, the same for every app: `activityLine`.
 */

export const ACTIVITY_FILTERS = ["all", "changes", "comments"] as const;
export type ActivityFilter = (typeof ACTIVITY_FILTERS)[number];
/** Entries in one answer. */
export const ACTIVITY_PAGE_SIZE = 50;

export interface ActivityPerson {
  id: string;
  name: string;
  avatarUrl: string | null;
}

/** A value of a cell, with the name it has now, or had then if it is gone. */
export type ActivityValue =
  | { type: "text"; text: string }
  | { type: "number"; number: number }
  | { type: "date"; start: string; end: string | null }
  | { type: "checkbox"; checked: boolean }
  | { type: "option"; option: Pick<SelectOption, "name" | "color" | "group"> }
  /** `name` null: the account is gone. */
  | { type: "person"; name: string | null }
  | { type: "file"; name: string }
  /** `id` null: deleted, or in the trash. */
  | { type: "row"; id: string; title: string; icon: string | null; pageType: string | null; key: string | null }
  | { type: "row"; id: null };

export interface ActivityCell {
  /** Null: the column is gone. */
  propertyId: string | null;
  name: string;
  /** The column's type now. Null: it is gone. */
  type: PropertyType | null;
  /** How its numbers are written. */
  format?: Pick<PropertyConfig, "decimals" | "currency">;
  /** "some": nothing more is said, because the text is long, or a name isn't there to be told. */
  change:
    | { type: "value"; before: ActivityValue[]; after: ActivityValue[] }
    | { type: "list"; removed: ActivityValue[]; added: ActivityValue[]; moreRemoved: number; moreAdded: number }
    | { type: "some" };
  /** It changed with the column itself: that was deleted, got another type, or lost the option. */
  column?: ColumnChange;
}
export type ColumnChange = "deleted" | "type" | "option";

interface EntryBase {
  /** Says nothing, but stays the same. */
  id: string;
  at: string;
  /** Who is responsible. Null: nobody is known. */
  person: ActivityPerson | null;
}
export interface ActivityChange extends EntryBase {
  type: "change";
  kind: RowChangeKind;
  source: ChangeSource;
  /** What carried it out. `name` null: it has none, or none for this reader. */
  via: { type: "token" | "automation" | "button" | "recurrence" | "import" | "plugin" | "github"; name: string | null } | null;
  /** Of a deleted comment one, without a column: its author, removed. */
  cells: ActivityCell[];
}
export interface ActivityComment extends EntryBase {
  type: "comment";
  threadId: string;
  reply: boolean;
  /** Its beginning. */
  text: string;
}
/** Somebody's edits of the page's text within an hour. */
export interface ActivityText extends EntryBase {
  type: "text";
  /** The name of the token it was written with. */
  agent: string | null;
  /** An older version was put back. */
  restored: boolean;
}
export type ActivityEntry = ActivityChange | ActivityComment | ActivityText;

export interface ActivityPage {
  /** Newest first. */
  entries: ActivityEntry[];
  /** For `?cursor=`. Null: there is nothing older. */
  next: string | null;
  /** On the last page: how the row came about isn't on record, so there may have been changes before. */
  unrecorded: boolean;
}

// --- What an entry says ---

/** What stands in a sentence that isn't its own words. Each app draws them. */
export type ActivitySlot = "who" | "column" | "before" | "after" | "added" | "removed";
/** Who did it: a person, or what stands for one. Null: the sentence names nobody. */
export type ActivityWho = { person: ActivityPerson } | { text: MessageKey; name?: string } | null;
export interface ActivityLine {
  who: ActivityWho;
  key: MessageKey;
  /** For `{count}`. */
  count?: number;
  /** What the sentence is about. */
  cell?: ActivityCell;
  /** Told below the sentence, one line each (`activityCellKey`). */
  cells: ActivityCell[];
  /** By which way, in a few words each, after the sentence. */
  ways: { text: MessageKey; name?: string }[];
}

const named = (key: MessageKey, without: MessageKey, name: string | null) => (name ? { text: key, name } : { text: without });

function whoDid({ source, via, person }: ActivityChange): ActivityWho {
  if (via?.type === "automation" || source === "automation") return named("itemActivity.whoAutomation", "itemActivity.whoAnAutomation", via?.name ?? null);
  if (via?.type === "recurrence" || source === "recurrence") return { text: "itemActivity.whoRecurrence" };
  if (source === "form") return { text: "itemActivity.whoForm" };
  if (person) return { person };
  if (source === "unknown") return null;
  if (source === "github") return { text: "itemActivity.whoGithub" };
  return { text: source === "repair" ? "itemActivity.whoServer" : "itemActivity.whoSomeone" };
}

function waysOf({ source, via, person }: ActivityChange): ActivityLine["ways"] {
  const ways: ActivityLine["ways"] = [];
  if (source === "ipad") ways.push({ text: "itemActivity.wayIpad" });
  if (via?.type === "token" || source === "api" || source === "agent")
    ways.push(named("itemActivity.wayToken", source === "agent" ? "itemActivity.wayAgent" : "itemActivity.wayApi", via?.name ?? null));
  if (via?.type === "button" && source !== "form") ways.push(named("itemActivity.wayButton", "itemActivity.wayAButton", via.name));
  if (via?.type === "plugin") ways.push(named("itemActivity.wayPlugin", "itemActivity.wayAPlugin", via.name));
  if (source === "github" && person) ways.push({ text: "itemActivity.wayGithub" });
  if (source === "repair" && person) ways.push({ text: "itemActivity.wayRepair" });
  if (source === "column") ways.push({ text: "itemActivity.wayColumn" });
  // Whose rights an automation has.
  if ((via?.type === "automation" || via?.type === "recurrence") && person) ways.push({ text: "itemActivity.wayFor", name: person.name });
  return ways;
}

/** How a change of a cell reads, as the end of `itemActivity.one<…>` and `itemActivity.cell<…>`. */
function changeOf({ change, column, type }: ActivityCell) {
  if (column === "deleted") return change.type === "some" ? "ColumnGone" : "ColumnDeleted";
  if (change.type === "some") return column === "type" ? "TypeOnly" : "Some";
  if (column === "option") return "OptionDeleted";
  // Nobody took these out by hand: the new type has no room for them.
  if (change.type === "list" && column === "type") return change.added.length ? "Type" : "TypeLost";
  if (change.type === "list") return !change.removed.length ? "Added" : !change.added.length ? "Removed" : "Replaced";
  const { before, after } = change;
  if (column === "type") return after.length ? (before.length ? "Type" : "TypeOnly") : "TypeLost";
  if (type === "checkbox" && [...before, ...after].every((value) => value.type === "checkbox"))
    return after.some((value) => value.type === "checkbox" && value.checked) ? "Checked" : "Unchecked";
  return !before.length ? "Set" : !after.length ? "Cleared" : "Changed";
}

/** The line of one cell among several. */
export const activityCellKey = (cell: ActivityCell): MessageKey => `itemActivity.cell${changeOf(cell)}`;

/** What stands in a slot, with how many more there are than are told. */
export function activityValues({ change }: ActivityCell, slot: ActivitySlot): { values: ActivityValue[]; more: number } {
  if (change.type === "value" && (slot === "before" || slot === "after")) return { values: change[slot], more: 0 };
  if (change.type === "list" && (slot === "removed" || slot === "before")) return { values: change.removed, more: change.moreRemoved };
  if (change.type === "list" && (slot === "added" || slot === "after")) return { values: change.added, more: change.moreAdded };
  return { values: [], more: 0 };
}

function cellSentence(cell: ActivityCell, source: ChangeSource): MessageKey {
  const change = changeOf(cell);
  if (cell.type === "title" && (change === "Set" || change === "Changed" || change === "Cleared")) return `itemActivity.title${change}`;
  if (source === "other_side" && (change === "Added" || change === "Removed")) return `itemActivity.other${change}`;
  if (source === "date_shift" && change === "Changed") return "itemActivity.shifted";
  return `itemActivity.one${change}`;
}

const HAPPENED = { "row.created": "created", "row.moved": "moved", "row.trashed": "trashed", "row.restored": "restored" } as const;

/** What an entry says: a key of the texts, and what stands in its slots. */
export function activityLine(entry: ActivityEntry): ActivityLine {
  if (entry.type !== "change") {
    const who: ActivityWho = entry.person ? { person: entry.person } : { text: "itemActivity.whoSomeone" };
    if (entry.type === "comment") return { who, key: entry.reply ? "itemActivity.replied" : "itemActivity.commented", cells: [], ways: [] };
    const ways: ActivityLine["ways"] = entry.agent === null ? [] : [named("itemActivity.wayToken", "itemActivity.wayApi", entry.agent || null)];
    return { who, key: entry.restored ? "itemActivity.textRestored" : "itemActivity.textEdited", cells: [], ways };
  }
  const { kind, source, cells } = entry;
  const who = whoDid(entry);
  const ways = waysOf(entry);
  if (kind === "comment.deleted") return { who: who ?? { text: "itemActivity.whoSomeone" }, key: "itemActivity.commentDeleted", cell: cells[0], cells: [], ways };
  if (kind !== "row.changed") {
    const what = HAPPENED[kind];
    if (!who) return { who, key: `itemActivity.${what}Alone`, cells, ways };
    if (kind === "row.created") {
      if (source === "form") return { who: null, key: "itemActivity.createdForm", cells, ways };
      if (source === "import") return { who, key: "itemActivity.createdImport", cells, ways };
      if (source === "copy") return { who, key: "itemActivity.createdCopy", cells, ways };
    }
    return { who, key: `itemActivity.${what}`, cells, ways };
  }
  // Who isn't known: what changed stands in lines, also for one cell.
  if (!who) return { who, key: "itemActivity.changedAlone", cells, ways };
  const [cell] = cells;
  if (cells.length === 1) {
    const key = cellSentence(cell!, source);
    if (source === "import") ways.push({ text: "itemActivity.wayImport" });
    if (source === "other_side" && !key.startsWith("itemActivity.other")) ways.push({ text: "itemActivity.wayOther" });
    if (source === "date_shift" && key !== "itemActivity.shifted") ways.push({ text: "itemActivity.wayShift" });
    return { who, key, cell, cells: [], ways };
  }
  if (source === "import") ways.push({ text: "itemActivity.wayImport" });
  if (source === "other_side") ways.push({ text: "itemActivity.wayOther" });
  if (source === "date_shift") ways.push({ text: "itemActivity.wayShift" });
  return { who, key: "itemActivity.changedCells", count: cells.length, cells, ways };
}

/** A sentence cut at its slots. `say`: the catalogue, with what fills the other places. */
export function activityParts(say: (slots: Record<ActivitySlot, string>) => string): (string | { slot: ActivitySlot })[] {
  const mark = (slot: ActivitySlot) => `\u0000${slot}\u0000`;
  const text = say({ who: mark("who"), column: mark("column"), before: mark("before"), after: mark("after"), added: mark("added"), removed: mark("removed") });
  return text.split("\u0000").flatMap((part, at): (string | { slot: ActivitySlot })[] => (at % 2 ? [{ slot: part as ActivitySlot }] : part ? [part] : []));
}
