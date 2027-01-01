import { z } from "zod";
import { selectOptionSchema } from "./databases.js";
import type { ItemMark } from "./link-kinds.js";
import { PAGE_KINDS, type PageKind } from "./pages.js";

/** A page at the other end of a link that somebody added in the section "Links" (table `page_links`), as this reader gets it. */
export interface PageLinkEntry {
  id: string;
  title: string;
  icon: string | null;
  kind: PageKind;
  pageType: string | null;
  /** Of an item with a key. */
  item?: ItemMark;
}

/** `GET /api/pages/:id/page-links`. Only pages that this reader can read are in it, and nothing says that there are others. */
export interface PageLinks {
  /** What this page has under "Links", oldest first. */
  links: PageLinkEntry[];
  /** The pages that have this one under their "Links", oldest first. */
  linkedFrom: PageLinkEntry[];
  /**
   * Whether this reader may add to `links`. Not without the role of an editor, on a locked page, or on a kind of page that
   * takes none. What was linked before a page became such a kind (a template) an editor can still remove.
   */
  canEdit: boolean;
}

export const pageLinkEntrySchema: z.ZodType<PageLinkEntry> = z.object({
  id: z.string().min(1),
  title: z.string(),
  icon: z.string().nullable(),
  kind: z.enum(PAGE_KINDS),
  pageType: z.string().nullable(),
  item: z.object({ key: z.string(), status: selectOptionSchema.optional().catch(undefined) }).optional(),
});
/** The answer, for a reader that checks what it gets and keeps it (the iPad). */
export const pageLinksSchema: z.ZodType<PageLinks> = z.object({
  links: z.array(pageLinkEntrySchema),
  linkedFrom: z.array(pageLinkEntrySchema),
  canEdit: z.boolean(),
});

/** The most pages that a page can have under "Links", of those that whoever adds one can read. */
export const PAGE_LINKS_MAX = 100;

export const addPageLinkInput = z.strictObject({ pageId: z.string().min(1).max(64) });
