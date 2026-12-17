import { Link } from "react-router-dom";
import { BrandLogo, useBranding } from "../lib/branding";
import { useCloseSidebar } from "./SidebarLayout";

/** The instance's logo and name, side by side. Shared with the preview of Administration › Branding. */
export function BrandMark({ name }: { name: string }) {
  return (
    <span className="flex min-w-0 items-center gap-2.5" data-sidebar-brand>
      <BrandLogo className="size-8 shrink-0 rounded-lg dark:ring-1 dark:ring-white/15" />
      <span className="truncate text-base leading-tight font-semibold">{name}</span>
    </span>
  );
}

/**
 * The top of the sidebar: the instance's logo and name (Administration › Branding), then the shortcuts below.
 * Each person can hide it in this browser (My account › Appearance): then the layout is given no brand at all.
 * It is a link to Home but reads as a plain heading, not a button: no background, border or shadow at rest, on
 * hover or when pressed. Only the pointer changes, and a ring shows when the keyboard has it.
 */
export function SidebarBrand() {
  const branding = useBranding();
  const close = useCloseSidebar();
  return (
    <div className="flex min-h-14 items-center px-2 pr-5" data-sidebar-brand-header>
      <Link
        to="/"
        onClick={close}
        title={branding.name}
        className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center rounded-lg px-2 focus-visible:outline-2 focus-visible:-outline-offset-2"
      >
        <BrandMark name={branding.name} />
      </Link>
    </div>
  );
}
