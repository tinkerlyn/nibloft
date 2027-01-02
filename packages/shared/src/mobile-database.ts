import { z } from "zod";
import type { ActivityPage } from "./activity.js";
import { OPTION_COLORS, PROPERTY_TYPES, STATUS_GROUPS, type CellValue, type DatabaseData, type DatabaseProperty, type DatabaseRow, type DatabaseViewInfo, type RelatedRow, type ViewConfig } from "./databases.js";
import type { EvaluationInput, EvaluationRelatedDatabase, EvaluationRow } from "./database-evaluation.js";
import type { Locale } from "./i18n/index.js";
import type { PageRole } from "./pages.js";
import { mobileCatalogClockSchema } from "./mobile-catalog.js";
import type { PresentationState } from "./presentation.js";
import { FOUND_ROWS } from "./relation-filter.js";
import { CHANGE_EXECUTORS, CHANGE_SOURCES, ROW_CHANGE_KINDS } from "./row-events.js";
import { VIEW_TYPES } from "./views.js";

export const MOBILE_DATABASE_MAX_LIMIT = 500;
export const mobileDatabaseCursorSchema = z.strictObject({
  stream: z.literal("database"),
  generation: mobileCatalogClockSchema.shape.incarnation,
  position: z.string().regex(/^p\.[A-Za-z0-9_-]{22}\.[1-9]\d{0,4}\.[A-Za-z0-9_-]{43}$/),
});
export type MobileDatabaseCursor = z.infer<typeof mobileDatabaseCursorSchema>;

export const mobileDatabaseResetSchema = z.strictObject({
  error: z.literal("database_projection_reset"),
  generation: mobileCatalogClockSchema.shape.incarnation,
  reason: z.enum(["generation_changed", "projection_unavailable", "grants_changed", "cursor_ahead"]),
  message: z.string(),
});
export type MobileDatabaseReset = z.infer<typeof mobileDatabaseResetSchema>;

/**
 * The people a device may offer in a person cell of one database: those the browser's person picker offers the same
 * account (`GET /api/users`), read only by an account that can edit the database or the shared row.
 */
const personDirectoryId = z.string().min(1).max(128);
export const mobileDatabasePeopleQuery = z.strictObject({ databaseId: personDirectoryId, rowId: personDirectoryId.optional() });
export const mobileDatabasePeopleSchema = z.object({
  revision: z.string().min(1).max(128),
  users: z.array(z.object({ id: personDirectoryId, name: z.string().max(1000) })),
});
export type MobileDatabasePeople = z.infer<typeof mobileDatabasePeopleSchema>;

/**
 * Rows of a database by their title or key, to choose from for a filter on exactly these rows: what
 * `GET /api/databases/:id/rows/search` finds for the same account. For a related database that isn't all on the device.
 */
export const mobileDatabaseRowsQuery = z.strictObject({ databaseId: z.string().min(1).max(100), q: z.string().max(500).default("") });
export const mobileDatabaseRowsSchema = z.object({
  rows: z
    .array(
      z.object({ id: z.string().min(1).max(100), title: z.string(), icon: z.string().nullable(), pageType: z.string(), key: z.string().max(200).optional() }),
    )
    .max(FOUND_ROWS),
  more: z.boolean(),
});
export type MobileDatabaseRows = z.infer<typeof mobileDatabaseRowsSchema>;

/**
 * The rows of a related database that a view has groups for, also those without a card: what
 * `GET /api/databases/:id/groups` answers the same account. A device keeps the last answer for use without a connection.
 */
export const mobileDatabaseGroupsQuery = z.strictObject({
  databaseId: z.string().min(1).max(100),
  property: z.string().min(1).max(200),
  viewId: z.string().min(1).max(100).optional(),
  /** The view is shown in a section of the page of a row, as in `mobileDatabaseSectionQuery`. */
  page: z.string().min(1).max(100).optional(),
  section: z.string().min(1).max(100).optional(),
  cursor: z.coerce.number().int().min(0).default(0),
}).refine(({ page, section }) => !!page === !!section);
const groupId = z.string().min(1).max(100);
export const mobileDatabaseGroupsSchema = z.object({
  rows: z.array(z.object({ id: groupId, title: z.string(), icon: z.string().nullable(), pageType: z.string(), key: z.string().max(200).optional() })),
  nextCursor: z.string().max(20).nullable(),
  later: z.array(groupId).optional(),
  writable: z.boolean(),
});
export type MobileDatabaseGroups = z.infer<typeof mobileDatabaseGroupsSchema>;

/**
 * The view that a section on the page of a row shows, for a device that has the rows of the database already: what
 * `GET /api/databases/:id?page=…&section=…` answers the same account, without the rows. A view made for a section belongs to the
 * database whose pages have it, and isn't among those that the copy of the shown database has.
 */
