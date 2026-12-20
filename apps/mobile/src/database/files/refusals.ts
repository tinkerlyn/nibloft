import type { Translate } from "../../sidebar/model";
import { fileCellLimit, type FileCellReason, type KeptFile } from "./uploads";

const messages = {
  too_large: "mobileDatabase.fileRefusedTooLarge",
  no_permission: "mobileDatabase.fileRefusedNoPermission",
  row_unavailable: "mobileDatabase.fileRefusedRowUnavailable",
  property_unavailable: "mobileDatabase.fileRefusedPropertyUnavailable",
  locked: "error.pageLocked",
  too_many_files: "mobileDatabase.fileRefusedTooMany",
  damaged_copy: "mobileDatabase.fileRefusedDamaged",
  refused: "mobileDatabase.fileRefused",
} as const satisfies Record<FileCellReason, string>;

/** Retrying cannot help a file that is too large or whose kept copy is damaged: only Discard is offered. */
export const canRetryFile = (reason: FileCellReason) => reason !== "too_large" && reason !== "damaged_copy";

/** How Changes not sent names a refused file: the row, the property and what to do about it. */
export function describeFileRefusal(file: KeptFile, t: Translate, formatBytes?: (bytes: number) => string) {
  const reason = file.failure?.reason ?? "refused";
  const limit = file.failure?.maxBytes;
  return {
    title: file.rowTitle || t("common.untitled"),
    label: t("mobileDatabase.fileRefusedLabel", { name: file.filename, property: file.propertyName }),
    message:
      reason === "too_large" && limit && formatBytes
        ? t("mobileDatabase.fileRefusedTooLargeLimit", { size: formatBytes(limit) })
        : reason === "too_many_files"
          ? t(messages[reason], { count: fileCellLimit })
          : t(messages[reason]),
    canRetry: canRetryFile(reason),
  };
}
