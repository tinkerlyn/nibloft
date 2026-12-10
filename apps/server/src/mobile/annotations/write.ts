import {
  MOBILE_ANNOTATION_CURRENT_BYTES,
  MOBILE_COMMAND_FUTURE_MS,
  annotationInput,
  annotationPatchInput,
  type MobileAnnotationBatch,
  type MobileAnnotationCommand,
  type MobileAnnotationOutcome,
  type MobileAnnotationRefusal,
} from "@nibloft/shared";
import { and, eq, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { canEditAnnotation, deleteAnnotation, getAnnotation, patchAnnotation, putAnnotation } from "../../annotations.js";
import type { DbLike } from "../../db/index.js";
import { fileAnnotations } from "../../db/schema.js";
import { HttpError, parseBody } from "../../http.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import { assetActor } from "../assets/receipts.js";
import { commandTime, type Actor } from "../commands/revisions.js";
import { advanceCommandRetention, commandRetention } from "../commands/store.js";
import { annotationFile, assertInspectedFile, inspectAnnotationFile } from "./access.js";

type ConflictReceipt = { id: string; annotationId: string; rev: number };
type RecordedOutcome = Exclude<MobileAnnotationOutcome, { outcome: "stale_base" }> | ConflictReceipt;

function readOutcome(json: string): RecordedOutcome {
  const saved = JSON.parse(json) as RecordedOutcome | { id: string; outcome: "stale_base"; current: { id: string; rev: number } };
  // A database used with the earlier wire format can still hold a full conflict receipt.
  if ("outcome" in saved && saved.outcome === "stale_base") {
    return { id: saved.id, annotationId: saved.current.id, rev: saved.current.rev };
  }
  return saved;
}

function refused(id: string, reason: MobileAnnotationRefusal): Extract<MobileAnnotationOutcome, { outcome: "refused" }> {
  return { id, outcome: "refused", reason };
}

function refusalForError(error: unknown): MobileAnnotationRefusal {
  if (!(error instanceof HttpError)) throw error;
  switch (error.code) {
    case "validation":
    case "invalid_input":
      return "validation";
    case "target_trashed":
    case "target_deleted":
    case "locked":
    case "file_changed":
    case "file_unavailable":
    case "id_in_use":
      return error.code;
    default:
      if (error.statusCode === 403 || error.statusCode === 404) return "no_permission";
      throw error;
  }
}

function receipts(db: DbLike, { userId, sessionId, incarnation }: Actor) {
  const key = sql`user_id = ${userId} AND incarnation = ${incarnation}`;
  return {
    exists(id: string) {
      return db.get(sql`SELECT 1 FROM mobile_annotation_receipts WHERE ${key} AND command_id = ${id}`) !== undefined;
    },
    read(id: string) {
      return db.get<{ sessionId: string; hash: string; outcome: string }>(sql`
        SELECT session_id AS sessionId, payload_hash AS hash, outcome
        FROM mobile_annotation_receipts WHERE ${key} AND command_id = ${id}
      `);
    },
    insert(id: string, issuedAt: number, hash: string, outcome: RecordedOutcome) {
      db.run(sql`
        INSERT INTO mobile_annotation_receipts (user_id, incarnation, command_id, session_id, payload_hash, issued_at, outcome)
        VALUES (${userId}, ${incarnation}, ${id}, ${sessionId}, ${hash}, ${issuedAt}, ${JSON.stringify(outcome)})
      `);
    },
  };
}

function apply(
  tx: DbLike,
  { userId }: Actor,
  { pageId, file: expected }: MobileAnnotationBatch,
  inspected: Awaited<ReturnType<typeof inspectAnnotationFile>>,
  command: MobileAnnotationCommand,
): RecordedOutcome {
  const { id, annotationId, type } = command;
  const { file, role } = annotationFile(tx, userId, pageId, expected);
  assertInspectedFile(file, inspected);
  const current = tx
    .select({ createdBy: fileAnnotations.createdBy, deletedAt: fileAnnotations.deletedAt, rev: fileAnnotations.rev })
    .from(fileAnnotations)
    .where(and(eq(fileAnnotations.attachmentId, file.id), eq(fileAnnotations.id, annotationId)))
    .get();
  if (current && !canEditAnnotation(role, userId, current.createdBy)) return refused(id, "no_permission");
  if (current?.deletedAt) {
    return { id, outcome: "refused", reason: "target_deleted", current: { id: annotationId, rev: current.rev, deletedAt: current.deletedAt.toISOString() } };
  }
  if (!current && type !== "create") return refused(id, "target_deleted");
  if (current && (type === "create" || command.baseRev !== current.rev)) return { id, annotationId, rev: current.rev };

  const ctx = { userId, role, attachmentId: file.id, fileSha: file.sha256 };
  const annotation =
    type === "create"
      ? putAnnotation(tx, ctx, annotationId, { ...parseBody(annotationInput, command.value), fileSha: file.sha256, baseRev: 0 })
      : type === "change"
        ? patchAnnotation(tx, ctx, annotationId, { ...parseBody(annotationPatchInput, command.value), baseRev: command.baseRev })
        : deleteAnnotation(tx, ctx, annotationId, command.baseRev);
  return { id, outcome: "applied", annotationId, revision: annotation.rev, deleted: annotation.deletedAt !== null };
}

export async function writeAnnotations(req: FastifyRequest, input: MobileAnnotationBatch) {
  const { db } = req.server;
  const { incarnation, pageId, file, commands } = input;
  const initialActor = assetActor(db, req, incarnation);
  const initialReceipts = receipts(db, initialActor);
  const now = Date.now();
  const { cutoff } = commandRetention(db, now);
  const hashes = commands.map((command) => canonicalPayloadHash([pageId, file, command]));
  const needsFile = commands.some(({ id }) => commandTime(id) > cutoff && commandTime(id) <= now + MOBILE_COMMAND_FUTURE_MS && !initialReceipts.exists(id));
  let inspected: Awaited<ReturnType<typeof inspectAnnotationFile>>;
  if (needsFile) {
    try {
      inspected = await inspectAnnotationFile(req, incarnation, pageId, file);
    } catch (error) {
      // These states are checked again under the write lock and recorded per new command.
      refusalForError(error);
    }
  }

  return db.transaction(
    (tx) => {
      const actor = assetActor(tx, req, incarnation);
      const store = receipts(tx, actor);
      const { cutoff } = commandRetention(tx, now);
      // Reserve room for the ID, revision and timestamp of any retained tombstones.
      let remaining = MOBILE_ANNOTATION_CURRENT_BYTES - commands.length * 160;
      function conflictResponse(receipt: ConflictReceipt, canReadValue: boolean): MobileAnnotationOutcome {
        const conflict = { ...receipt, outcome: "stale_base" as const };
        if (canReadValue) {
          const current = getAnnotation(tx, file.id, receipt.annotationId, remaining);
          if (current && !current.deletedAt) {
            const bytes = Buffer.byteLength(JSON.stringify(current));
            if (bytes <= remaining) {
              remaining -= bytes;
              return { ...conflict, current };
            }
          }
        }
        return { ...conflict, reRead: true };
      }

      let pruned = false;
      return commands.map((command, index): MobileAnnotationOutcome => {
        const { id } = command;
        const issuedAt = commandTime(id);
        if (issuedAt <= cutoff) return refused(id, "expired");
        const hash = hashes[index]!;
        const previous = store.read(id);
        if (previous) {
          if (previous.sessionId !== actor.sessionId) return refused(id, "session_mismatch");
          if (previous.hash !== hash) return refused(id, "id_reused");
          const outcome = readOutcome(previous.outcome);
          if (!("rev" in outcome)) return outcome;
          try {
            const original = annotationFile(tx, actor.userId, pageId).file;
            return conflictResponse(outcome, original.id === file.id && original.sha256 === file.sha256);
          } catch (error) {
            const reason = refusalForError(error);
            return reason === "file_unavailable" ? conflictResponse(outcome, false) : refused(id, reason);
          }
        }
        if (issuedAt > now + MOBILE_COMMAND_FUTURE_MS) return refused(id, "clock_skew");
        if (!pruned) {
          advanceCommandRetention(tx, now);
          pruned = true;
        }
        let outcome: RecordedOutcome;
        try {
          outcome = apply(tx, actor, input, inspected, command);
        } catch (error) {
          outcome = refused(id, refusalForError(error));
        }
        store.insert(id, issuedAt, hash, outcome);
        return "rev" in outcome ? conflictResponse(outcome, true) : outcome;
      });
    },
    { behavior: "immediate" },
  );
}
