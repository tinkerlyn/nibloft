import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import {
  ANNOTATION_COLORS,
  ANNOTATION_ID,
  ANNOTATION_LIMITS,
  LABELED_COLORS,
  READER_PREFERENCE_FIELDS,
  READER_ZOOMS,
  anchorFirstPage,
  anchorQuote,
  anchorSchemaFor,
  annotationInput,
  annotationPatchInput,
  atLeast,
  fileQuoteAttrs,
  readerPreferenceValues,
  t,
  type AnnotationAnchor,
  type AnnotationBatchInput,
  type AnnotationBatchResult,
  type AnnotationColor,
  type AnnotationInput,
  type AnnotationKind,
  type AnnotationPatchInput,
  type AnnotationReferences,
  type AnnotationsResponse,
  type FileAnnotation,
  type PageRole,
  type ReaderSettings,
  type ReaderSettingsInput,
  type ReadingState,
  type ReadingStateInput,
} from "@nibloft/shared";
import type { Db, DbLike } from "./db/index.js";
import { annotationReferences, attachments, counters, fileAnnotations, pages, readingStates, users } from "./db/schema.js";
import type { ProseMirrorNode } from "./collab.js";
import { HttpError, notFound, parseBody } from "./http.js";
import { advancePreferenceClocks } from "./mobile/parity/account-admin/preferences.js";
import { getPageRole, requirePageRole } from "./permissions.js";

/**
 * Annotations on attached files, for the file reader (web, and later a native app working offline). See
 * docs/READER.md. In short:
 * - ids come from the client, and identical browser writes on a live annotation are idempotent;
 * - each change gets the next number of the "annotations" counter (`seq`): GET …?since=<cursor> gives what changed
 *   after it, deletions as tombstones, kept TOMBSTONE_DAYS;
 * - `rev` grows on each change of an annotation; a client sending `baseRev` gets 409 (and the current version) when
 *   someone else changed it meanwhile, otherwise the last write wins.
 * Reading needs access to the page the file is attached to; annotating, the "commenter" role (an annotation is like a
 * comment); changing other people's annotations, the "editor" role.
 */

type AnnotationRow = typeof fileAnnotations.$inferSelect;

/** Tombstones of deleted annotations are kept this long, then purged (hourly, from index.ts). */
export const TOMBSTONE_DAYS = 90;
const SEQ = "annotations";
/** The highest seq purged so far: a cursor older than it can't be answered with changes only. */
const PURGED = "annotations_purged";

function counter(db: DbLike, name: string): number {
  return db.select({ value: counters.value }).from(counters).where(eq(counters.name, name)).get()?.value ?? 0;
}

function nextSeq(db: DbLike): number {
  return db
    .insert(counters)
    .values({ name: SEQ, value: 1 })
    .onConflictDoUpdate({ target: counters.name, set: { value: sql`${counters.value} + 1` } })
    .returning({ value: counters.value })
    .get().value;
}

/** The cursor of the latest change, of any file. */
export const annotationCursor = (db: DbLike) => String(counter(db, SEQ));

/** The attachment and the caller's access to its page: 404 without it, as for the file itself. */
export function fileAccess(db: DbLike, userId: string, attachmentId: string) {
  const attachment = db.select().from(attachments).where(eq(attachments.id, attachmentId)).get();
  if (!attachment) throw notFound();
  const { page, role } = requirePageRole(db, userId, attachment.pageId, "viewer");
  return { attachment, page, role };
}

export const canAnnotate = (role: PageRole | null) => atLeast(role, "commenter");
export const canEditAll = (role: PageRole | null) => atLeast(role, "editor");
export const canEditAnnotation = (role: PageRole, userId: string, authorId: string | null) => authorId === userId || canEditAll(role);

function namesOf(db: DbLike, ids: (string | null)[]): Map<string, string> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (!wanted.length) return new Map();
  return new Map(
    db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(inArray(users.id, wanted))
      .all()
      .map((u) => [u.id, u.name]),
  );
}