export const mobileDatabaseSectionQuery = z.strictObject({
  databaseId: z.string().min(1).max(100),
  page: z.string().min(1).max(100),
  section: z.string().min(1).max(100),
});
export const mobileDatabaseSectionSchema = z.object({
  /** Null: it was deleted. */
  view: z
    .object({
      // Empty: `UNSAVED_VIEW`, for somebody who has only some projects of the database.
      id: z.string().max(100),
      name: z.string(),
      type: z.enum(VIEW_TYPES),
      config: z.custom<ViewConfig>((value) => !!value && typeof value === "object" && !Array.isArray(value)),
      position: z.number(),
    })
    .nullable(),
});
export type MobileDatabaseSection = z.infer<typeof mobileDatabaseSectionSchema>;

/**
 * The activity of a row, as `GET /api/pages/:id/activity` answers a browser and a device alike. A device reads the answer
 * with this, so that what it keeps and draws is of a kind it knows. A kind or a way that is new to it fails the answer: an entry
 * left out would say that nothing happened.
 */
const activityValueSchema = z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("number"), number: z.number() }),
  z.object({ type: z.literal("date"), start: z.string(), end: z.string().nullable() }),
  z.object({ type: z.literal("checkbox"), checked: z.boolean() }),
  z.object({ type: z.literal("option"), option: z.object({ name: z.string(), color: z.enum(OPTION_COLORS), group: z.enum(STATUS_GROUPS).optional() }) }),
  z.object({ type: z.literal("person"), name: z.string().nullable() }),
  z.object({ type: z.literal("file"), name: z.string() }),
  z.object({ type: z.literal("row"), id: groupId, title: z.string(), icon: z.string().nullable(), pageType: z.string().nullable(), key: z.string().nullable() }),
  z.object({ type: z.literal("row"), id: z.null() }),
]);
const activityValues = z.array(activityValueSchema);
const activityMore = z.number().int().nonnegative();
const activityBase = {
  id: groupId,
  at: z.iso.datetime(),
  person: z.object({ id: z.string(), name: z.string(), avatarUrl: z.string().nullable() }).nullable(),
};
export const mobileRowActivitySchema = z.object({
  entries: z.array(
    z.discriminatedUnion("type", [
      z.object({
        ...activityBase,
        type: z.literal("change"),
        kind: z.enum(ROW_CHANGE_KINDS),
        source: z.enum(CHANGE_SOURCES),
        via: z.object({ type: z.enum(CHANGE_EXECUTORS), name: z.string().nullable() }).nullable(),
        cells: z.array(
          z.object({
            propertyId: z.string().nullable(),
            name: z.string(),
            type: z.enum(PROPERTY_TYPES).nullable(),
            format: z.object({ decimals: z.number().optional(), currency: z.string().optional() }).optional(),
            change: z.discriminatedUnion("type", [
              z.object({ type: z.literal("value"), before: activityValues, after: activityValues }),
              z.object({ type: z.literal("list"), removed: activityValues, added: activityValues, moreRemoved: activityMore, moreAdded: activityMore }),
              z.object({ type: z.literal("some") }),
            ]),
            column: z.enum(["deleted", "type", "option"]).optional(),
          }),
        ),
      }),
      z.object({ ...activityBase, type: z.literal("comment"), threadId: groupId, reply: z.boolean(), text: z.string() }),
      z.object({ ...activityBase, type: z.literal("text"), agent: z.string().nullable(), restored: z.boolean() }),
    ]),
  ),
  next: z.string().min(1).max(500).nullable(),
  unrecorded: z.boolean(),
}) satisfies z.ZodType<ActivityPage>;

/**
 * Saved-view membership (archive issue 246): which rows a saved view of a database or linked placement shows the
 * asking account, in the browser's order, for a view the device cannot evaluate itself (a plugin formula, an input the
 * projection does not carry). At most MAX_VIEWS views per request and MAX_ROWS rows per view; a view with more rows is
 * answered `too_large` without ids. Each view has a revision; the ETag of a reply is the requested views' revisions
 * joined by ".", in request order, so a device that knows all of them asks with If-None-Match and receives 304.
 */
export const MOBILE_DATABASE_MEMBERSHIP_MAX_VIEWS = 8;
export const MOBILE_DATABASE_MEMBERSHIP_MAX_ROWS = 5_000;
const membershipId = z.string().min(1).max(100);
const membershipRevision = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
export const mobileDatabaseMembershipQuery = z
  .strictObject({
    databaseId: membershipId,
    pageId: membershipId.optional(),
    blockId: membershipId.optional(),
    views: z
      .string()
      .max(MOBILE_DATABASE_MEMBERSHIP_MAX_VIEWS * 101)
      .transform((ids) => ids.split(","))
      .pipe(z.array(membershipId).min(1).max(MOBILE_DATABASE_MEMBERSHIP_MAX_VIEWS)),
  })
  .refine(({ pageId, blockId }) => !!pageId === !!blockId)
  .refine(({ views }) => new Set(views).size === views.length);
