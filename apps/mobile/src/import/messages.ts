import { storageLimitKey } from "../policy/storage-limit";
import { LOCALES, tIn, type MessageKey } from "../reuse/i18n";

const errors = {
  unsupported_surface_version: "fileImport.error.surfaceVersion",
  unsupported_item_type: "error.surfaceUnsupportedItem",
  unsupported_surface_layout: "fileImport.error.surfaceLayout",
  unsupported_file_manifest: "fileImport.error.unsupportedManifest",
  file_manifest_batch: "fileImport.error.manifestBatch",
  limit_exceeded: "error.surfaceLimit",
  too_large: "mobileImport.serverLimit",
  invalid_input: "error.invalidInput",
  not_found: "mobileImport.permission",
  forbidden: "mobileImport.permission",
  locked: "mobileImport.permission",
  page_type_disabled: "typedCreate.disabled",
  page_type_leaf: "error.pageTypeLeaf",
} as const satisfies Record<string, MessageKey>;

/** `reason` is what the server named with `storage_limit`, if anything. */
export function importErrorKey(code: string | null | undefined, message?: string | null, reason?: unknown): MessageKey | undefined {
  // Earlier servers returned only a localized message for surface archives.
  if ((!code || code === "invalid_input") && message && LOCALES.some((locale) => message === tIn(locale, "error.surfaceImportUnavailable")))
    return "error.surfaceImportUnavailable";
  if (code === "storage_limit") return storageLimitKey(reason);
  if (code && Object.hasOwn(errors, code)) return errors[code as keyof typeof errors];
}