function toAnnotation(r: AnnotationRow, names: Map<string, string>): FileAnnotation {
  return {
    id: r.id,
    attachmentId: r.attachmentId,
    kind: r.kind as AnnotationKind,
    color: r.color as AnnotationColor,
    page: r.page,
    anchor: r.anchor as unknown as AnnotationAnchor,
    comment: r.comment,
    fileSha: r.fileSha,
    rev: r.rev,
    createdBy: r.createdBy,
    createdByName: (r.createdBy && names.get(r.createdBy)) ?? "",
    updatedBy: r.updatedBy,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    deletedAt: r.deletedAt?.toISOString() ?? null,
  };
}

export const toAnnotations = (db: DbLike, rows: AnnotationRow[]) => {
  const names = namesOf(
    db,
    rows.map((r) => r.createdBy),
  );
  return rows.map((r) => toAnnotation(r, names));
};

export function getAnnotation(db: DbLike, attachmentId: string, id: string, maxAnchorBytes?: number): FileAnnotation | null {
  const row = db
    .select()
    .from(fileAnnotations)
    .where(
      and(
        eq(fileAnnotations.id, id),
        eq(fileAnnotations.attachmentId, attachmentId),
        maxAnchorBytes === undefined ? undefined : sql`octet_length(${fileAnnotations.anchor}) <= ${maxAnchorBytes}`,
      ),
    )
    .get();
  return row ? toAnnotations(db, [row])[0]! : null;
}

/** "since" from the query string: a cursor given by an earlier answer. */
export function parseCursor(since: string | undefined): number | null {
  if (since === undefined || since === "") return null;
  if (!/^\d{1,15}$/.test(since)) throw new HttpError(400, "invalid_input", t("error.invalidField", { field: "since", message: "not a cursor" }));
  return Number(since);
}

/**
 * The annotations of a file: all the live ones, or (with a cursor) those changed after it and the ids of those deleted.
 * A cursor older than the tombstones still kept gets the whole set, marked `full`.
 */
export function listAnnotations(db: Db, attachmentId: string, since: number | null): AnnotationsResponse {
  const cursor = annotationCursor(db);
  const full = since === null || since < counter(db, PURGED);
  if (full) {
    const rows = db
      .select()
      .from(fileAnnotations)
      .where(and(eq(fileAnnotations.attachmentId, attachmentId), isNull(fileAnnotations.deletedAt)))
      .orderBy(asc(fileAnnotations.page), asc(fileAnnotations.createdAt), asc(fileAnnotations.id))
      .all();
    return { annotations: toAnnotations(db, rows), deleted: [], cursor, full: true };
  }
  const rows = db
    .select()
    .from(fileAnnotations)
    .where(and(eq(fileAnnotations.attachmentId, attachmentId), gt(fileAnnotations.seq, since)))
    .orderBy(asc(fileAnnotations.seq))
    .all();
  return {
    annotations: toAnnotations(
      db,
      rows.filter((r) => !r.deletedAt),
    ),
    deleted: rows.filter((r) => r.deletedAt).map((r) => r.id),
    cursor,
    full: false,
  };
}

/** Who writes, and on which file. `fileSha` is the file's current SHA-256, given to new anchors. */
export interface WriteContext {
  userId: string;
  role: PageRole;
  attachmentId: string;
  fileSha: string | null;
  originalMissing?: boolean;
}

const cannotAnnotate = () => new HttpError(403, "forbidden", t("error.cannotAnnotate"));
const notYours = () => new HttpError(403, "forbidden", t("error.notYourAnnotation"));
const conflict = (db: DbLike, row: AnnotationRow) =>
  new HttpError(409, "annotation_conflict", t("error.annotationConflict"), { annotation: toAnnotations(db, [row])[0] });

/** Annotating needs "commenter"; someone else's annotation (or one whose author is gone), "editor". */
function checkWrite(ctx: WriteContext, row: AnnotationRow | undefined) {
  if (!canAnnotate(ctx.role)) throw cannotAnnotate();
  if (row && !canEditAnnotation(ctx.role, ctx.userId, row.createdBy)) throw notYours();
}

function checkId(id: string) {
  if (!ANNOTATION_ID.test(id)) throw new HttpError(400, "invalid_input", t("error.invalidField", { field: "id", message: "must be a UUID" }));
}

