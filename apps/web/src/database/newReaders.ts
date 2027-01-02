import { intlLocale, t } from "@nibloft/shared";
import type { NewReaders } from "@nibloft/shared/project-sharing";
import { toast, toastError } from "../components/Toasts";
import { api } from "../lib/api";
import { pageTitle } from "../lib/tree";

const showEarlier = (databaseId: string, rowId: string) => {
  const date = new Date().toLocaleDateString(intlLocale(), { dateStyle: "medium" });
  if (confirm(t("history.confirmShowEarlier", { date })))
    void api(`/databases/${databaseId}/rows/${rowId}/earlier-history`, { method: "PUT" }).catch(toastError);
};

/** Says that an item came into a project other people have, and offers to show them what was before. */
export const sayNewReaders = (databaseId: string, rowId: string, { project, people, earlier }: NewReaders) =>
  void toast({
    text: t("projectShare.entered", { title: pageTitle(project), count: people }),
    ...(earlier && { action: { label: t("history.showEarlier"), run: () => showEarlier(databaseId, rowId) } }),
  });

/** Moves a page, and says so when people who have a project get it by that, with all that was before. */
export async function movePage(pageId: string, to: { workspaceId?: string; parentId: string | null; index?: number }) {
  const { readers } = await api<{ readers?: NewReaders }>(`/pages/${pageId}/move`, { method: "POST", body: to });
  if (readers) void toast({ text: t("projectShare.enteredPage", { title: pageTitle(readers.project), count: readers.people }) });
}
