import { z } from "zod";

export const scopedManifestName = "manifest.json";
export const maxScopedManifestBytes = 5 * 1024 * 1024;
const archiveFormat = z.enum(["surface", "mixed", "markdown", "file"]);
export type ScopedArchiveFormat = z.infer<typeof archiveFormat>;
export const scopedArchiveNamePattern = new RegExp(`^workspace-[1-9][0-9]*-(?:${archiveFormat.options.join("|")})\\.zip$`);
export const scopedArchiveName = (workspaceNumber: number, format: ScopedArchiveFormat) => `workspace-${workspaceNumber}-${format}.zip`;
export const isPortableScopedArchive = (format: ScopedArchiveFormat) => format === "surface" || format === "mixed";

export function scopedArchiveFormat(hasSurface: boolean, hasFile: boolean, hasDocument: boolean): ScopedArchiveFormat {
  if (hasSurface) return "surface";
  if (hasFile) return hasDocument ? "mixed" : "file";
  return "markdown";
}

export const scopedBackupScopeSchema = z.strictObject({ kind: z.enum(["account", "team"]), id: z.string().min(1) });
const archiveSchema = z.strictObject({
  name: z.string().regex(scopedArchiveNamePattern),
  format: archiveFormat,
  pages: z.int().positive(),
  attachments: z.int().nonnegative(),
  bytes: z.int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const scopedBackupManifestSchema = z
  .strictObject({
    format: z.literal("nibloft-scoped-backup"),
    version: z.literal(1),
    scope: scopedBackupScopeSchema,
    capturedAt: z.iso.datetime(),
    limitations: z.array(z.string()),
    workspaces: z.array(z.strictObject({ id: z.string().min(1), name: z.string(), archives: z.array(archiveSchema) })),
  })
  .refine(({ scope, workspaces }) => {
    if (scope.kind === "account" && workspaces.length !== 1) return false;
    if (new Set(workspaces.map(({ id }) => id)).size !== workspaces.length) return false;
    return workspaces.every(({ archives }, index) => {
      // Older captures could pair a Markdown ZIP and a File ZIP in the same workspace.
      if (
        archives.length > 1 &&
        (archives.length !== 2 || !archives.some(({ format }) => format === "markdown") || !archives.some(({ format }) => format === "file"))
      )
        return false;
      return archives.every(({ name, format }) => name === scopedArchiveName(index + 1, format));
    });
  });

export type ScopedBackupManifest = z.infer<typeof scopedBackupManifestSchema>;
export type ScopedBackupArchive = z.infer<typeof archiveSchema>;
