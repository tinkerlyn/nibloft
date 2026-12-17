import { z } from "zod";
import { t } from "./i18n/index.js";

/** A quick note: a text (its first line becomes the title unless one is given) and maybe a link. */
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
  .refine((v) => v.text.trim() || v.title?.trim() || v.url?.trim(), { error: () => t("capture.empty") });
export const directedCaptureInput = captureInput.safeExtend({ destinationId: z.string().min(1).max(64).optional() });
export type CaptureInput = z.infer<typeof captureInput>;

/** Variables the preset values of a capture destination may hold ({{today}}…). */
export const CAPTURE_VARIABLES = ["today", "now", "user"] as const;

/**
 * Where quick notes go: a page (each note a subpage of it) or a database (each note a new row,
 * its columns preset by `values`: a text per column id, read like a button's "Add a row" step, e.g. "today").
 */
export interface CaptureTarget {
  pageId: string;
  values: Record<string, string>;
}

/** PUT /api/capture/target: a destination, or null to clear the setting. */
export const captureTargetInput = z
  .object({
    target: z
      .object({
        pageId: z.string().min(1).max(64),
        values: z.record(z.string().min(1).max(64), z.string().max(2000)).optional(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type CaptureTargetInput = z.infer<typeof captureTargetInput>;

/** GET /api/capture/target: the destination chosen, and the page it is while the person may still add to it. */
export const captureTargetInfoSchema = z.object({
  target: z.object({ pageId: z.string(), values: z.record(z.string(), z.string()) }).nullable(),
  page: z.object({ id: z.string(), title: z.string(), icon: z.string().nullable(), kind: z.enum(["page", "database", "row"]) }).nullable(),
});
export type CaptureTargetInfo = z.infer<typeof captureTargetInfoSchema>;

export const mobileCaptureTargetInfoSchema = captureTargetInfoSchema.extend({
  presets: z.array(z.object({ id: z.string(), column: z.string(), value: z.string() })),
});
