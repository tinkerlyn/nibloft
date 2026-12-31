import { z } from "zod";

/**
 * What an operation did to one row, described once for two places: the change record (`row_changes`, C9.1), which has a line
 * for every change, and events (C22), written only if a handler wants the change. Both are for the server only: neither
 * reaches anybody as it is. See docs/TRACKER_CONTRACTS.md, "The change record and events".
 */

/**
 * What happened to the row. "comment.deleted": somebody deleted the comment of another person on it. That one is only in the record and
 * never an event, and instead of cells it has what is kept of the comment (`recordDeletedComment`). The record stores the position in
 * this list: add at the end, never reorder.
 */
export const ROW_CHANGE_KINDS = ["row.created", "row.changed", "row.moved", "row.trashed", "row.restored", "comment.deleted"] as const;
export type RowChangeKind = (typeof ROW_CHANGE_KINDS)[number];

/** By which way it came. The record stores the position in this list: add at the end, never reorder. */
export const CHANGE_SOURCES = [
  /** Caught by the safety net: no operation announced it. */
  "unknown",
  "web",
  "ipad",
  /** A personal token. */
  "api",
  /** An agent's token, or MCP. */
  "agent",
  "automation",
  "button",
  /** A public form, filled in by someone without an account. */
  "form",
  /** A recurring template. */
  "recurrence",
  "import",
  "plugin",
  "github",
  /** Written by the server because of another row: the other side of a link, a former parent or project. */
  "other_side",
  /** Dates moved along with a row this one waits for. */
  "date_shift",
  /**
   * The server's own work after a column got a meaning or lost it: numbers, links of a kind. Another type, a deleted option and
   * a deleted column have the source of whoever changed the column.
   */
  "column",
  "copy",
  "repair",
] as const;
export type ChangeSource = (typeof CHANGE_SOURCES)[number];

export const CHANGE_EXECUTORS = ["token", "automation", "button", "recurrence", "import", "plugin", "github"] as const;

/** Of a text in the record, in characters. A longer one is kept as `{ length }`. */
export const RECORD_MAX_TEXT = 1000;
/** Characters as SQLite's `length()` counts them, because the net shortens texts too: an emoji is one, not two. */
export const textLength = (text: string) => {
  let pairs = 0;
  for (let i = 0; i < text.length; i++) if (text.codePointAt(i)! > 0xffff) (pairs++, i++);
  return text.length - pairs;
};
export const longTextSchema = z.strictObject({
  length: z.int().min(RECORD_MAX_TEXT + 1),
});
export type LongText = z.infer<typeof longTextSchema>;

const id = z.string().min(1).max(64);
const longId = z.string().min(1).max(128);
const line = z.int().positive();

/** What the ids of a cell meant at that moment. Never the title of a row or the name of a person. */
const cellLabelsSchema = z.strictObject({
  /** The column's name. */
  column: z.string(),
  /** Of options and files, by id. */
  names: z.record(id, z.string()).optional(),
  /** Relations: the database of the rows. */
  databaseId: id.optional(),
  /** The cell changed with its column: that was deleted, got another type, or lost the option the cell had. */
  by: z.enum(["deleted", "type", "option"]).optional(),
});

/**
 * `[before, after, labels?]`. Two lists are not before and after but the ids that were **removed and added** (relations,
 * several options, people, files). A list beside something else is whole: the column got another type.
 */
export const cellChangeSchema = z.tuple([z.json(), z.json(), cellLabelsSchema.optional()]);
export type CellChange = z.infer<typeof cellChangeSchema>;

const isLongText = (value: unknown): value is LongText => longTextSchema.safeParse(value).success;
const areIds = (list: unknown[]) => list.every((entry) => id.safeParse(entry).success) && new Set(list).size === list.length;

type Change = { kind: RowChangeKind; source: ChangeSource; cells: Record<string, CellChange> | null };
const checkCells = (place: "record" | "event") => (change: Change, ctx: z.RefinementCtx) => {
  const refuse = (message: string, column?: string) => ctx.addIssue({ code: "custom", message, path: column ? ["cells", column] : ["cells"] });
  const { kind, source, cells } = change;
  if (kind === "row.created" ? cells : cells ? !Object.keys(cells).length : kind === "row.changed")
    return refuse("A new row has no cells, a changed one at least one, and none is null.");
  // The net is SQL: it has the cells that changed, but its lists are whole.
  const fromNet = source === "unknown";
  for (const [column, [before, after]] of Object.entries(cells ?? {})) {
    if (Array.isArray(before) && Array.isArray(after)) {
      if (!fromNet && !(areIds(before) && areIds(after) && areIds([...before, ...after]) && before.length + after.length))
        refuse("Two lists are the ids removed and added.", column);
    } else if (!fromNet && !isLongText(before) && JSON.stringify(before) === JSON.stringify(after)) refuse("Nothing changed.", column);
    for (const value of [before, after]) {
      if (place === "record" && typeof value === "string" && textLength(value) > RECORD_MAX_TEXT)
        refuse("The record keeps only the length of a long text.", column);
      if (place === "event" && isLongText(value)) refuse("An event has long texts in full.", column);
    }
  }
};

/** Who does what by which way. Given by whoever starts an operation (`recordChanges`, C9.1), never guessed. */
export const changeContextSchema = z.strictObject({
  /** The same for everything one operation wrote. Any 16 bytes, written like a UUID: the net takes random ones. */
  operationId: z.guid(),
  source: z.enum(CHANGE_SOURCES),
  /** 0: a person's action. What a handler writes has the depth of its event plus one. */
  depth: z.int().min(0).max(100),
  /** The line of the record a handler reacted to. */
  causeId: line.nullable(),
  /** The person responsible. Null when nobody is known. */
  actorId: longId.nullable(),
  /** What carried it out for them. Null: they did it themselves. */
  executor: z.strictObject({ type: z.enum(CHANGE_EXECUTORS), id: longId.nullable() }).nullable(),
});
export type ChangeContext = z.infer<typeof changeContextSchema>;

const change = {
  ...changeContextSchema.shape,
  /** Milliseconds since 1970. */
  at: z.int().nonnegative(),
  kind: z.enum(ROW_CHANGE_KINDS),
  databaseId: id,
  rowId: id,
  /** By column id; the title is a cell too. Null: none, always so for a new row. */
  cells: z.record(id, cellChangeSchema).nullable(),
};

/** A line of the record: one per changed row and operation. `id` is its number, which only grows. */
export const recordedChangeSchema = z.strictObject({ id: line, ...change }).superRefine(checkCells("record"));
export type RecordedChange = z.infer<typeof recordedChangeSchema>;

/** An event: the change as handlers need it. */
export const rowEventSchema = z
  .strictObject({
    /** Its number, which only grows. With the handler's name, the effect key. */
    id: line,
    /** The line of the record. It may be gone before the event is. */
    changeId: line,
    ...change,
    /** Cells of the row after the change: the columns that handlers asked for. Null: none did. */
    snapshot: z.record(id, z.json()).nullable(),
  })
  .superRefine(checkCells("event"))
  .refine(({ source, snapshot }) => !snapshot || source !== "other_side", { path: ["snapshot"], message: "Only the row changed directly has a snapshot." });
export type RowEvent = z.infer<typeof rowEventSchema>;
