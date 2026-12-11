import { z } from "zod";
import { mobileCatalogClockSchema } from "./mobile-catalog.js";

export const MOBILE_LIBRARY_LINK_PAGE_MAX = 256;
export const mobileLibraryLinkCursor = z.strictObject({
  stream: z.literal("libraryLinks"),
  generation: mobileCatalogClockSchema.shape.incarnation,
  position: z.string().regex(/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/),
});
export const mobileLibraryLinksInput = z.strictObject({
  cursor: mobileLibraryLinkCursor.optional(),
  limit: z.int().min(1).max(MOBILE_LIBRARY_LINK_PAGE_MAX).default(MOBILE_LIBRARY_LINK_PAGE_MAX),
});
const edgeId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const link = z.strictObject({
  id: edgeId,
  source: z.string().min(1),
  target: z.string().min(1),
  graph: z.enum(["child", "link"]).nullable(),
  backlink: z.boolean(),
});
export const mobileLibraryLinksPageSchema = z.strictObject({
  cursor: mobileLibraryLinkCursor,
  more: z.boolean(),
  revalidating: z.boolean(),
  indexing: z.literal(true).optional(),
  changes: z
    .array(z.discriminatedUnion("op", [z.strictObject({ op: z.literal("upsert"), link }), z.strictObject({ op: z.literal("remove"), id: edgeId })]))
    .max(MOBILE_LIBRARY_LINK_PAGE_MAX),
});
export const mobileLibraryLinksErrorSchema = z.discriminatedUnion("error", [
  z.strictObject({
    error: z.literal("library_links_reset"),
    reason: z.enum(["cursor_unavailable", "access_changed", "projection_limit"]),
    message: z.string(),
  }),
  z.strictObject({ error: z.literal("too_many_requests"), message: z.string() }),
]);
export const mobileLibraryLinksRetryAfterSchema = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.int().positive());
export type MobileLibraryLinksInput = z.infer<typeof mobileLibraryLinksInput>;
export type MobileLibraryLinksPage = z.infer<typeof mobileLibraryLinksPageSchema>;
export type MobileLibraryLinksError = z.infer<typeof mobileLibraryLinksErrorSchema>;
