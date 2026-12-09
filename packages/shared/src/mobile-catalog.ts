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
  limit: z
    .string()
    .regex(/^[1-9]\d{0,2}$/)
    .transform(Number)
    .pipe(z.int().max(MOBILE_CATALOG_MAX_LIMIT))
    .default(MOBILE_CATALOG_DEFAULT_LIMIT),
});

export const mobileCatalogWatermarkSchema = z.strictObject({
  incarnation: z.string().regex(/^[a-f0-9]{32}$/),
  seq: z.string().regex(/^(0|[1-9]\d{0,18})$/),
});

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
    tree: z
      .strictObject({
        section: z.enum(["space", "shared"]),
        parentId: id.nullable(),
        order,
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
  }),
]);

export const mobileCatalogSnapshotSchema = z.strictObject({
  watermark: mobileCatalogWatermarkSchema,
  entries: z.array(mobileCatalogEntrySchema).max(MOBILE_CATALOG_MAX_LIMIT),
  nextCursor: cursor.nullable(),
});

export const mobileCatalogResetSchema = z.strictObject({
  error: z.literal("catalog_reset"),
  message: z.string(),
  reason: z.enum(["grants_changed", "snapshot_unavailable"]),
});

export type MobileCatalogEntry = z.infer<typeof mobileCatalogEntrySchema>;
export type MobileCatalogSnapshot = z.infer<typeof mobileCatalogSnapshotSchema>;
export type MobileCatalogWatermark = z.infer<typeof mobileCatalogWatermarkSchema>;
export type MobileCatalogReset = z.infer<typeof mobileCatalogResetSchema>;
