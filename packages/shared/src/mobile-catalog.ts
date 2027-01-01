import { z } from "zod";
import { PAGE_ROLES } from "./pages.js";
import { sidebarInput } from "./sidebar.js";
import { WORKSPACE_KINDS, WORKSPACE_ROLES } from "./workspaces.js";

export const MOBILE_CATALOG_DEFAULT_LIMIT = 500;
export const MOBILE_CATALOG_MAX_LIMIT = 500;

const cursor = z.string().regex(/^[A-Za-z0-9_-]{32}\.[1-9]\d{0,14}\.[A-Za-z0-9_-]{43}$/);
const order = z.int().nonnegative();
const id = z.string().min(1);

export const mobileCatalogSnapshotQuery = z.strictObject({
  cursor: cursor.optional(),
  libraryMetadata: z.literal("1").optional(),
  extendedRevisions: z.literal("1").optional(),
  sidebarVersion: z.enum(["1", "2"]).optional(),
  limit: z
    .string()
    .regex(/^[1-9]\d{0,2}$/)
    .transform(Number)
    .pipe(z.int().max(MOBILE_CATALOG_MAX_LIMIT))
    .default(MOBILE_CATALOG_DEFAULT_LIMIT),
});

export const mobileCatalogClockSchema = z.strictObject({
  incarnation: z.string().regex(/^[a-f0-9]{32}$/),
  seq: z.string().regex(/^(0|[1-9]\d{0,18})$/),
});

export const mobileCatalogWatermarkSchema = mobileCatalogClockSchema.extend({
  frameCount: z.int().positive(),
  proof: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  metadataRevision: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .optional(),
});

export type MobileCatalogSidebarVersion = 0 | 1 | 2;
const trashedPage = z.strictObject({
  id,
  workspaceId: id,
  pageType: z.string().nullable(),
  title: z.string(),
  icon: z.string().nullable(),
  deletedAt: z.iso.datetime(),
});
const trashCursor = z.strictObject({
  stream: z.literal("trash"),
  generation: mobileCatalogClockSchema.shape.incarnation,
  position: z.string().min(1).max(2048),
});
export const mobileCatalogTrashQuery = z.strictObject({
  cursor: z
    .string()
    .max(4096)
    .transform((value) => {
      try {
        return JSON.parse(value) as unknown;
      } catch {
        return null;
      }
    })
    .pipe(trashCursor)
    .optional(),
  limit: z
    .string()
    .regex(/^[1-9]\d?$/)
    .transform(Number)
    .pipe(z.int().max(50))
    .default(50),
});
export const mobileCatalogTrashPage = z.strictObject({ pages: z.array(trashedPage).max(50), cursor: trashCursor.nullable() });
export type MobileCatalogTrashQuery = z.infer<typeof mobileCatalogTrashQuery>;
export type MobileCatalogTrashPage = z.infer<typeof mobileCatalogTrashPage>;
export type MobileCatalogTrashedPage = z.infer<typeof trashedPage>;

export const mobileCatalogEntrySchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("space"),
    id,
    name: z.string(),
    kind: z.enum(WORKSPACE_KINDS),
    icon: z.string().nullable(),
    role: z.enum(WORKSPACE_ROLES),
    order,
  }),
  z.strictObject({
    type: z.literal("page"),
    id,
    workspaceId: id,
    parentId: id.nullable(),
    kind: z.enum(["page", "database", "row"]),
    pageType: z.string().nullable(),
    title: z.string(),
    icon: z.string().nullable(),
    position: z.int(),
    role: z.enum(PAGE_ROLES),
    // A database of which this account has some rows only, through a share of the project they belong to. Left out for all others.
    partial: z.literal(true).optional(),
    library: z
      .strictObject({
        createdAt: z.iso.datetime(),
        updatedAt: z.iso.datetime(),
        createdByName: z.string().nullable(),
        updatedByName: z.string().nullable(),
      })
      .optional(),
    locked: z.boolean().optional(),
    // This advances when one of the offline command bases changes.
    editVersion: z.int().nonnegative().optional(),
    tree: z
      .strictObject({
        section: z.enum(["space", "shared"]),
        parentId: id.nullable(),
        createdAt: z.int(),
        spaceRow: z.int().nullable(),
        sharedGrant: z.string().nullable(),
      })
      .nullable(),
  }),
  z.strictObject({ type: z.literal("favorite"), pageId: id, order }),
  z.strictObject({ type: z.literal("recent"), pageId: id, order, visitedAt: z.iso.datetime() }),
  z.strictObject({
    type: z.literal("sidebar"),
    hidden: sidebarInput.shape.hidden,
    homePageId: id.nullable(),
    inboxPageId: id.nullable(),
    captureTargetPageId: id.nullable(),
    trash: z.strictObject({ pages: z.array(trashedPage).max(50), more: z.boolean() }).optional(),
    plugins: z.array(z.strictObject({ id, title: z.string(), icon: z.string().nullable(), enabled: z.boolean() })).optional(),
    updateWarning: z.string().optional(),
  }),
]);