function checkAnchorSize(anchor: unknown) {
  const bytes = Buffer.byteLength(JSON.stringify(anchor));
  if (bytes > ANNOTATION_LIMITS.anchorBytes)
    throw new HttpError(
      400,
      "invalid_input",
      t("error.invalidField", { field: "anchor", message: `too large (${bytes} bytes, at most ${ANNOTATION_LIMITS.anchorBytes})` }),
    );
}

function findRow(db: DbLike, id: string) {
  return db.select().from(fileAnnotations).where(eq(fileAnnotations.id, id)).get();
}

/** The row of an id, which must be an annotation of this file (an id used on another file is refused). */
function rowOf(db: DbLike, ctx: WriteContext, id: string) {
  checkId(id);
  const row = findRow(db, id);
  if (row && row.attachmentId !== ctx.attachmentId) throw new HttpError(409, "id_in_use", t("error.annotationIdInUse"));
  return row;
}

type Fields = Pick<AnnotationRow, "kind" | "color" | "page" | "anchor" | "quote" | "comment" | "fileSha">;
const sameFields = (row: AnnotationRow, f: Fields) =>
  row.kind === f.kind &&
  row.color === f.color &&
  row.comment === f.comment &&
  row.fileSha === f.fileSha &&
  JSON.stringify(row.anchor) === JSON.stringify(f.anchor);

/** Writes the new state of an annotation: a new rev and the next seq. */
function save(db: DbLike, ctx: WriteContext, id: string, row: AnnotationRow | undefined, f: Partial<Fields> & { deletedAt?: Date | null }): AnnotationRow {
  const now = new Date();
  const seq = nextSeq(db);
  if (row)
    return db
      .update(fileAnnotations)
      .set({ ...f, rev: row.rev + 1, seq, updatedBy: ctx.userId, updatedAt: now })
      .where(eq(fileAnnotations.id, id))
      .returning()
      .get();
  const fields = f as Fields;
  return db
    .insert(fileAnnotations)
    .values({ id, attachmentId: ctx.attachmentId, ...fields, rev: 1, seq, createdBy: ctx.userId, updatedBy: ctx.userId, createdAt: now, updatedAt: now })
    .returning()
    .get();
}

/** Creates or replaces an annotation. A legacy PUT can restore a retained tombstone. */
export function putAnnotation(db: DbLike, ctx: WriteContext, id: string, input: AnnotationInput): FileAnnotation {
  const row = rowOf(db, ctx, id);
  checkWrite(ctx, row);
  if (!row && (input.baseRev || retiredAnnotationId(db, ctx.attachmentId, id))) {
    throw new HttpError(409, "target_deleted", t("error.annotationConflict"));
  }
  if (ctx.originalMissing && input.fileSha === ctx.fileSha) {
    throw new HttpError(409, "file_unavailable", t("error.fileBodyUnavailable"));
  }
  checkAnchorSize(input.anchor);
  const fields: Fields = {
    kind: input.kind,
    color: input.color,
    page: anchorFirstPage(input.anchor),
    anchor: input.anchor as unknown as Record<string, unknown>,
    quote: anchorQuote(input.anchor),
    comment: input.comment || null,
    fileSha: input.fileSha ?? ctx.fileSha ?? row?.fileSha ?? null,
  };
  if (row && !row.deletedAt && sameFields(row, fields)) return toAnnotations(db, [row])[0]!;
  if (row && input.baseRev !== undefined && input.baseRev !== row.rev) throw conflict(db, row);
  return toAnnotations(db, [save(db, ctx, id, row, { ...fields, deletedAt: null })])[0]!;
}

function retiredAnnotationId(db: DbLike, attachmentId: string, id: string) {
  return db.get(sql`SELECT 1 FROM mobile_annotation_retired_ids WHERE attachment_id = ${attachmentId} AND annotation_id = ${id}`);
}

