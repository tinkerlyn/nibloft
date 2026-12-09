import { z } from "zod";
import { PROPERTY_TYPES } from "./databases.js";

export const FILE_INTERCHANGE_MANIFEST = "nibloft-export.json";
export const FILE_INTERCHANGE_VERSION = 1;
export const FILE_INTERCHANGE_MAX_MANIFEST_BYTES = 5 * 1024 * 1024;

const DEVICE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

export function isPortableArchiveSegment(value: string) {
  return value.length > 0 && !/[\\/:*?"<>|\u0000-\u001f\u007f]|[. ]$/.test(value) && !DEVICE.test(value);
}

/** A path in the archive, independent of the platform and never resolved on the host filesystem. */
export function isInterchangePath(value: string) {
  return value.split("/").every(isPortableArchiveSegment);
}

export const fileInterchangeEntry = z.object({
  page: z
    .string()
    .max(65534)
    .refine(isInterchangePath)
    .refine((value) => value.endsWith(".md")),
  // A row takes its title from its title cell, which may be longer than a page title.
  title: z.string().max(10_000),
  filename: z.string().min(1).max(255),
  path: z
    .string()
    .max(65534)
    .refine(isInterchangePath)
    .refine((value) => /\.pdf$/i.test(value)),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number().int().positive(),
  props: z.array(z.object({ name: z.string().min(1).max(500), type: z.enum(PROPERTY_TYPES), value: z.unknown().optional() })).optional(),
});

export const fileInterchangeManifest = z.object({
  version: z.literal(FILE_INTERCHANGE_VERSION),
  files: z.array(fileInterchangeEntry).min(1),
});

export type FileInterchangeEntry = z.infer<typeof fileInterchangeEntry>;
