import { z } from "zod";
import { isInterchangePath } from "@nibloft/shared";

export const SURFACE_ASSET_MANIFEST = "nibloft-assets.json";
export const SURFACE_ASSET_FOLDER = "nibloft-assets";
export const SURFACE_ASSET_VERSION = 1;

export const surfaceAssetEntry = z.strictObject({
  page: z
    .string()
    .refine(isInterchangePath)
    .refine((value) => /\.(?:md|csv)$/.test(value)),
  path: z
    .string()
    .refine(isInterchangePath)
    .refine((value) => value.startsWith(SURFACE_ASSET_FOLDER + "/")),
  filename: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\u0000-\u001f\u007f]+$/u),
  mimeType: z
    .string()
    .max(255)
    .regex(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type SurfaceAssetEntry = z.infer<typeof surfaceAssetEntry>;

export const surfaceAssetManifest = z.strictObject({
  version: z.literal(SURFACE_ASSET_VERSION),
  assets: z.array(surfaceAssetEntry),
});
