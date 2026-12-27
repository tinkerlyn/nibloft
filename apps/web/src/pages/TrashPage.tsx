import { useQueries, useQuery } from "@tanstack/react-query";
import { intlLocale, t, type TrashedPage } from "@nibloft/shared";
import { RotateCcw, Trash2 } from "lucide-react";
import { api } from "../lib/api";
import { useRefreshPages, useWorkspaces } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { Button } from "../components/ui";
import { RowGlyph } from "../lib/icons";
import { toastError } from "../components/Toasts";

const dateFmt = () => new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" });

export function TrashPage() {
  const listed = useWorkspaces();
  // The account space (Home and its subpages) is in no list of spaces, but has a trash too.
  const account = useQuery({ queryKey: ["account-space"], queryFn: async () => (await api<{ id: string | null }>("/account-space")).id });
  const workspaces = {
    data: listed.data && [...listed.data, ...(account.data ? [{ id: account.data, name: t("workspace.account") }] : [])],
  };
  const refresh = useRefreshPages();
  const trash = useQueries({
    queries: (workspaces.data ?? []).map((ws) => ({
      queryKey: ["trash", ws.id],
      queryFn: async () => (await api<{ pages: TrashedPage[] }>(`/workspaces/${ws.id}/trash`)).pages,
    })),
  });

  async function restore(id: string) {
    // A row comes back only into its database: the server says to restore that first.
    await api(`/pages/${id}/restore`, { method: "POST" }).catch(toastError);
    await refresh();
  }
  async function destroy(p: TrashedPage) {
    if (!confirm(t("trash.confirmDelete", { title: pageTitle(p.title) }))) return;
    await api(`/pages/${p.id}/permanent`, { method: "DELETE" });
    await refresh();
  }

  const sections = (workspaces.data ?? []).map((ws, i) => ({ ws, pages: trash[i]?.data ?? [] })).filter((s) => s.pages.length > 0);

  return (
    <div className="mx-auto max-w-3xl px-(--nt-gutter) py-(--nt-gutter-y)">
      <h1 className="mb-6 text-2xl font-bold">{t("trash.title")}</h1>
      {sections.length === 0 && <p className="text-neutral-500">{t("trash.empty")}</p>}
      {sections.map(({ ws, pages }) => (
        <section key={ws.id} className="mb-8">
          <h2 className="mb-2 text-sm font-medium uppercase tracking-wide text-neutral-500">{ws.name}</h2>
          <ul className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
            {pages.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
                <span className="min-w-0 truncate">
                  <RowGlyph row={p} /> {pageTitle(p.title)}{" "}
                  <span className="text-neutral-400">· {t("trash.deletedOn", { date: dateFmt().format(new Date(p.deletedAt)) })}</span>
                </span>
                <span className="flex shrink-0 gap-1">
                  <Button variant="ghost" onClick={() => restore(p.id)}>
                    <RotateCcw size={14} /> {t("trash.restore")}
                  </Button>
                  <Button variant="danger" onClick={() => destroy(p)} title={t("trash.deleteForever")}>
                    <Trash2 size={14} />
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
