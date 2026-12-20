import { z } from "zod";
import type { CellValue, DatabaseProperty, DatabaseRow, DatabaseViewInfo, RelatedRow } from "./databases.js";
import type { EvaluationInput, EvaluationRelatedDatabase, EvaluationRow } from "./database-evaluation.js";
import type { Locale } from "./i18n/index.js";
import type { PageRole } from "./pages.js";
import { mobileCatalogClockSchema } from "./mobile-catalog.js";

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
    }
  | { type: "view"; view: DatabaseViewInfo }
  | {
      type: "row";
      after: string | null;
      row: DatabaseRow;
      computed: Record<string, { value: CellValue; clock?: true; partial?: "unavailable" | "plugin-function" | "different-result" }>;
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
      return "schema";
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
