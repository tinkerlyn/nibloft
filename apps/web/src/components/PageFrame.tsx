import { Link } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import type { PageKind, PageSummary } from "@nibloft/shared";
import { PageGlyph } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import { MenuButton } from "./SidebarLayout";

/** The parts of a page that its skeleton shows too, in the same place (Skeleton.tsx). */

export const pageBarClass =
  "print:hidden flex items-center justify-between gap-2 px-(--nt-bar-gutter) py-1.5 text-sm max-md:sticky max-md:top-0 max-md:z-30 max-md:border-b max-md:border-neutral-200 max-md:bg-white/95 max-md:backdrop-blur sm:gap-4 md:py-2 dark:max-md:border-neutral-800 dark:max-md:bg-neutral-900/95";

export const pageTitleClass = (narrow: boolean) => `text-3xl font-bold ${narrow ? "" : "sm:text-4xl"}`;

/** The column of a page's title and content. */
export function pageColumnClass({ kind, fullWidth, cover, side }: { kind: PageKind; fullWidth?: boolean; cover?: string | null; side?: boolean }) {
  // The table's two row controls and their gap take 2.375rem to the left of the first column.
  const margins = fullWidth
    ? kind === "database"
      ? "pl-[max(var(--nt-gutter-full),2.375rem)] pr-(--nt-gutter-full)"
      : "px-(--nt-gutter-full)"
    : kind === "database"
      ? "pl-[max(var(--nt-gutter),2.375rem)] pr-(--nt-gutter)"
      : "px-(--nt-gutter)";
  return `mx-auto pb-24 ${cover ? "pt-6" : "pt-(--nt-gutter-y)"} ${margins} ${fullWidth ? "max-w-none" : kind === "database" ? "max-w-6xl" : "max-w-3xl"}${side ? " nt-columns-page" : ""}`;
}

/** The pages above a page, then the page itself. */
export function PageTrail({
  page,
  title,
}: {
  page: Pick<PageSummary, "icon" | "kind"> & { breadcrumb: Pick<PageSummary, "id" | "icon" | "kind" | "title">[] };
  title: string;
}) {
  return (
    <nav className="flex min-w-0 items-center gap-1 text-neutral-500">
      <MenuButton />
      {page.breadcrumb.map((b) => (
        // On phones, only the parent page is shown, as a way back.
        <span key={b.id} className={`min-w-0 items-center gap-1 ${b === page.breadcrumb[page.breadcrumb.length - 1] ? "flex" : "hidden md:flex"}`}>
          <Link to={`/page/${b.id}`} className="truncate rounded px-1 hover:bg-neutral-100 dark:hover:bg-neutral-800">
            <PageGlyph icon={b.icon} kind={b.kind} generic={false} /> {pageTitle(b.title)}
          </Link>
          <ChevronRight size={14} className="shrink-0" />
        </span>
      ))}
      <span className="truncate px-1 text-neutral-800 dark:text-neutral-200">
        <PageGlyph icon={page.icon} kind={page.kind} generic={false} /> {pageTitle(title)}
      </span>
    </nav>
  );
}
