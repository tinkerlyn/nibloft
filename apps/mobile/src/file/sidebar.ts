import type { SidebarRow, Translate } from "../sidebar/model";
import type { PageTree } from "../sync/view";
import type { PendingFile } from "./create";

export function pendingFileRows(tree: PageTree, t: Translate, append: (row: Pick<SidebarRow, "id" | "kind" | "title"> & Partial<SidebarRow>) => void) {
  const files = new Map<string | undefined, PendingFile[]>();
  for (const file of tree.fileCreates ?? []) {
    const { workspaceId, parentId, databaseId } = file.destination;
    const parent = databaseId ?? parentId;
    // A revoked or restored destination might no longer have a sidebar row.
    const unavailable = file.failure?.message === "typedCreate.noAccess" || file.failure?.message === "mobilePageActions.unconfirmed";
    const key = unavailable ? undefined : parent && parent !== tree.sidebar?.homePageId ? "page:" + parent : "space:" + workspaceId;
    const list = files.get(key) ?? [];
    list.push(file);
    files.set(key, list);
  }
  function appendFiles(parentRow: string | undefined, depth: number) {
    for (const file of files.get(parentRow) ?? []) {
      append({
        id: "file:" + file.id,
        kind: "page",
        title: file.title,
        parentRow,
        depth,
        pageType: "file",
        symbol: file.failure ? "exclamationmark.triangle" : "clock",
        note: file.failure ? t("mobileSidebar.changesNotSent") : t("sync.pending", { count: 1 }),
      });
    }
  }

  return { appendFiles, hasFiles: (key: string) => files.has(key) };
}