const membershipView = z.discriminatedUnion("state", [
  z.object({ id: membershipId, revision: membershipRevision, state: z.literal("listed"), basis: z.string().max(256 * 1024), rows: z.array(membershipId).max(MOBILE_DATABASE_MEMBERSHIP_MAX_ROWS) }),
  z.object({ id: membershipId, revision: membershipRevision, state: z.literal("too_large"), basis: z.string().max(256 * 1024) }),
  // Not a saved view of this selection (deleted, or another placement's).
  z.object({ id: membershipId, revision: membershipRevision, state: z.literal("unknown") }),
]);
export const mobileDatabaseMembershipSchema = z.object({
  evaluatedAt: z.number().int().nonnegative(),
  views: z.array(membershipView).max(MOBILE_DATABASE_MEMBERSHIP_MAX_VIEWS),
});
export type MobileDatabaseMembership = z.infer<typeof mobileDatabaseMembershipSchema>;
export type MobileDatabaseViewMembership = MobileDatabaseMembership["views"][number];

/** What a membership list was computed from: the view's filters and sorts, the same text on server and device. */
export function mobileViewMembershipBasis(config: Pick<DatabaseViewInfo["config"], "filters" | "filterMode" | "simpleFilters" | "sorts">): string {
  return JSON.stringify([config.filters ?? [], config.filterMode ?? "and", config.simpleFilters ?? [], config.sorts ?? []]);
}

/** The ETag of a membership reply: its views' revisions in request order. */
export const mobileDatabaseMembershipTag = (revisions: readonly string[]) => `"${revisions.join(".")}"`;

/** Which of two copies is newer: `seq` counts what this person's devices were sent, and only says something beside another of theirs. */
export interface MobileDatabaseWatermark {
  incarnation: string;
  seq: string;
}

export type MobileDatabaseFrame =
  | {
      type: "schema";
      databaseId: string;
      properties: DatabaseProperty[];
      role: PageRole;
      database?: { title: string; icon: string | null; locked: boolean };
      linked?: { pageId: string; blockId: string; canEditViews: boolean; inherited: boolean };
      /**
       * The reader has only some projects of the database: this copy holds their rows, and the columns, options and views cut
       * down to these. `role` is "viewer" then, and a row has a `role` where it gives more. The rest as in `DatabaseData`.
       */
      part?: Pick<DatabaseData, "accessPropertyId" | "limits"> & { createIn: string[] };
      /**
       * The same for a reader of the whole database who may change some of its rows (each has its `role` then), and in the copy of one
       * row for its editor, who may not change the database.
       */
      rights?: Pick<DatabaseData, "accessPropertyId" | "limits"> & { createIn: string[] };
    }
  | { type: "view"; view: DatabaseViewInfo }
  /** Always sent, `document` null for the standard page. `version` null: a part of it, for somebody who can't read the whole database. */
  | ({ type: "presentation"; databaseId: string } & PresentationState)
  /**
   * Nothing twice: `row.values` leaves out empty cells (`null`). `computed` holds formulas and rollups alone, without those
   * that are empty and carry no mark. A relation's value is the one in `row.values`, without the rows its reader can't read.
   */
  | {
      type: "row";
      after: string | null;
      row: DatabaseRow;
      computed: Record<string, { value: CellValue; clock?: true; partial?: "unavailable" | "plugin-function" | "different-result" }>;
      /**
       * Keys the row had before (WEB-1), by which its reader may still find it; `row.keys` has those it has now. To look up
       * and never to show as the row's own.
       */
      formerKeys?: string[];
      /**
       * Another text as soon as a file of its section "Files" is added, renamed or deleted, or the row is locked or unlocked: the list
       * has to be asked for again (`GET /api/pages/:id/attachments`). Missing for an unlocked row without files, and where no layout
       * of the database shows them.
       */
      files?: string;
    }
  | { type: "relatedSchema"; databaseId: string; properties: DatabaseProperty[] }
  | {
      type: "relatedRow";
      databaseId: string;
      label: RelatedRow;
      raw: EvaluationRow;
    }
  | { type: "person"; id: string; name: string };

export type MobileDatabaseChange = { op: "upsert"; key: string; frame: MobileDatabaseFrame } | { op: "remove"; key: string };

/** Signed proofs that a column change is based on: its settings, its cells, and the order of the columns. */
export interface MobileDatabasePropertyRevisions {
  order: string;
  properties: Record<string, { property: string; cells: string }>;
}

