import { z } from "zod";

/**
 * What happened to a row: one event per row and write, whatever caused it. Written in the transaction of the change, and
 * delivered to handlers at least once (package C22). It is for the server only and carries everything, so nobody receives
 * one as it is. See docs/TRACKER_CONTRACTS.md, "The event".
 */

export const ROW_EVENT_KINDS = ["row.created", "row.changed", "row.moved", "row.trashed", "row.restored", "row.deleted"] as const;
export type RowEventKind = (typeof ROW_EVENT_KINDS)[number];

/** By which way the change came. */
export const EVENT_SOURCES = [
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
  "copy",
  "repair",
  /** Caught by the safety net: no write function announced it. */
  "unknown",
] as const;
export type EventSource = (typeof EVENT_SOURCES)[number];

export const EVENT_EXECUTORS = ["token", "automation", "button", "recurrence", "import", "plugin", "github"] as const;

const id = z.string().min(1).max(64);
const longId = z.string().min(1).max(128);
/** A target of a relation, each on its own, so that each can be checked for each reader later. Never with a title. */
export const eventTargetSchema = z.strictObject({ rowId: id, databaseId: id });
export type EventTarget = z.infer<typeof eventTargetSchema>;

/** One changed cell. The row's own title is the cell of its title column. */
export const eventChangeSchema = z.discriminatedUnion("kind", [
  /** Null: empty. Not shortened. */
  z.strictObject({ kind: z.literal("value"), propertyId: id, before: z.json(), after: z.json() }),
  z
    .strictObject({ kind: z.literal("links"), propertyId: id, added: z.array(eventTargetSchema), removed: z.array(eventTargetSchema) })
    .refine(({ added, removed }) => added.length + removed.length > 0),
]);
export type EventChange = z.infer<typeof eventChangeSchema>;

export const rowEventSchema = z
  .strictObject({
    id: z.uuid(),
    kind: z.enum(ROW_EVENT_KINDS),
    at: z.iso.datetime(),
    /** The same for everything one action wrote: a drag, an import, a change and the other sides of its links. */
    operationId: longId,
    /** The person responsible. Null when nobody is known. */
    actorId: longId.nullable(),
    /** What carried it out for them. Null: they did it themselves. */
    executor: z.strictObject({ type: z.enum(EVENT_EXECUTORS), id: longId.nullable() }).nullable(),
    source: z.enum(EVENT_SOURCES),
    /** 0: a person's action. What a handler writes has the depth of its event plus one. */
    depth: z.int().min(0).max(100),
    /** The event that led to this one, if any. */
    causeId: z.uuid().nullable(),
    spaceId: id,
    databaseId: id,
    rowId: id,
    /** The row's project after the change: its entry in the access column, else in the relation that `numberBy` names. */
    projectId: id.nullable(),
    changes: z.array(eventChangeSchema).refine((changes) => new Set(changes.map((change) => change.propertyId)).size === changes.length),
    /** The row's stored cells after the change, by column id. Computed cells are not among them. */
    values: z.record(id, z.json()),
  })
  .refine(({ kind, changes }) => kind !== "row.changed" || changes.length > 0, { path: ["changes"] });
export type RowEvent = z.infer<typeof rowEventSchema>;