export const mobileCatalogSnapshotSchema = z.strictObject({
  watermark: mobileCatalogWatermarkSchema,
  entries: z.array(mobileCatalogEntrySchema).max(MOBILE_CATALOG_MAX_LIMIT),
  nextCursor: cursor.nullable(),
});

export const mobileCatalogRevisionsInput = z.strictObject({
  ids: z.array(id).min(1).max(MOBILE_CATALOG_MAX_LIMIT),
  extendedRevisions: z.literal(true).optional(),
});
export const mobileCommandFieldRevisionSchema = z.string().regex(/^(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})\.[a-f0-9]{64}\.[a-f0-9]{64}$/);
export const mobileCoverValueSchema = z.strictObject({
  cover: z.string().nullable(),
  coverPosition: z.number(),
  coverCredit: z.json(),
});
export const mobileCatalogPageRevisionsSchema = z.strictObject({
  title: z.strictObject({ value: z.string(), revision: mobileCommandFieldRevisionSchema }).optional(),
  icon: z.strictObject({ value: z.string().nullable(), revision: mobileCommandFieldRevisionSchema }).optional(),
  lifecycle: z.strictObject({ value: z.int().nonnegative().nullable(), revision: mobileCommandFieldRevisionSchema }).optional(),
  cover: z.strictObject({ value: mobileCoverValueSchema, revision: mobileCommandFieldRevisionSchema }).optional(),
  location: z
    .strictObject({
      value: z.strictObject({ workspaceId: id, parentId: id.nullable(), position: z.int() }),
      revision: mobileCommandFieldRevisionSchema,
    })
    .optional(),
});
export const mobileCatalogRevisionsSchema = z.strictObject({
  incarnation: mobileCatalogClockSchema.shape.incarnation,
  pages: z.array(z.strictObject({ id, fields: mobileCatalogPageRevisionsSchema })).max(MOBILE_CATALOG_MAX_LIMIT),
});
export type MobileCatalogPageRevisions = z.infer<typeof mobileCatalogPageRevisionsSchema>;

export const mobileCatalogResetSchema = z.strictObject({
  error: z.literal("catalog_reset"),
  message: z.string(),
  reason: z.enum(["grants_changed", "snapshot_unavailable"]),
});

export type MobileCatalogEntry = z.infer<typeof mobileCatalogEntrySchema>;
export type MobileCatalogSnapshot = z.infer<typeof mobileCatalogSnapshotSchema>;
export type MobileCatalogClock = z.infer<typeof mobileCatalogClockSchema>;
export type MobileCatalogWatermark = z.infer<typeof mobileCatalogWatermarkSchema>;
export type MobileCatalogReset = z.infer<typeof mobileCatalogResetSchema>;

/** Compare the sort inputs of two frames attached to the same sidebar sibling list. */
export function compareMobileCatalogSiblings(a: Extract<MobileCatalogEntry, { type: "page" }>, b: Extract<MobileCatalogEntry, { type: "page" }>) {
  const x = a.tree!;
  const y = b.tree!;
  const ranks = a.position - b.position;
  if (ranks) return ranks;
  if (x.sharedGrant !== y.sharedGrant && x.sharedGrant !== null && y.sharedGrant !== null) return x.sharedGrant < y.sharedGrant ? -1 : 1;
  const time = x.createdAt - y.createdAt;
  if (time) return time;
  if (x.spaceRow !== null && y.spaceRow !== null && x.spaceRow !== y.spaceRow) return x.spaceRow - y.spaceRow;
  if (a.id === b.id) return 0;
  const right = Array.from(b.id);
  let index = 0;
  // SQLite BINARY orders UTF-8 by code point.
  for (const point of a.id) {
    const other = right[index++];
    if (other === undefined) return 1;
    const diff = point.codePointAt(0)! - other.codePointAt(0)!;
    if (diff) return diff;
  }
  return -1;
}
