import { z } from "zod";
import type { WorkspaceKind } from "./workspaces.js";

/**
 * Annotations on attached files (PDF reader). Made to be synced: ids come from the client (a device offline makes
 * them), writes are idempotent upserts, and changes are read back from a cursor with tombstones for deletions.
 * Coordinates are fractions (0..1) of the unrotated page box, from its top-left corner, so they don't depend on zoom,
 * screen or device. See docs/READER.md.
 */

/** The colors an annotation can have. What each one means is a label of each user (ReaderSettings.colorLabels). */
export const ANNOTATION_COLORS = ["yellow", "green", "blue", "pink", "purple", "orange", "red", "gray"] as const;
export type AnnotationColor = (typeof ANNOTATION_COLORS)[number];

/** Marks on a passage of text. */
export const TEXT_ANNOTATION_KINDS = ["highlight", "underline", "strike"] as const;
/** Every kind; the column is free text, so that a kind added later needs no migration. */
export const ANNOTATION_KINDS = [...TEXT_ANNOTATION_KINDS, "note", "region", "ink"] as const;
export type AnnotationKind = (typeof ANNOTATION_KINDS)[number];

/** The sign a note shows in the margin. */
export const NOTE_SYMBOLS = ["comment", "star", "question", "exclamation", "check", "cross", "bookmark"] as const;
export type NoteSymbol = (typeof NOTE_SYMBOLS)[number];

export const INK_TOOLS = ["pen", "pencil", "marker", "highlighter"] as const;
export type InkTool = (typeof INK_TOOLS)[number];

/** Limits, so that one annotation stays small enough to sync quickly. */
export const ANNOTATION_LIMITS = {
  comment: 10_000,
  quote: 5_000,
  /** Text kept before and after the quote. */
  context: 500,
  /** Pages one annotation spans. */
  pages: 50,
  rectsPerPage: 500,
  strokes: 2_000,
  pointsPerStroke: 5_000,
  /** Points of all the strokes of one annotation. */
  points: 100_000,
  /** The native ink data, base64. */
  nativeData: 2_000_000,
  /** The whole anchor, as JSON. */
  anchorBytes: 3_000_000,
  /** Operations in one batch. */
  batch: 200,
} as const;

/** A UUID (any version): ids of annotations are made by the client. */
export const ANNOTATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const annotationIdSchema = z.string().regex(ANNOTATION_ID, "Must be a UUID.");

const SHA256 = /^[0-9a-f]{64}$/;
const unit = z.number().min(0).max(1);
const pageIndex = z.number().int().min(0).max(100_000);
/** [x, y, width, height], fractions of the page. */
const rect = z.tuple([unit, unit, unit, unit]);
/** [x, y], fractions of the page. */
const point = z.tuple([unit, unit]);
/** [x, y, pressure?, time?]: pressure from 0 to 1, time in ms since the stroke began. */
const inkPoint = z.union([z.tuple([unit, unit]), z.tuple([unit, unit, unit]), z.tuple([unit, unit, unit, z.number().min(0).max(86_400_000)])]);
/** An ink color: one of the palette, or #rrggbb / #rrggbbaa. */
const inkColor = z.union([z.enum(ANNOTATION_COLORS), z.string().regex(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/)]);

const textQuote = z.object({
  quote: z.string().min(1).max(ANNOTATION_LIMITS.quote),
  prefix: z.string().max(ANNOTATION_LIMITS.context).optional(),
  suffix: z.string().max(ANNOTATION_LIMITS.context).optional(),
});

/** Highlight, underline, strike: the boxes of the passage on each page, and its text to find it again. */
export const textAnchorSchema = z.object({
  v: z.literal(1),
  pages: z
    .array(z.object({ page: pageIndex, rects: z.array(rect).min(1).max(ANNOTATION_LIMITS.rectsPerPage) }))
    .min(1)
    .max(ANNOTATION_LIMITS.pages),
  text: textQuote,
});

/** A rectangle drawn on a page (a figure, a formula, a scan). */
export const regionAnchorSchema = z.object({
  v: z.literal(1),
  pages: z
    .array(z.object({ page: pageIndex, rects: z.array(rect).min(1).max(ANNOTATION_LIMITS.rectsPerPage) }))
    .min(1)
    .max(ANNOTATION_LIMITS.pages),
});

/** A comment pinned at a point, or a sign in the margin. */
export const noteAnchorSchema = z.object({
  v: z.literal(1),
  pages: z.array(z.object({ page: pageIndex, point })).length(1),
  symbol: z.enum(NOTE_SYMBOLS).optional(),
});

