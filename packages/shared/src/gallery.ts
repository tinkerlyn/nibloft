import { z } from "zod";
import { localeSchema } from "./auth.js";
import type { Locale } from "./i18n/index.js";

export const BUILTIN_TEMPLATES = ["project", "crm", "meeting", "wiki", "journal", "reading", "budget"] as const;
/** Bump when the packaged built-in content, translations or generation rules change. */
export const GALLERY_BLUEPRINT_VERSION = 1;
export type BuiltinTemplate = (typeof BUILTIN_TEMPLATES)[number];

export type GallerySource = "builtin" | "space";

/** A template as the gallery lists it. */
export interface GalleryTemplate {
  /** "builtin:<key>", or the id of a template page of a space. */
  id: string;
  source: GallerySource;
  name: string;
  description: string;
  icon: string | null;
  /** Ready-made ones only: work or personal. */
  category: "work" | "personal" | null;
  /** What it holds: subpages and databases (with how many rows), at its first level. */
  contents: { kind: "page" | "database"; title: string; icon: string | null; rows?: number }[];
}

export interface GalleryList {
  templates: GalleryTemplate[];
  locale: Locale;
}

export const galleryQuery = z.object({ locale: localeSchema.optional() }).strict();

const id = z.string().min(1).max(200);

/**
 * Use exactly one destination. A space creates a root (or, with `parentId`, a subpage of that page of the space);
 * a page fills an empty document.
 */
export const useGalleryTemplateInput = z.union([
  galleryQuery.extend({ id, workspaceId: id, parentId: id.optional() }),
  galleryQuery.extend({ id, pageId: id }),
]);
export type UseGalleryTemplateInput = z.infer<typeof useGalleryTemplateInput>;
export interface UseGalleryTemplateResult {
  pageId: string;
}
