import { z } from "zod";
import { t } from "./i18n/index.js";

/** A quick note for the inbox: a text (its first line becomes the title unless one is given) and maybe a link. */
export const captureInput = z
  .object({
    text: z.string().max(100_000).default(""),
    title: z.string().max(500).optional(),
    url: z.string().max(4000).optional(),
    /** The capturing device's local time ("2027-01-23T09:30"), for "today" in the values a database destination presets. */
    now: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
      .optional(),
  })
  .refine((v) => v.text.trim() || v.title?.trim() || v.url?.trim(), { error: () => t("inbox.empty") });
export type CaptureInput = z.infer<typeof captureInput>;

/** Variables the preset values of a capture destination may hold ({{today}}…). */
export const CAPTURE_VARIABLES = ["today", "now", "user"] as const;

/**
 * Where quick notes go instead of the inbox: a page (each note a subpage of it) or a database (each note a new row,
 * its columns preset by `values`: a text per column id, read like a button's "Add a row" step, e.g. "today").
 */
export interface CaptureTarget {
  pageId: string;
  values: Record<string, string>;
}

/** PUT /api/inbox/target: a destination, or null for the inbox. */
export const captureTargetInput = z
  .object({
    target: z
      .object({
        pageId: z.string().min(1).max(64),
        values: z.record(z.string().min(1).max(64), z.string().max(2000)).default({}),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type CaptureTargetInput = z.infer<typeof captureTargetInput>;

/** GET /api/inbox/target: the destination chosen, and the page it is while the person may still add to it. */
export interface CaptureTargetInfo {
  target: CaptureTarget | null;
  /** Null when the notes go to the inbox, or the destination is gone or out of reach (they then go to the inbox too). */
  page: { id: string; title: string; icon: string | null; kind: "page" | "database" | "row" } | null;
}

export interface InboxItem {
  id: string;
  title: string;
  icon: string | null;
  createdAt: string;
}

export interface Inbox {
  pageId: string;
  /** The notes still in the inbox, the newest first. */
  items: InboxItem[];
}