/** Changes some fields (PATCH). A deleted annotation answers 409 with its tombstone. */
export function patchAnnotation(db: DbLike, ctx: WriteContext, id: string, input: AnnotationPatchInput): FileAnnotation {
  const row = rowOf(db, ctx, id);
  if (!row) throw notFound();
  checkWrite(ctx, row);
  if (row.deletedAt) throw conflict(db, row);
  const anchor = input.anchor === undefined ? undefined : parseBody(anchorSchemaFor(row.kind as AnnotationKind), input.anchor);
  if (anchor) checkAnchorSize(anchor);
  const fields: Fields = {
    kind: row.kind,
    color: input.color ?? row.color,
    page: anchor ? anchorFirstPage(anchor) : row.page,
    anchor: (anchor as unknown as Record<string, unknown>) ?? row.anchor,
    quote: anchor ? anchorQuote(anchor) : row.quote,
    comment: input.comment === undefined ? row.comment : input.comment || null,
    // A new anchor is placed on the file as it is now.
    fileSha: anchor ? (ctx.fileSha ?? row.fileSha) : row.fileSha,
  };
  if (sameFields(row, fields)) return toAnnotations(db, [row])[0]!;
  if (input.baseRev !== undefined && input.baseRev !== row.rev) throw conflict(db, row);
  return toAnnotations(db, [save(db, ctx, id, row, fields)])[0]!;
}

/** Deletes an annotation (DELETE), keeping a tombstone. Deleting it again answers the same tombstone. */
export function deleteAnnotation(db: DbLike, ctx: WriteContext, id: string, baseRev?: number): FileAnnotation {
  const row = rowOf(db, ctx, id);
  if (!row) throw notFound();
  checkWrite(ctx, row);
  if (row.deletedAt) return toAnnotations(db, [row])[0]!;
  if (baseRev !== undefined && baseRev !== row.rev) throw conflict(db, row);
  return toAnnotations(db, [save(db, ctx, id, row, { deletedAt: new Date() })])[0]!;
}

/**
 * Applies a device's outbox: operations in order, in one transaction. Each is checked like the same request alone; one
 * that fails is reported with its status and skipped.
 */
export function applyAnnotationBatch(db: DbLike, ctx: WriteContext, operations: AnnotationBatchInput["operations"]): AnnotationBatchResult[] {
  return db.transaction((tx) =>
    operations.map((op): AnnotationBatchResult => {
      try {
        const annotation =
          op.op === "put"
            ? putAnnotation(tx, ctx, op.id, parseBody(annotationInput, op.body))
            : op.op === "patch"
              ? patchAnnotation(tx, ctx, op.id, parseBody(annotationPatchInput, op.body ?? {}))
              : deleteAnnotation(tx, ctx, op.id, op.baseRev);
        return { id: op.id, status: 200, annotation };
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        return { id: op.id, status: err.statusCode, error: err.code, message: err.message, ...(err.data ?? {}) };
      }
    }),
  );
}

/** Removes tombstones older than TOMBSTONE_DAYS, remembering the newest seq removed (see listAnnotations). */
export function purgeAnnotationTombstones(db: Db, now = Date.now()): number {
  const before = new Date(now - TOMBSTONE_DAYS * 86_400_000);
  return db.transaction((tx) => {
    const old = and(isNotNull(fileAnnotations.deletedAt), lt(fileAnnotations.deletedAt, before));
    const newest = tx
      .select({ seq: sql<number | null>`max(${fileAnnotations.seq})` })
      .from(fileAnnotations)
      .where(old)
      .get()?.seq;
    if (!newest) return 0;
    if (newest > counter(tx, PURGED))
      tx.insert(counters)
        .values({ name: PURGED, value: newest })
        .onConflictDoUpdate({ target: counters.name, set: { value: newest } })
        .run();
    return tx.delete(fileAnnotations).where(old).run().changes;
  });
}

// Reading position.

export function getReadingState(db: Db, userId: string, attachmentId: string): ReadingState | null {
  const row = db
    .select()
    .from(readingStates)
    .where(and(eq(readingStates.userId, userId), eq(readingStates.attachmentId, attachmentId)))
    .get();
  return row ? { page: row.page, offset: row.offset, zoom: (row.zoom as ReadingState["zoom"]) ?? null, updatedAt: row.updatedAt.toISOString() } : null;
}