const inkStroke = z.object({
  tool: z.enum(INK_TOOLS),
  color: inkColor,
  /** Fraction of the page's width. */
  width: z.number().positive().max(0.2),
  points: z.array(inkPoint).min(1).max(ANNOTATION_LIMITS.pointsPerStroke),
});

/**
 * Handwriting. `strokes` is what every client draws; `native` lets a client keep its own drawing data as it is (e.g.
 * an iPad's PencilKit drawing), which other clients ignore.
 */
export const inkAnchorSchema = z
  .object({
    v: z.literal(1),
    pages: z.array(z.object({ page: pageIndex })).length(1),
    strokes: z.array(inkStroke).min(1).max(ANNOTATION_LIMITS.strokes),
    native: z
      .object({
        format: z
          .string()
          .regex(/^[a-z0-9][a-z0-9._-]{0,39}$/)
          .describe("e.g. pencilkit"),
        data: z.base64().max(ANNOTATION_LIMITS.nativeData),
      })
      .optional(),
  })
  .refine((a) => a.strokes.reduce((n, s) => n + s.points.length, 0) <= ANNOTATION_LIMITS.points, {
    message: `At most ${ANNOTATION_LIMITS.points} points in all.`,
    path: ["strokes"],
  });

export type TextAnchor = z.infer<typeof textAnchorSchema>;
export type RegionAnchor = z.infer<typeof regionAnchorSchema>;
export type NoteAnchor = z.infer<typeof noteAnchorSchema>;
export type InkAnchor = z.infer<typeof inkAnchorSchema>;
export type AnnotationAnchor = TextAnchor | RegionAnchor | NoteAnchor | InkAnchor;

/** The anchor's shape for a kind. */
export function anchorSchemaFor(kind: AnnotationKind): z.ZodType<AnnotationAnchor> {
  if (kind === "note") return noteAnchorSchema;
  if (kind === "region") return regionAnchorSchema;
  if (kind === "ink") return inkAnchorSchema;
  return textAnchorSchema;
}

/** The first page an anchor is on (annotations are listed and found by it). */
export const anchorFirstPage = (anchor: { pages: { page: number }[] }) => Math.min(...anchor.pages.map((p) => p.page));

/** The quoted text of a text annotation; null for the other kinds. */
export const anchorQuote = (anchor: unknown): string | null => {
  const quote = (anchor as { text?: { quote?: unknown } } | null)?.text?.quote;
  return typeof quote === "string" ? quote : null;
};

const commentSchema = z.string().max(ANNOTATION_LIMITS.comment);
const baseRev = z.number().int().min(0).optional();
const common = {
  color: z.enum(ANNOTATION_COLORS),
  comment: commentSchema.nullable().optional(),
  /** SHA-256 (hex) of the file the anchor was made on; the server fills in the file's current one when missing. */
  fileSha: z.string().regex(SHA256).optional(),
  /** The rev the client last saw: 0 for "new". When given and stale, the server answers 409 with its version. */
  baseRev,
};

/** PUT /api/attachments/:id/annotations/:annotationId: creates or replaces it. */
export const annotationInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(TEXT_ANNOTATION_KINDS), anchor: textAnchorSchema, ...common }),
  z.object({ kind: z.literal("region"), anchor: regionAnchorSchema, ...common }),
  z.object({ kind: z.literal("note"), anchor: noteAnchorSchema, ...common }),
  z.object({ kind: z.literal("ink"), anchor: inkAnchorSchema, ...common }),
]);
export type AnnotationInput = z.infer<typeof annotationInput>;

/** PATCH …/annotations/:annotationId: the fields given change; the anchor must fit the annotation's kind. */
export const annotationPatchInput = z.object({
  color: z.enum(ANNOTATION_COLORS).optional(),
  comment: commentSchema.nullable().optional(),
  anchor: z.unknown().optional(),
  baseRev,
});
export type AnnotationPatchInput = z.infer<typeof annotationPatchInput>;

/**
 * POST …/annotations/batch: operations applied in order, in one transaction (a device's outbox, replayed). Each item
 * is checked on its own: one that fails is reported and skipped, the others are applied.
 */
