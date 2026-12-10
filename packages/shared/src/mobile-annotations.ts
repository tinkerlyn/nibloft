import { z } from "zod";
import { ANNOTATION_LIMITS, annotationIdSchema, type FileAnnotation } from "./annotations.js";
import { mobileAssetGenerationQuery, mobileAssetIdentitySchema } from "./mobile-assets.js";

export const MOBILE_ANNOTATION_BATCH_MAX = 16;
export const MOBILE_ANNOTATION_BODY_LIMIT = 4 * 1024 * 1024;
export const MOBILE_ANNOTATION_PAGE_MAX = 256;
export const MOBILE_ANNOTATION_PAGE_BYTES = ANNOTATION_LIMITS.anchorBytes + 1024 * 1024;
export const MOBILE_ANNOTATION_CURRENT_BYTES = MOBILE_ANNOTATION_PAGE_BYTES;

const fileIdentity = mobileAssetIdentitySchema.pick({ id: true, sha256: true }).strict();
const target = mobileAssetGenerationQuery.extend({ pageId: z.string().min(1).max(128) });
const cursor = z.string().min(1).max(512);
const commandId = z.uuidv7().regex(/^[a-f0-9-]+$/);
const baseRev = z.int().positive();
const ids = { id: commandId, annotationId: annotationIdSchema };

export const mobileAnnotationReadQuery = target
  .extend({
    since: cursor.optional(),
    next: cursor.optional(),
    annotationId: annotationIdSchema.optional(),
    limit: z.coerce.number().int().min(1).max(MOBILE_ANNOTATION_PAGE_MAX).default(MOBILE_ANNOTATION_PAGE_MAX),
  })
  .refine(({ since, next, annotationId }) => [since, next, annotationId].filter((value) => value !== undefined).length <= 1, {
    path: ["next"],
    message: "Use only one of since, next and annotationId.",
  });

const command = z.discriminatedUnion("type", [
  z.strictObject({ ...ids, type: z.literal("create"), value: z.unknown() }),
  z.strictObject({ ...ids, type: z.literal("change"), baseRev, value: z.unknown() }),
  z.strictObject({ ...ids, type: z.literal("delete"), baseRev }),
]);

export const mobileAnnotationWrite = target.extend({ file: fileIdentity, command });
export const mobileAnnotationBatch = target.extend({ file: fileIdentity, commands: z.array(command).min(1).max(MOBILE_ANNOTATION_BATCH_MAX) });

export type MobileAnnotationQuery = z.infer<typeof mobileAnnotationReadQuery>;
export type MobileAnnotationFile = z.infer<typeof fileIdentity>;
export type MobileAnnotationCommand = z.infer<typeof command>;
export type MobileAnnotationBatch = z.infer<typeof mobileAnnotationBatch>;

export type MobileAnnotationRefusal =
  | "target_deleted"
  | "file_changed"
  | "file_unavailable"
  | "no_permission"
  | "locked"
  | "target_trashed"
  | "id_in_use"
  | "id_reused"
  | "session_mismatch"
  | "expired"
  | "clock_skew"
  | "validation";

export type MobileAnnotationOutcome =
  | { id: string; outcome: "applied"; annotationId: string; revision: number; deleted: boolean }
  | ({ id: string; outcome: "stale_base"; annotationId: string; rev: number } & ({ current: FileAnnotation } | { reRead: true }))
  | { id: string; outcome: "refused"; reason: Exclude<MobileAnnotationRefusal, "target_deleted"> }
  | { id: string; outcome: "refused"; reason: "target_deleted"; current?: { id: string; rev: number; deletedAt: string } };

export type MobileAnnotationRead =
  | {
      status: "page";
      incarnation: string;
      file: MobileAnnotationFile;
      mode: "full" | "delta";
      head: number;
      annotations: FileAnnotation[];
      deleted: { id: string; revision: number }[];
      cursor: string | null;
      next: string | null;
    }
  | { status: "annotation"; incarnation: string; file: MobileAnnotationFile; annotation: FileAnnotation | null }
  | { status: "reset"; incarnation: string; reason: "cursor_pruned" | "file_changed" };
