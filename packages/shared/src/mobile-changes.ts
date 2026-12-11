import { z } from "zod";
import {
  MOBILE_CATALOG_DEFAULT_LIMIT,
  MOBILE_CATALOG_MAX_LIMIT,
  mobileCatalogEntrySchema,
  mobileCommandFieldRevisionSchema,
  mobileCatalogWatermarkSchema,
  type MobileCatalogEntry,
} from "./mobile-catalog.js";

export const MOBILE_CATALOG_MAX_BASELINE_FRAMES = 60_000;
export const MOBILE_CATALOG_FINGERPRINT_BYTES = 32;
export const MOBILE_CATALOG_FINGERPRINT_VERSION = 1;
const maxBaselineLength = Math.ceil((MOBILE_CATALOG_MAX_BASELINE_FRAMES * MOBILE_CATALOG_FINGERPRINT_BYTES * 4) / 3);
const maxMaskLength = Math.ceil((MOBILE_CATALOG_MAX_BASELINE_FRAMES * 4) / 24);
const base64url = /^[A-Za-z0-9_-]*$/;

export const mobileGenerationSchema = mobileCatalogWatermarkSchema.shape.incarnation;

export const mobileChangeCursorSchema = z.strictObject({
  stream: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  generation: mobileGenerationSchema,
  position: z.string().min(1).max(128),
});

export const mobileChangeEnvelopeSchema = z.strictObject({
  cursor: mobileChangeCursorSchema,
  more: z.boolean(),
});

const baseline = z.string().max(maxBaselineLength).optional();
const fingerprintVersion = z.int().positive();
const limit = z.int().positive().max(MOBILE_CATALOG_MAX_LIMIT).default(MOBILE_CATALOG_DEFAULT_LIMIT);
const libraryMetadata = z.literal(1).optional();
const sidebarVersion = z.union([z.literal(1), z.literal(2)]).optional();
const extendedRevisions = z.literal(true).optional();
export const mobileCatalogChangesInput = z.union([
  z.strictObject({ watermark: mobileCatalogWatermarkSchema, baseline, limit, fingerprintVersion, sidebarVersion, libraryMetadata, extendedRevisions }),
  z.strictObject({
    cursor: mobileChangeCursorSchema.extend({ stream: z.literal("catalog") }),
    baseline,
    limit,
    fingerprintVersion,
    sidebarVersion,
    libraryMetadata,
    extendedRevisions,
  }),
]);

export const mobileCatalogChangeSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("remove"), mask: z.string().min(1).max(maxMaskLength).regex(base64url) }),
  z.strictObject({
    type: z.literal("upsert"),
    entry: mobileCatalogEntrySchema,
    revisions: z
      .strictObject({
        title: mobileCommandFieldRevisionSchema.optional(),
        icon: mobileCommandFieldRevisionSchema.optional(),
        location: mobileCommandFieldRevisionSchema.optional(),
        lifecycle: mobileCommandFieldRevisionSchema.optional(),
        cover: mobileCommandFieldRevisionSchema.optional(),
      })
      .optional(),
    trashRevisions: z.record(z.string(), mobileCommandFieldRevisionSchema).optional(),
  }),
]);

export const mobileCatalogChangesSchema = mobileChangeEnvelopeSchema.extend({
  cursor: mobileChangeCursorSchema.extend({ stream: z.literal("catalog") }),
  watermark: mobileCatalogWatermarkSchema.nullable(),
  fingerprintVersion: z.literal(MOBILE_CATALOG_FINGERPRINT_VERSION),
  changes: z.array(mobileCatalogChangeSchema).max(MOBILE_CATALOG_MAX_LIMIT),
});

export const mobileCatalogChangesResetSchema = z.strictObject({
  error: z.literal("catalog_changes_reset"),
  reason: z.enum(["generation_changed", "cursor_pruned", "cursor_ahead", "change_too_large"]),
  generation: mobileGenerationSchema,
  message: z.string(),
});

export const mobileCatalogChangesRetrySchema = z.strictObject({
  error: z.literal("catalog_changes_retry"),
  reason: z.enum(["baseline_required", "batch_changed", "batch_unavailable"]),
  message: z.string(),
});

export type MobileChangeCursor = z.infer<typeof mobileChangeCursorSchema>;
export type MobileCatalogChange = z.infer<typeof mobileCatalogChangeSchema>;
export type MobileCatalogChanges = z.infer<typeof mobileCatalogChangesSchema>;
export type MobileCatalogChangesInput = z.infer<typeof mobileCatalogChangesInput>;
export type MobileCatalogChangesReset = z.infer<typeof mobileCatalogChangesResetSchema>;
export type MobileCatalogChangesRetry = z.infer<typeof mobileCatalogChangesRetrySchema>;

export const mobileCatalogCheckpointUnavailableSchema = z.strictObject({
  error: z.literal("catalog_checkpoint_unavailable"),
  message: z.string(),
});

export const mobileCatalogSnapshotOnlySchema = z.strictObject({
  error: z.literal("catalog_snapshot_only"),
  reason: z.enum(["catalog_too_large", "projection_budget"]),
  generation: mobileGenerationSchema,
  retryAfter: z.int().positive(),
  message: z.string(),
});

export const mobileCatalogFingerprintErrorSchema = z.strictObject({
  error: z.literal("unsupported_catalog_fingerprint"),
  fingerprintVersion: z.literal(MOBILE_CATALOG_FINGERPRINT_VERSION),
  message: z.string(),
});

/** Encode the fields without relying on the transport JSON library's escaping or Unicode normalization. */
function encodeFingerprint(value: unknown): string {
  if (value === null) return "n";
  if (typeof value === "boolean") return value ? "t" : "f";
  if (typeof value === "number") return `i${value};`;
  if (typeof value === "string") {
    let bytes = 0;
    for (const letter of value) {
      const point = letter.codePointAt(0)!;
      bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    }
    return `s${bytes}:${value}`;
  }
  if (Array.isArray(value)) return `a${value.length}:${value.map(encodeFingerprint).join("")}`;
  if (typeof value !== "object") throw new Error("Unsupported catalog fingerprint field");
  const fields = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `o${fields.length}:${fields.map(([name, field]) => encodeFingerprint(name) + encodeFingerprint(field)).join("")}`;
}

/** Hash the UTF-8 bytes of this versioned encoding with SHA-256 for the catalog baseline. */
export function mobileCatalogFingerprintInput(entry: MobileCatalogEntry): string {
  return `v${MOBILE_CATALOG_FINGERPRINT_VERSION}:${encodeFingerprint(entry)}`;
}