export const annotationBatchInput = z.object({
  operations: z
    .array(
      z.object({
        op: z.enum(["put", "patch", "delete"]),
        id: z.string().max(100),
        /** put: an AnnotationInput; patch: an AnnotationPatchInput. */
        body: z.unknown().optional(),
        /** delete: same as the body's baseRev for the other operations. */
        baseRev,
      }),
    )
    .max(ANNOTATION_LIMITS.batch),
});
export type AnnotationBatchInput = z.infer<typeof annotationBatchInput>;

export interface FileAnnotation {
  id: string;
  attachmentId: string;
  kind: AnnotationKind;
  color: AnnotationColor;
  /** The first page it is on, from 0. */
  page: number;
  anchor: AnnotationAnchor;
  comment: string | null;
  /** SHA-256 of the file the anchor was made on. */
  fileSha: string | null;
  /** Grows by one on each change, deletion included. */
  rev: number;
  createdBy: string | null;
  createdByName: string;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
  /** Set on a deleted one (a tombstone, kept a while for devices that sync). */
  deletedAt: string | null;
}

/** GET /api/attachments/:id/annotations[?since=cursor] */
export interface AnnotationsResponse {
  /** Live annotations: all of them, or those changed since the cursor. */
  annotations: FileAnnotation[];
  /** Ids of those deleted since the cursor (always empty without one). */
  deleted: string[];
  /** Pass it as `since` next time. Opaque: compare nothing, store it as it is. */
  cursor: string;
  /**
   * True when `annotations` is the whole set: without `since`, or when the cursor is older than the tombstones kept.
   * The client then replaces what it has rather than merging.
   */
  full: boolean;
}

export interface AnnotationBatchResult {
  id: string;
  /** 200, or the error status the same request alone would have had (400, 403, 404, 409). */
  status: number;
  /** The annotation as it is now (also on a 409). */
  annotation?: FileAnnotation;
  error?: string;
  message?: string;
}

/** Where someone stopped reading a file, for each user: another device opens it there. */
export const READER_ZOOMS = ["fit-width", "fit-page"] as const;
const zoomSchema = z.union([z.enum(READER_ZOOMS), z.number().min(0.1).max(10)]);
export type ReaderZoom = z.infer<typeof zoomSchema>;

export const readingStateInput = z.object({
  page: pageIndex,
  /** How far down the page, 0..1. */
  offset: unit,
  zoom: zoomSchema.nullable().optional(),
  /** When the device was there (ISO): an older position sent late by a device that was offline doesn't win. */
  at: z.iso.datetime({ offset: true }).optional(),
});
export type ReadingStateInput = z.infer<typeof readingStateInput>;

export interface ReadingState {
  page: number;
  offset: number;
  zoom: ReaderZoom | null;
  updatedAt: string;
}

/** Per-user settings of the reader, kept on the server so that every device has them. */
export const QUOTE_TARGETS = ["side-pane", "ask"] as const;
export interface ReaderSettings {
  /** What each color means to this user ("Key term"); "" for no meaning. */
  colorLabels: Record<AnnotationColor, string>;
  defaultColor: AnnotationColor;
  defaultZoom: ReaderZoom;
  /** In dark mode, pages are shown dimmed rather than bright white. */
  dimPagesInDarkMode: boolean;
  showOthersAnnotations: boolean;
  /** Where "quote in a page" goes: the page open beside the file, or a page chosen each time. */
  quoteTarget: (typeof QUOTE_TARGETS)[number];
  /** Settings of newer clients, kept as they are. */
  [key: string]: unknown;
}

const readerSettingsShape = {
  colorLabels: z.partialRecord(z.enum(ANNOTATION_COLORS), z.string().trim().max(60)).optional(),
  defaultColor: z.enum(ANNOTATION_COLORS).optional(),
  defaultZoom: zoomSchema.optional(),
  dimPagesInDarkMode: z.boolean().optional(),
  showOthersAnnotations: z.boolean().optional(),
  quoteTarget: z.enum(QUOTE_TARGETS).optional(),
};

/** PUT /api/me/reader-settings: the settings given change, the others stay. Unknown keys are kept for newer clients. */
export const readerSettingsInput = z
  .object(readerSettingsShape)
  .loose()
  .refine((s) => JSON.stringify(s).length <= 16_000, { message: "Too large." });
export type ReaderSettingsInput = z.infer<typeof readerSettingsInput>;

/** The reader settings the iPad's queued `preferences.set` command can change: the known ones only. */
export const readerPreferencesInput = z.strictObject(readerSettingsShape);
export type ReaderPreferencesInput = z.infer<typeof readerPreferencesInput>;