/** Keeps where the user is in a file; a position older than the one kept (`at`, from a device offline) is ignored. */
export function setReadingState(db: Db, userId: string, attachmentId: string, input: ReadingStateInput): ReadingState {
  const at = input.at ? new Date(Math.min(Date.parse(input.at), Date.now())) : new Date();
  const current = getReadingState(db, userId, attachmentId);
  if (current && Date.parse(current.updatedAt) > at.getTime()) return current;
  const values = { page: input.page, offset: input.offset, zoom: input.zoom ?? null, updatedAt: at };
  db.insert(readingStates)
    .values({ userId, attachmentId, ...values })
    .onConflictDoUpdate({ target: [readingStates.userId, readingStates.attachmentId], set: values })
    .run();
  return getReadingState(db, userId, attachmentId)!;
}

// Reader settings, the user's own.

/** The settings with their defaults (labels in the user's language). */
export function readerSettings(stored: Record<string, unknown>): ReaderSettings {
  const labels = (stored.colorLabels && typeof stored.colorLabels === "object" ? stored.colorLabels : {}) as Record<string, unknown>;
  const colorLabels = Object.fromEntries(
    ANNOTATION_COLORS.map((c) => [
      c,
      typeof labels[c] === "string"
        ? labels[c]
        : (LABELED_COLORS as readonly string[]).includes(c)
          ? t(`reader.label.${c as (typeof LABELED_COLORS)[number]}`)
          : "",
    ]),
  ) as Record<AnnotationColor, string>;
  const zoom = stored.defaultZoom;
  return {
    ...stored,
    colorLabels,
    defaultColor: (ANNOTATION_COLORS as readonly unknown[]).includes(stored.defaultColor) ? (stored.defaultColor as AnnotationColor) : "yellow",
    defaultZoom:
      (READER_ZOOMS as readonly unknown[]).includes(zoom) || (typeof zoom === "number" && zoom >= 0.1 && zoom <= 10)
        ? (zoom as ReaderSettings["defaultZoom"])
        : "fit-width",
    dimPagesInDarkMode: typeof stored.dimPagesInDarkMode === "boolean" ? stored.dimPagesInDarkMode : true,
    showOthersAnnotations: typeof stored.showOthersAnnotations === "boolean" ? stored.showOthersAnnotations : true,
    quoteTarget: stored.quoteTarget === "ask" ? "ask" : "side-pane",
  };
}

export function getReaderSettings(db: Db, userId: string): ReaderSettings {
  const row = db.select({ s: users.readerSettings }).from(users).where(eq(users.id, userId)).get();
  return readerSettings(row?.s ?? {});
}

/**
 * Stores the settings given; labels are merged color by color. Keys of newer clients are kept as they are. Returns
 * the stored settings, or null when they would grow past the size limit. The fields that changed advance their
 * preference clocks, as a browser edit of the other synced preferences does, so an iPad's older queued edit loses.
 */
export function writeReaderSettings(db: DbLike, userId: string, input: ReaderSettingsInput): Record<string, unknown> | null {
  const stored = db.select({ s: users.readerSettings }).from(users).where(eq(users.id, userId)).get()?.s ?? {};
  const next: Record<string, unknown> = { ...stored, ...input };
  if (input.colorLabels) next.colorLabels = { ...((stored.colorLabels as object | undefined) ?? {}), ...input.colorLabels };
  if (JSON.stringify(next).length > 16_000) return null;
  db.update(users).set({ readerSettings: next }).where(eq(users.id, userId)).run();
  const before = readerPreferenceValues(stored);
  const after = readerPreferenceValues(next);
  advancePreferenceClocks(
    db,
    userId,
    READER_PREFERENCE_FIELDS.filter((field) => before[field] !== after[field]),
  );
  return next;
}

/** Changes the settings given; labels are merged color by color. Keys of newer clients are kept as they are. */
export function updateReaderSettings(db: Db, userId: string, input: ReaderSettingsInput): ReaderSettings {
  const next = db.transaction((tx) => writeReaderSettings(tx, userId, input), { behavior: "immediate" });
  if (!next) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  return readerSettings(next);
}

