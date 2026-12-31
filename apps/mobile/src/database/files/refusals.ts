import { storageLimitKey } from "../../policy/storage-limit";
import type { Translate } from "../../sidebar/model";
import type { FileChangeReason, RefusedFileChange } from "./page/changes";
import type { FileCellReason } from "./staged";
import { fileCellLimit, pageFilesPlace, type KeptFile } from "./uploads";

const messages = {
  too_large: "mobileDatabase.fileRefusedTooLarge",
  storage_limit: "policy.storageLimit",
  no_permission: "mobileDatabase.fileRefusedNoPermission",
  row_unavailable: "mobileDatabase.fileRefusedRowUnavailable",
  property_unavailable: "mobileDatabase.fileRefusedPropertyUnavailable",
  locked: "error.pageLocked",
  too_many_files: "mobileDatabase.fileRefusedTooMany",
  damaged_copy: "mobileDatabase.fileRefusedDamaged",
  refused: "mobileDatabase.fileRefused",
} as const satisfies Record<FileCellReason, string>;

/** Retrying cannot help a file that is too large, a full cell or a damaged kept copy: only Discard is offered. */
export const canRetryFile = (reason: FileCellReason) => reason !== "too_large" && reason !== "damaged_copy" && reason !== "too_many_files";

/**
 * How Changes not sent names a file whose cell edit the server refused. Add again adds it to the cell as it is now.
 * A command outcome doesn't say which storage limit was reached, so the message stays general.
 */
export function describeHeldFile(file: KeptFile, t: Translate) {
  const reason = file.heldReason;
  const storageLimited = reason === "storage_limit";
  return {
    title: file.rowTitle || t("common.untitled"),
    label: t("mobileDatabase.fileRefusedLabel", { name: file.filename, property: file.propertyName }),
    message: t(
      storageLimited
        ? messages.storage_limit
        : reason === "conflicted"
          ? "mobileDatabase.fileCellChanged"
          : reason === "locked"
            ? messages.locked
            : "mobileDatabase.fileCellRefused",
    ),
    retryLabel: t(storageLimited ? "surfaceSync.retry" : "mobileDatabase.addAgain"),
  };
}

/** Held edits other than those that add a kept file, which Changes not sent lists with the file instead. */
export function withoutHeldFileEdits<T extends { command: { id: string; type: string } }>(
  records: readonly T[],
  held: { files: readonly KeptFile[]; loaded: boolean },
): T[] {
  // Until the held files are read, any cell edit could add a kept file: leave them all out rather than offer Replace.
  if (!held.loaded) return records.filter(({ command }) => command.type !== "row.setCells");
  const files = new Set(held.files.map(({ commandId }) => commandId));
  return records.filter(({ command }) => !files.has(command.id));
}

/** A cell edit that writes a file value, so it may add a kept file: when held files could not be read, Replace is not offered for it. */
export function writesFileCell(command: { type: string; payload?: unknown }) {
  if (command.type !== "row.setCells") return false;
  const values = (command.payload as { values?: Record<string, unknown> } | undefined)?.values ?? {};
  return Object.values(values).some(
    (value) => Array.isArray(value) && value.some((item) => !!item && typeof item === "object" && "id" in item && "name" in item),
  );
}

/** How Changes not sent names a refused file: the row, the property and what to do about it. */
export function describeFileRefusal(file: KeptFile, t: Translate, formatBytes?: (bytes: number) => string) {
  const reason = file.failure?.reason ?? "refused";
  const limit = file.failure?.maxBytes;
  return {
    title: file.rowTitle || t("common.untitled"),
    label:
      file.propertyId === pageFilesPlace
        ? t("mobilePageFiles.uploadLabel", { name: file.filename })
        : t("mobileDatabase.fileRefusedLabel", { name: file.filename, property: file.propertyName }),
    message:
      reason === "too_large" && limit && formatBytes
        ? t("mobileDatabase.fileRefusedTooLargeLimit", { size: formatBytes(limit) })
        : reason === "too_many_files"
          ? t(messages[reason], { count: fileCellLimit })
          : t(reason === "storage_limit" ? storageLimitKey(file.failure?.storageReason) : messages[reason]),
    canRetry: canRetryFile(reason),
  };
}

/** "700 bytes", "48 kB", "1.4 MB": the steps of the browser's formatSize, but whole bytes in the long form (the short English one is "byte"). */
export function formatFileSize(bytes: number, locale: string | undefined) {
  const format = (value: number, options: Intl.NumberFormatOptions) => new Intl.NumberFormat(locale, { style: "unit", ...options }).format(value);
  if (bytes < 1024) return format(bytes, { unit: "byte", unitDisplay: "long" });
  if (bytes < 1048576) return format(bytes / 1024, { unit: "kilobyte", maximumFractionDigits: 0 });
  return format(bytes / 1048576, { unit: "megabyte", maximumFractionDigits: 1 });
}

const changeMessages = {
  in_text: "mobilePageFiles.refusedInText",
  in_other_text: "mobilePageFiles.refusedInOtherText",
  no_permission: "mobilePageFiles.refusedNoPermission",
  row_unavailable: "mobilePageFiles.refusedRowUnavailable",
  file_gone: "mobilePageFiles.refusedGone",
  locked: "mobilePageFiles.refusedLocked",
  refused: "mobilePageFiles.refused",
} as const satisfies Record<FileChangeReason, string>;

/** How Changes not sent names a file that was not renamed or deleted. `asks`: it can be deleted all the same. */
export function describeFileChange({ rowTitle, filename: name, newName, reason }: RefusedFileChange, t: Translate) {
  const asks = reason === "in_text" || reason === "in_other_text";
  return {
    title: rowTitle || t("common.untitled"),
    label: newName === undefined ? t("mobilePageFiles.deleteLabel", { name }) : t("mobilePageFiles.renameLabel", { name, newName }),
    message: t(changeMessages[reason], { name }),
    asks,
    retryLabel: reason === "file_gone" ? undefined : t(asks ? "mobilePageFiles.deleteAnyway" : "surfaceSync.retry"),
  };
}