/** The reader settings that are one preference field each; every color label is a field of its own. */
export const READER_PREFERENCE_KEYS = ["defaultZoom", "quoteTarget", "dimPagesInDarkMode", "showOthersAnnotations", "defaultColor"] as const;
export type ReaderPreferenceKey = (typeof READER_PREFERENCE_KEYS)[number];
export type ReaderPreferenceField = `reader.${ReaderPreferenceKey}` | `reader.colorLabels.${AnnotationColor}`;
export const READER_PREFERENCE_FIELDS: readonly ReaderPreferenceField[] = [
  ...READER_PREFERENCE_KEYS.map((key) => `reader.${key}` as const),
  ...ANNOTATION_COLORS.map((color) => `reader.colorLabels.${color}` as const),
];

/**
 * The reader settings as preference fields: the value stored for each, or null when the account never chose one (the
 * default then applies, color labels in the reader's language). Values an older or newer client stored that this
 * version does not accept read as null too.
 */
export function readerPreferenceValues(stored: Record<string, unknown>): Record<ReaderPreferenceField, string | number | boolean | null> {
  const parsed = (key: ReaderPreferenceKey) => {
    const result = readerSettingsShape[key].safeParse(stored[key]);
    return result.success && result.data !== undefined ? result.data : null;
  };
  const labels = stored.colorLabels && typeof stored.colorLabels === "object" ? (stored.colorLabels as Record<string, unknown>) : {};
  return Object.fromEntries([
    ...READER_PREFERENCE_KEYS.map((key) => [`reader.${key}`, parsed(key)]),
    ...ANNOTATION_COLORS.map((color) => {
      const label = labels[color];
      return [`reader.colorLabels.${color}`, typeof label === "string" && label.length <= 60 ? label : null];
    }),
  ]) as Record<ReaderPreferenceField, string | number | boolean | null>;
}

/** The colors with a label by default (translated: reader.label.<color>); the others have none. */
export const LABELED_COLORS = ["yellow", "green", "blue", "pink"] as const;

/** GET /api/attachments/:id/info */
export interface FileInfo {
  file: {
    id: string;
    filename: string;
    mimeType: string;
    size: number;
    /** SHA-256 of its content (hex); null when the file can't be read. */
    sha256: string | null;
    /** Pages of a PDF, when the server can count them; null otherwise. */
    pageCount: number | null;
    url: string;
    createdAt: string;
  };
  /** The page the file is attached to. */
  page: { id: string; title: string; icon: string | null; kind: string; pageType: string | null };
  /** Its space. */
  workspace: { id: string; name: string; kind: WorkspaceKind };
  permissions: {
    role: string;
    /** May add annotations, and change or delete their own. */
    canAnnotate: boolean;
    /** May change or delete everyone's. */
    canEditAll: boolean;
  };
}

/** GET /api/attachments/:id/references: pages that quote the file (fileQuote blocks), by annotation. */
export interface AnnotationReferences {
  references: {
    /** Null for quotes of a passage that has no annotation. */
    annotationId: string | null;
    pages: { id: string; title: string; icon: string | null; workspaceId: string }[];
  }[];
}

/**
 * The editor block quoting a passage of a file into a page. A block node (atom): everything it shows is in its attrs.
 * `page` is from 0, like annotations.
 */
export const FILE_QUOTE_NODE = "fileQuote";
export interface FileQuoteAttrs {
  attachmentId: string;
  annotationId: string | null;
  page: number;
  quote: string;
  color: AnnotationColor;
  /** Set by the editor, like on other blocks. */
  blockId?: string | null;
}

/** A fileQuote's attrs, cleaned: null when it doesn't name a file. */
export function fileQuoteAttrs(attrs: unknown): FileQuoteAttrs | null {
  const a = (attrs && typeof attrs === "object" ? attrs : {}) as Record<string, unknown>;
  if (typeof a.attachmentId !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(a.attachmentId)) return null;
  const page = Number(a.page);
  return {
    attachmentId: a.attachmentId,
    annotationId: typeof a.annotationId === "string" && ANNOTATION_ID.test(a.annotationId) ? a.annotationId : null,
    page: Number.isInteger(page) && page >= 0 ? page : 0,
    quote: typeof a.quote === "string" ? a.quote.slice(0, ANNOTATION_LIMITS.quote) : "",
    color: (ANNOTATION_COLORS as readonly string[]).includes(String(a.color)) ? (a.color as AnnotationColor) : "yellow",
    ...(typeof a.blockId === "string" && a.blockId ? { blockId: a.blockId } : {}),
  };
}
