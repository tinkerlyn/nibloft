import { useQuery } from "@tanstack/react-query";
import { FileText } from "lucide-react";
import { t } from "@nibloft/shared";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { Rich } from "../components/ui";
import { PagePage } from "./PagePage";
import { MenuButton } from "../components/SidebarLayout";
import { Link } from "react-router-dom";
import { useSharedPages } from "../lib/queries";
import { RowGlyph } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import { PageSkeleton } from "../components/Skeleton";

/** The user's home page: an ordinary page of widgets, created on first visit. Offline, a plain welcome. */
export function HomePage() {
  const home = useQuery({ queryKey: ["home"], queryFn: async () => (await api<{ pageId: string }>("/home")).pageId, staleTime: Infinity, retry: 1 });
  if (home.isLoading) return <PageSkeleton />;
  if (home.data) return <PagePage id={home.data} />;
  return <Welcome />;
}

/** The user's inbox: a page of their account, like the home page, holding the notes captured until they are filed. */
export function InboxPage() {
  const inbox = useQuery({ queryKey: ["inbox"], queryFn: async () => (await api<{ pageId: string }>("/inbox")).pageId, retry: 1 });
  if (inbox.isLoading) return <PageSkeleton />;
  if (inbox.data) return <PagePage id={inbox.data} />;
  return <Welcome />;
}

function Welcome() {
  const { user } = useSession();
  return (
    <>
      <header className="px-3 py-1.5 md:hidden">
        <MenuButton />
      </header>
      <div className="mx-auto max-w-3xl px-(--nt-gutter) py-(--nt-gutter-y)">
        <h1 className="text-3xl font-bold">{t("home.hello", { name: user?.name ?? "" })} 👋</h1>
        <p className="mt-3 text-neutral-500">
          <Rich text={t("home.intro")} />
        </p>
      </div>
    </>
  );
}

/** A guest's home: the pages shared with them, since they have nothing else. */
export function GuestHomePage() {
  const { user } = useSession();
  const shared = useSharedPages();
  const roots = shared.data?.filter((p) => p.shared) ?? [];
  return (
    <>
      <header className="px-3 py-1.5 md:hidden">
        <MenuButton />
      </header>
      <div className="mx-auto max-w-3xl px-(--nt-gutter) py-(--nt-gutter-y)" data-guest-home>
        <h1 className="text-3xl font-bold">{t("home.hello", { name: user?.name ?? "" })} 👋</h1>
        <p className="mt-3 text-neutral-500">{t("guest.homeIntro")}</p>
        {shared.isSuccess && !roots.length && <p className="mt-8 text-sm text-neutral-500">{t("guest.homeEmpty")}</p>}
        <ul className="mt-8 grid gap-3 sm:grid-cols-2">
          {roots.map((p) => (
            <li key={p.id}>
              <Link
                to={`/page/${p.id}`}
                className="flex items-center gap-3 rounded-lg border border-neutral-200 px-4 py-3 hover:bg-neutral-50 dark:border-neutral-800 dark:hover:bg-neutral-900"
              >
                <span className="w-6 shrink-0 text-center text-lg">
                  <RowGlyph row={p} fallback={<FileText size={18} className="inline text-neutral-400" />} />
                </span>
                <span className="truncate font-medium">{pageTitle(p.title)}</span>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