export interface MobileDatabasePage {
  evaluatorRevision: number;
  locale: Locale;
  timeZone: string;
  evaluatedAt: number;
  watermark: MobileDatabaseWatermark;
  staleDependencies: string[];
  cursor: MobileDatabaseCursor;
  more: boolean;
  /** Stage a fresh copy for this selector and replace all previous frames after the final page. */
  replace?: true;
  changes: MobileDatabaseChange[];
  /** Applied IDs from the caller's pendingCommands query, present on the final page. */
  settledCommands?: string[];
  /**
   * On a final page, for a database whose columns this device may change, and as its frames show them: the proofs that
   * differ from those at the cursor. All of them in a projection, a replacement and on request.
   */
  propertyRevisions?: Partial<Pick<MobileDatabasePropertyRevisions, "order">> & Pick<MobileDatabasePropertyRevisions, "properties">;
}

export function mobileDatabaseRows(frames: Iterable<MobileDatabaseFrame>): Extract<MobileDatabaseFrame, { type: "row" }>[] {
  return mobileDatabaseRowOrder(
    Array.from(frames).filter((frame): frame is Extract<MobileDatabaseFrame, { type: "row" }> => frame.type === "row"),
    ({ row }) => row.id,
  );
}

/** Walk the same chain using only IDs and predecessors when full rows are on disk. */
export function mobileDatabaseRowOrder<Row extends { after: string | null }>(rows: Iterable<Row>, idOf: (row: Row) => string): Row[] {
  const next = new Map<string | null, Row>();
  for (const row of rows) {
    if (next.has(row.after)) throw new Error("Invalid database row order.");
    next.set(row.after, row);
  }
  const ordered: Row[] = [];
  let predecessor: string | null = null;
  while (next.has(predecessor)) {
    const row: Row = next.get(predecessor)!;
    ordered.push(row);
    next.delete(predecessor);
    predecessor = idOf(row);
  }
  if (next.size) throw new Error("Invalid database row order.");
  return ordered;
}

export function mobileDatabaseFrameKey(frame: MobileDatabaseFrame): string {
  switch (frame.type) {
    case "schema":
    case "presentation":
      return frame.type;
    case "view":
      return JSON.stringify([frame.type, frame.view.id]);
    case "row":
      return JSON.stringify([frame.type, frame.row.id]);
    case "relatedSchema":
      return JSON.stringify([frame.type, frame.databaseId]);
    case "relatedRow":
      return JSON.stringify([frame.type, frame.databaseId, frame.raw.id]);
    case "person":
      return JSON.stringify([frame.type, frame.id]);
  }
}

/** Adapt all the frames in a fully applied projection to the evaluator callbacks. */
export function mobileDatabaseInputs(frames: Iterable<MobileDatabaseFrame>) {
  const people = new Map<string, string>();
  const related = new Map<string, { properties: DatabaseProperty[]; rows: Map<string, Extract<MobileDatabaseFrame, { type: "relatedRow" }>> }>();
  for (const frame of frames) {
    if (frame.type === "person") people.set(frame.id, frame.name);
    if (frame.type === "relatedSchema") {
      const existing = related.get(frame.databaseId);
      related.set(frame.databaseId, { properties: frame.properties, rows: existing?.rows ?? new Map() });
    }
    if (frame.type === "relatedRow") {
      let target = related.get(frame.databaseId);
      if (!target) {
        target = { properties: [], rows: new Map() };
        related.set(frame.databaseId, target);
      }
      target.rows.set(frame.raw.id, frame);
    }
  }
  const inputs = new Map<string, EvaluationRelatedDatabase>();
  for (const [id, database] of related) {
    const rawRows = new Map<string, EvaluationRow>();
    inputs.set(id, {
      properties: database.properties,
      completeProperties: false,
      row: (id) => {
        const row = database.rows.get(id);
        if (!row) return { kind: "unavailable" };
        let raw = rawRows.get(id);
        if (!raw) {
          const cellAccess = { ...row.raw.cellAccess };
          for (const property of database.properties) {
            if (property.type !== "title" && property.type !== "formula" && !Object.hasOwn(row.raw.values, property.id))
              cellAccess[property.id] = "unavailable";
          }
          raw = { ...row.raw, cellAccess };
          rawRows.set(id, raw);
        }
        return { kind: "available", value: { label: row.label.title, raw: { kind: "available", value: raw } } };
      },
    });
  }
  return {
    personName: (id: string) => people.get(id) ?? "",
    relatedDatabase: (id: string): EvaluationInput<EvaluationRelatedDatabase> => {
      const database = inputs.get(id);
      return database ? { kind: "available", value: database } : { kind: "empty" };
    },
  };
}
