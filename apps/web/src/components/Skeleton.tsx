import { useState, type CSSProperties } from "react";
import { t } from "@nibloft/shared";
import type { KnownPage } from "../lib/queries";
import { usePaneNarrow } from "../lib/panes";
import { pageTitle } from "../lib/tree";
import { hasTypedBody } from "../page-types/type";
import { PageTypeIcon } from "../page-types/PageTypeIcon";
import { IconPicker } from "./IconPicker";
import { pageBarClass, pageColumnClass, pageTitleClass, PageTrail } from "./PageFrame";
import { MenuButton } from "./SidebarLayout";

/** A grey bar where content will be, shimmering while it loads (styles in index.css). */
export function SkeletonBar({ className = "" }: { className?: string }) {
  return <div className={`nt-skeleton-bar ${className}`} />;
}

/**
 * Lines of text to come, of varied lengths so they read as a paragraph. With `since` (`performance.now()`), they go on
 * from a skeleton already shown since then, instead of coming in again.
 */
export function SkeletonLines({ count = 4, since, className = "" }: { count?: number; since?: number; className?: string }) {
  const [waited] = useState(() => (since === undefined ? 0 : performance.now() - since));
  const widths = ["w-full", "w-11/12", "w-4/5", "w-2/3", "w-5/6", "w-3/5"];
  return (
    <div
      className={`nt-skeleton space-y-3 ${className}`}
      style={waited ? ({ "--nt-waited": `${waited}ms` } as CSSProperties) : undefined}
      role="status"
      aria-label={t("common.loading")}
    >
      {Array.from({ length: count }, (_, i) => (
        <SkeletonBar key={i} className={`h-4 ${widths[i % widths.length]}`} />
      ))}
    </div>
  );
}

/** A whole page while it loads: its top bar, title and first paragraphs, where they will be. What is known of it shows at once. */
export function PageSkeleton({ page }: { page?: KnownPage }) {
  if (page) return hasTypedBody(page) ? <KnownSurface page={page} /> : <KnownDocument page={page} />;
  return (
    <div className="nt-skeleton" role="status" aria-label={t("common.loading")}>
      <div className="flex h-10 items-center px-(--nt-bar-gutter)">
        <SkeletonBar className="h-4 w-40" />
      </div>
      <div className="mx-auto max-w-3xl px-(--nt-gutter) pt-(--nt-gutter-y)">
        <SkeletonBar className="mb-8 h-10 w-2/3" />
        <div className="space-y-3">
          <SkeletonBar className="h-4 w-full" />
          <SkeletonBar className="h-4 w-11/12" />
          <SkeletonBar className="h-4 w-4/5" />
        </div>
        <div className="mt-8 space-y-3">
          <SkeletonBar className="h-4 w-5/6" />
          <SkeletonBar className="h-4 w-full" />
          <SkeletonBar className="h-4 w-2/3" />
        </div>
      </div>
    </div>
  );
}

function KnownDocument({ page }: { page: KnownPage }) {
  const narrow = usePaneNarrow();
  return (
    <div data-known-page={page.id}>
      <header className={pageBarClass}>
        <PageTrail page={page} title={page.title} />
        {/* As high as the buttons to come. */}
        <div className="h-9" />
      </header>
      <div className={pageColumnClass(page)}>
        {/* Where an icon can be added, the page has a line for it. */}
        {page.icon ? <IconPicker icon={page.icon} editable={false} onChange={() => {}} /> : page.editable && <div className="mb-2 h-7" />}
        <h1
          className={`break-words whitespace-pre-wrap ${pageTitleClass(narrow)} ${page.title ? "" : "text-neutral-300 dark:text-neutral-600"}`}
          data-known-title
        >
          {page.title || pageTitle("")}
        </h1>
        {/* Where the editor has them: under its line of people, and the space below a field. */}
        <SkeletonLines count={5} className="mt-[3.6875rem]" />
      </div>
    </div>
  );
}

/** A file, notebook or whiteboard: the bar of its frame (page-types/SurfaceFrame.tsx). */
function KnownSurface({ page }: { page: KnownPage }) {
  return (
    <div className="flex h-full min-h-0 flex-col" data-known-page={page.id}>
      <header className="flex min-h-11 shrink-0 items-center gap-0.5 border-b border-neutral-200 px-(--nt-bar-gutter) text-sm sm:gap-1 dark:border-neutral-800">
        <MenuButton />
        <IconPicker icon={page.icon} compact={<PageTypeIcon type={page.pageType} className="size-4 text-neutral-500" />} editable={false} onChange={() => {}} />
        <span className="min-w-0 flex-1 truncate px-1 py-1 font-medium" data-known-title>
          {pageTitle(page.title)}
        </span>
      </header>
    </div>
  );
}
