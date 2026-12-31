import { z } from "zod";
import { mobileCatalogWatermarkSchema } from "./mobile-catalog.js";
import { filePageInput } from "./pages.js";

const incarnation = mobileCatalogWatermarkSchema.shape.incarnation;
const pageId = z.string().min(1).max(128);
const id = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
const stageId = z.uuid();
const requestId = z.uuidv7().regex(/^[a-f0-9-]+$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const size = z.int().nonnegative();
const mediaType = z
  .string()
  .max(127)
  .regex(/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/);

export const mobileAssetGenerationQuery = z.strictObject({ incarnation });
export const mobileAssetIdentitySchema = z.object({ id, size, sha256, mediaType: z.string() });
export const mobileAssetSchema = mobileAssetIdentitySchema.extend({ filename: z.string(), downloadUrl: z.string() });
export const mobileUnavailableAssetSchema = mobileAssetIdentitySchema.omit({ sha256: true }).extend({
  filename: z.string(),
  unavailable: z.literal(true),
  reason: z.literal("object_unavailable"),
});
/** The pages of one bulk manifest request, and the bulk requests a minute: 240 pages a minute. */
export const MOBILE_ASSET_MANIFEST_BATCH_MAX = 16;
export const MOBILE_ASSET_MANIFEST_BATCHES_PER_MINUTE = 15;
export const MOBILE_ASSET_DOWNLOADS_PER_MINUTE = 120;
const manifestPage = z.strictObject({ pageId, after: id.optional() });
export const mobileAssetManifestQuery = mobileAssetGenerationQuery.extend({ after: id.optional() });
export const mobileAssetManifestBatch = mobileAssetGenerationQuery.extend({ pages: z.array(manifestPage).min(1).max(MOBILE_ASSET_MANIFEST_BATCH_MAX) });
export const mobileAssetManifestPage = z.object({
  pageId,
  assets: z.array(z.union([mobileAssetSchema, mobileUnavailableAssetSchema])).max(32),
  nextAfter: id.nullable(),
});
export const mobileAssetManifestResponse = mobileAssetGenerationQuery.extend({
  pages: z
    .array(
      z.union([
        mobileAssetManifestPage,
        z.object({ pageId, error: z.string(), message: z.string(), status: z.int().min(400).max(499), retryAfter: z.int().optional() }),
      ]),
    )
    .max(MOBILE_ASSET_MANIFEST_BATCH_MAX),
});

const target = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("attachment"), pageId }),
  z.strictObject({ kind: z.literal("filePage"), destination: filePageInput }),
  z.strictObject({ kind: z.literal("fileCell"), workspaceId: pageId, databaseId: pageId, rowId: pageId, propertyId: pageId }),
  // For a comment on the page. `key` is a random UUID of the device, which gives the file its id (`commentFileIdOf`).
  z.strictObject({ kind: z.literal("commentFile"), pageId, key: stageId }),
]);
export const mobileAssetStageInput = mobileAssetGenerationQuery.extend({
  requestId,
  target,
  filename: z.string().min(1).max(255),
  mediaType,
  size,
  sha256,
});
export const mobileAssetStageQuery = mobileAssetGenerationQuery.extend({ stageId });
export const mobileAssetChunkQuery = mobileAssetStageQuery.extend({
  offset: z
    .string()
    .regex(/^(0|[1-9]\d{0,15})$/)
    .transform(Number)
    .pipe(size),
});
export const mobileAssetFinalizeInput = mobileAssetStageQuery.extend({ requestId });
export const mobileAssetStageResponse = z.object({ stageId, offset: size, size, expiresAt: size, maxChunkBytes: size });
export const mobileAssetFinalizeResponse = z.object({ pageId, asset: mobileAssetSchema });
export const mobileAssetStartResponse = z.union([mobileAssetStageResponse, z.object({ status: z.literal("complete"), result: mobileAssetFinalizeResponse })]);
export const mobileFileCellFinalizeResponse = z.strictObject({
  pageId,
  fileUpload: z.strictObject({ id: requestId, attachmentId: stageId }),
});
export const mobileFileCellStartResponse = z.union([
  mobileAssetStageResponse,
  z.strictObject({ status: z.literal("complete"), result: mobileFileCellFinalizeResponse }),
]);

/** The file waits for its comment. */
export const mobileCommentFileFinalizeResponse = z.strictObject({ pageId, commentFile: z.strictObject({ id: stageId }) });
export const mobileCommentFileStartResponse = z.union([
  mobileAssetStageResponse,
  z.strictObject({ status: z.literal("complete"), result: mobileCommentFileFinalizeResponse }),
]);

/**
 * The id that a file of a comment gets which a device sends: both sides take it from the SHA-256 (in hex) of this text. So
 * the comment can be written, with the places of its files, before any of them is on the server, and a file that is sent
 * again is the same one. The hash keeps a device from choosing the id of a file that is already there.
 */
export const commentFileSeed = (userId: string, key: string) => `comment-file\n${userId}\n${key.toLowerCase()}`;
export function commentFileIdOf(sha256: string): string {
  const hex = sha256.toLowerCase();
  // A UUID of version 8, "custom".
  return [hex.slice(0, 8), hex.slice(8, 12), "8" + hex.slice(13, 16), "8" + hex.slice(17, 20), hex.slice(20, 32)].join("-");
}

/** The server's custom page icons, as a device lists them: the same library the browser's icon picker shows. */
export const mobileCustomIconMediaTypes = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
/** The most icons one list carries: the newest ones, with `truncated` set when the library holds more. */
export const mobileCustomIconLimit = 1000;
export const mobileCustomIconSchema = z.object({ id, name: z.string(), mediaType: z.enum(mobileCustomIconMediaTypes), size, sha256 });
/** An icon whose file the server could not read this time: a device keeps any copy it already has. */
export const mobileUnavailableCustomIconSchema = z.object({ id, name: z.string(), unavailable: z.literal(true) });
export const mobileCustomIconEntrySchema = z.union([mobileCustomIconSchema, mobileUnavailableCustomIconSchema]);
export const mobileCustomIconList = z.object({ icons: z.array(mobileCustomIconEntrySchema).max(mobileCustomIconLimit), truncated: z.boolean() });
export const mobileCustomIconImageQuery = z.strictObject({ id });

export type MobileAssetIdentity = z.infer<typeof mobileAssetIdentitySchema>;
export type MobileAsset = z.infer<typeof mobileAssetSchema>;
export type MobileAssetManifestPage = z.infer<typeof mobileAssetManifestPage>;
export type MobileAssetStageInput = z.infer<typeof mobileAssetStageInput>;
export type MobileAssetStage = z.infer<typeof mobileAssetStageResponse>;
export type MobileAssetStart = z.infer<typeof mobileAssetStartResponse>;
export type MobileAssetFinalizeInput = z.infer<typeof mobileAssetFinalizeInput>;
export type MobileAssetFinalized = z.infer<typeof mobileAssetFinalizeResponse>;
export type MobileFileCellFinalized = z.infer<typeof mobileFileCellFinalizeResponse>;
export type MobileFileCellStart = z.infer<typeof mobileFileCellStartResponse>;
export type MobileCommentFileFinalized = z.infer<typeof mobileCommentFileFinalizeResponse>;
export type MobileCommentFileStart = z.infer<typeof mobileCommentFileStartResponse>;
export type MobileCustomIcon = z.infer<typeof mobileCustomIconSchema>;
export type MobileCustomIconEntry = z.infer<typeof mobileCustomIconEntrySchema>;
export type MobileCustomIconList = z.infer<typeof mobileCustomIconList>;
