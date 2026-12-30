import { z } from "zod";

/** A file attached to a page, as the page's section "Files" lists it: `GET /api/pages/:id/attachments`. */
export interface PageFile {
  id: string;
  filename: string;
  mimeType: string;
  /** Bytes. */
  size: number;
  url: string;
  createdAt: string;
  /** Who added it. Null when that isn't known any more. */
  createdBy: { id: string; name: string; avatarUrl: string | null } | null;
  /** The page's text shows it, or links to it. Deleting it needs `?used=1` then. */
  inText: boolean;
}

/** Newest first. */
export interface PageFiles {
  files: PageFile[];
  /** Whether this person may add, rename and delete files now: they may edit the page, and it isn't locked. */
  canEdit: boolean;
}

/** The answer, for a reader that checks what it gets. */
export const pageFilesSchema: z.ZodType<PageFiles> = z.object({
  files: z.array(
    z.object({
      id: z.string().min(1),
      filename: z.string(),
      mimeType: z.string(),
      size: z.int().nonnegative(),
      url: z.string(),
      createdAt: z.string(),
      createdBy: z.object({ id: z.string(), name: z.string(), avatarUrl: z.string().nullable() }).nullable(),
      inText: z.boolean(),
    }),
  ),
  canEdit: z.boolean(),
});

export const FILENAME_MAX = 255;
export const renameFileInput = z.strictObject({ filename: z.string().trim().min(1).max(FILENAME_MAX) });
