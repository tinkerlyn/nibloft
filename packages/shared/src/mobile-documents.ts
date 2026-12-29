import { z } from "zod";
import { mobileCatalogClockSchema } from "./mobile-catalog.js";

export const MOBILE_DOCUMENT_UPDATE_LIMIT = 128 * 1024;
export const MOBILE_DOCUMENT_BATCH_LIMIT = 256 * 1024;
export const MOBILE_DOCUMENT_VECTOR_LIMIT = 4 * 1024;
export const MOBILE_DOCUMENT_SNAPSHOT_LIMIT = 4 * 1024 * 1024;
/** Bulk reading (`documents/snapshots`): the Documents of one request, the bytes of their states together, and the requests a minute. */
export const MOBILE_DOCUMENT_SNAPSHOTS_MAX = 32;
export const MOBILE_DOCUMENT_SNAPSHOTS_BYTES = 2 * 1024 * 1024;
export const MOBILE_DOCUMENT_SNAPSHOTS_PER_MINUTE = 10;
/** Change probes have an allowance of their own, so that checking many kept pages never holds up typed text. */
export const MOBILE_DOCUMENT_CHANGES_PER_MINUTE = 30;

const incarnation = mobileCatalogClockSchema.shape.incarnation;
const sequence = mobileCatalogClockSchema.shape.seq;
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const pageId = z.string().min(1).max(128);
const updateId = z.uuidv7().regex(/^[a-f0-9-]+$/);
const base64 = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9_-]+$/);
const documentPosition = z.strictObject({ id: pageId, sequence });

export const mobileDocumentSnapshotQuery = z
  .strictObject({ id: pageId, incarnation: incarnation.optional(), stateVector: base64.optional() })
  .refine(({ stateVector, incarnation }) => stateVector === undefined || incarnation !== undefined, { path: ["incarnation"] });
export const mobileDocumentSnapshotSchema = documentPosition.extend({
  incarnation,
  revision,
  stateVector: base64,
  update: base64,
});
export const mobileDocumentSnapshotsQuery = z.strictObject({
  incarnation,
  documents: z
    .array(z.strictObject({ id: pageId, stateVector: base64.optional() }))
    .min(1)
    .max(MOBILE_DOCUMENT_SNAPSHOTS_MAX)
    .refine((documents) => new Set(documents.map(({ id }) => id)).size === documents.length),
});
export const mobileDocumentSnapshotsSchema = z.strictObject({
  incarnation,
  documents: z
    .array(
      z.union([
        documentPosition.extend({ revision, stateVector: base64, update: base64 }),
        z.strictObject({ id: pageId, error: z.string(), message: z.string(), status: z.int().min(400).max(599) }),
      ]),
    )
    .max(MOBILE_DOCUMENT_SNAPSHOTS_MAX),
  /** Not looked at: the answer was full. Ask for them again. */
  later: z.array(pageId).max(MOBILE_DOCUMENT_SNAPSHOTS_MAX),
});
export const mobileDocumentUpdatesSchema = z.strictObject({
  id: pageId,
  incarnation,
  /** Strict updates (`operations.documents.strictUpdates`): refuse a batch that hides content it does not name. */
  strict: z.boolean().optional(),
  updates: z
    .array(z.strictObject({ id: updateId, update: base64 }))
    .min(1)
    .max(16),
});
export const mobileDocumentUpdateReceiptSchema = z.strictObject({ id: updateId, revision, outcome: z.literal("applied") });
export const mobileDocumentUpdatesResultSchema = z.strictObject({
  incarnation,
  outcomes: z.array(mobileDocumentUpdateReceiptSchema).min(1).max(16),
});
export const mobileDocumentChangesQuery = z.strictObject({ incarnation, documents: z.array(documentPosition).min(1).max(64) });
export const mobileDocumentChangesSchema = z.strictObject({
  incarnation,
  changed: z.array(documentPosition).max(64),
  unavailable: z.array(pageId).max(64),
});

export type MobileDocumentUpdates = z.infer<typeof mobileDocumentUpdatesSchema>;
export type MobileDocumentUpdateReceipt = z.infer<typeof mobileDocumentUpdateReceiptSchema>;
