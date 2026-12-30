import { useEffect, useRef, type ReactNode } from "react";
import { Link, Navigate, useLocation, useParams } from "react-router-dom";
import type { LucideIcon } from "lucide-react";
import { SectionErrorBoundary } from "./SectionErrorBoundary";

/** One page of a settings area (Administration, My account), opened from its menu at `<base>/<id>`. */
export interface SettingsSection {
  id: string;
  icon: LucideIcon | string;
  label: () => string;
}

/**
 * The section a settings area shows, from its address (`/admin/sso`). Without one, or with an unknown one, it gives
 * where to go instead: the section an old link names (`/admin#sso`, or an id it used to have in `aliases`, also as
 * `/account/emails`), else the first one. `ready` false while the sections are still being worked out (one that shows only once something loads):
 * nothing is redirected meanwhile.
 */
export function useSettingsSection(base: string, sections: SettingsSection[], aliases: Record<string, string> = {}, ready = true) {
  const { section } = useParams();
  const { hash } = useLocation();
  const known = (id: string | undefined) => (id && sections.some((s) => s.id === id) ? id : null);
  const current = known(section);
  if (current || !ready) return { current, redirect: null };
  const old = hash.slice(1) || section || "";
  const target = known(aliases[old] ?? old) ?? sections[0]!.id;
  return { current: null, redirect: <Navigate to={`${base}/${target}`} replace /> };
}

/**
 * A settings area: its title, a menu of its sections on the left (a row of tabs at the top on narrow screens), and
 * the section chosen, alone on its page.
 */
export function SettingsLayout({
  title,
  action,
  top,
  base,
  sections,
  current,
  navLabel,
  footer,
  children,
}: {
  title: string;
  /** Next to the title. */
  action?: ReactNode;
  /** Under the title, over the menu and the section (notices). */
  top?: ReactNode;
  base: string;
  sections: SettingsSection[];
  current: string;
  navLabel: string;
  /** Under the section. */
  footer?: ReactNode;
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  // Another section opens at its top.
  useEffect(() => {
    const scroller = root.current?.closest<HTMLElement>("[data-pane-scroller]");
    if (scroller) scroller.scrollTop = 0;
    else window.scrollTo(0, 0);
  }, [current]);
  return (
    <div ref={root} className="mx-auto max-w-6xl px-(--nt-gutter) py-(--nt-gutter-y)">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-bold">{title}</h1>
        {action}
      </div>
      {top}
      <div className="lg:grid lg:grid-cols-[12rem_minmax(0,1fr)] lg:gap-10">
        <SectionNav base={base} sections={sections} current={current} label={navLabel} />
        <div className="min-w-0 space-y-6">
          <div
            data-settings-section={current}
            className="rounded-xl border border-neutral-200 bg-white p-5 shadow-sm sm:p-6 dark:border-neutral-800 dark:bg-neutral-900/40 [&>*+*]:mt-6 [&>*+*]:border-t [&>*+*]:border-neutral-200 [&>*+*]:pt-6 dark:[&>*+*]:border-neutral-800"
          >
            <SectionErrorBoundary resetOn={current}>{children}</SectionErrorBoundary>
          </div>
          {footer}
        </div>
      </div>
    </div>
  );
}

function SectionNav({ base, sections, current, label }: { base: string; sections: SettingsSection[]; current: string; label: string }) {
  const tabs = useRef<HTMLElement>(null);
  // Keeps the current tab visible in the row of tabs (without scrolling the page).
  useEffect(() => {
    const bar = tabs.current;
    const tab = bar?.querySelector<HTMLElement>("[aria-current]");
    if (!bar || !tab || !bar.offsetParent) return;
    const left = tab.offsetLeft - bar.offsetLeft;
    if (left < bar.scrollLeft || left + tab.offsetWidth > bar.scrollLeft + bar.clientWidth) bar.scrollTo({ left: left - 20, behavior: "smooth" });
  }, [current]);
  return (
    <>
      {/* Wide screens: a menu that stays on the left. */}
      <nav aria-label={label} className="sticky top-16 hidden self-start lg:block">
        <ul className="space-y-0.5">
          {sections.map(({ id, icon: Icon, label }) => (
            <li key={id}>
              <Link
                to={`${base}/${id}`}
                aria-current={current === id ? "page" : undefined}
                className={`flex items-center gap-2.5 rounded-md px-3 py-1.5 text-sm transition-colors ${
                  current === id
                    ? "bg-neutral-100 font-medium text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
                    : "text-neutral-500 hover:bg-neutral-50 hover:text-neutral-800 dark:hover:bg-neutral-900 dark:hover:text-neutral-200"
                }`}
              >
                {typeof Icon === "string" ? (
                  <span className="w-4 shrink-0 text-center" aria-hidden>
                    {Icon}
                  </span>
                ) : (
                  <Icon size={16} className="shrink-0" aria-hidden />
                )}
                {label()}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      {/* Narrow screens: a row of tabs that stays at the top. */}
      <nav
        ref={tabs}
        aria-label={label}
        className="sticky top-[49px] z-10 -mx-(--nt-gutter) mb-4 overflow-x-auto border-b border-neutral-200 bg-white/90 px-(--nt-gutter) py-2 backdrop-blur lg:hidden dark:border-neutral-800 dark:bg-neutral-950/90"
      >
        <ul className="flex w-max gap-1.5">
          {sections.map(({ id, icon: Icon, label }) => (
            <li key={id}>
              <Link
                to={`${base}/${id}`}
                aria-current={current === id ? "page" : undefined}
                className={`flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm whitespace-nowrap ${
                  current === id
                    ? "border-neutral-900 bg-neutral-900 text-white dark:border-white dark:bg-white dark:text-neutral-900"
                    : "border-neutral-200 text-neutral-600 dark:border-neutral-700 dark:text-neutral-300"
                }`}
              >
                {typeof Icon === "string" ? <span aria-hidden>{Icon}</span> : <Icon size={14} aria-hidden />}
                {label()}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </>
  );
}
