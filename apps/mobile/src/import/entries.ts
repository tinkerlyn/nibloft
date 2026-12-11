import type { MessageKey } from "../reuse/i18n";
import type { RowAction } from "../sidebar/model";
import type { ImportOption } from "./destinations";

export function importActions(files: ImportOption[], csv: ImportOption[], offline: boolean, t: (key: MessageKey) => string) {
  const reason = offline ? t("mobileImport.online") : undefined;
  const file: RowAction = { id: "importFiles", title: t("fileImport.menu"), reason, group: 2 };
  const csvAction: RowAction = { id: "importCsv", title: t("view.importCsv"), reason, group: 2 };
  const spaces = new Map<string, RowAction[]>();
  const pages = new Map<string, RowAction[]>();
  for (const { workspaceId, parentId, space } of files) {
    if (space !== "") spaces.set(workspaceId, [file]);
    if (parentId) pages.set(parentId, [file]);
  }
  for (const { databaseId } of csv) pages.get(databaseId!)?.push(csvAction);
  return { spaces, pages };
}