// Quotes of files in pages (fileQuote blocks), for "Quoted in".

export interface FoundQuote {
  attachmentId: string;
  annotationId: string | null;
  blockId: string | null;
  page: number;
}

/** The fileQuote blocks of a page's content, in their order. */
export function findFileQuotes(content: ProseMirrorNode | null | undefined): FoundQuote[] {
  const out: FoundQuote[] = [];
  const walk = (node: ProseMirrorNode) => {
    if (node.type === "fileQuote") {
      const a = fileQuoteAttrs(node.attrs);
      if (a) out.push({ attachmentId: a.attachmentId, annotationId: a.annotationId, blockId: a.blockId ?? null, page: a.page });
      return;
    }
    for (const c of node.content ?? []) walk(c);
  };
  if (content) walk(content);
  return out;
}

/** Reads again the quotes of the pages the triggers marked (at most `max`). Templates have none: the pages made from them do. */
export function refreshAnnotationReferences(db: Db, max = 2000): number {
  const client = db.$client;
  const stale = client
    .prepare(
      `SELECT s.page_id AS id, p.content_json AS json, p.template AS template
         FROM annotation_references_stale s LEFT JOIN pages p ON p.id = s.page_id
        LIMIT ?`,
    )
    .all(max) as { id: string; json: string | null; template: number | null }[];
  if (!stale.length) return 0;
  const done = client.prepare(`DELETE FROM annotation_references_stale WHERE page_id = ?`);
  db.transaction((tx) => {
    for (const r of stale) {
      let quotes: FoundQuote[] = [];
      if (r.json && !r.template) {
        try {
          quotes = findFileQuotes(JSON.parse(r.json) as ProseMirrorNode);
        } catch {
          quotes = [];
        }
      }
      tx.delete(annotationReferences).where(eq(annotationReferences.pageId, r.id)).run();
      if (r.template !== null && quotes.length)
        for (let i = 0; i < quotes.length; i += 200)
          tx.insert(annotationReferences)
            .values(quotes.slice(i, i + 200).map((q, j) => ({ pageId: r.id, position: i + j, ...q })))
            .run();
      done.run(r.id);
    }
  });
  return stale.length;
}

/** The pages the user can read that quote a file, grouped by annotation (null: quotes without one). */
export function listReferences(db: Db, userId: string, attachmentId: string): AnnotationReferences {
  refreshAnnotationReferences(db);
  const rows = db
    .select({ annotationId: annotationReferences.annotationId, page: pages })
    .from(annotationReferences)
    .innerJoin(pages, eq(pages.id, annotationReferences.pageId))
    .where(eq(annotationReferences.attachmentId, attachmentId))
    .orderBy(asc(annotationReferences.pageId), asc(annotationReferences.position))
    .all();
  const groups = new Map<string | null, Map<string, AnnotationReferences["references"][number]["pages"][number]>>();
  const visible = new Map<string, boolean>();
  for (const r of rows) {
    // A quote in a synced block is listed under the page where the block lives.
    const shown = r.page.kind === "block" && r.page.parentId ? db.select().from(pages).where(eq(pages.id, r.page.parentId)).get() : r.page;
    if (!shown || shown.kind === "block") continue;
    let ok = visible.get(r.page.id);
    if (ok === undefined) visible.set(r.page.id, (ok = atLeast(getPageRole(db, userId, r.page.id), "viewer")));
    if (!ok) continue;
    let group = groups.get(r.annotationId);
    if (!group) groups.set(r.annotationId, (group = new Map()));
    group.set(shown.id, { id: shown.id, title: shown.title, icon: shown.icon, workspaceId: shown.workspaceId });
  }
  return { references: [...groups].map(([annotationId, found]) => ({ annotationId, pages: [...found.values()] })) };
}

/** What the reader's info route says about the permissions of the caller. */
export const filePermissions = (role: PageRole, locked = false) => ({
  role,
  canAnnotate: !locked && canAnnotate(role),
  canEditAll: !locked && canEditAll(role),
});
