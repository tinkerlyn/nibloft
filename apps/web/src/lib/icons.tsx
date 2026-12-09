import { PageTypeIcon, pageTypeLabel } from "../page-types/PageTypeIcon";
import { pageTitle } from "./tree";
import type { ReactNode } from "react";
import { FileText, Rows3 } from "lucide-react";
import { customIconId, customIconUrl, type PageKind } from "@nibloft/shared";

/**
 * A page icon to show: the emoji, or the uploaded image, as big as the text around it. Null without an icon, so that
 * `pageIcon(p.icon) ?? fallback` works.
 */
export function pageIcon(icon: string | null | undefined): ReactNode {
  if (!icon) return null;
  const id = customIconId(icon);
  if (!id) return icon;
  return (
    <img
      src={customIconUrl(id)}
      alt=""
      draggable={false}
      // A deleted icon shows nothing rather than a broken image.
      onError={(e) => (e.currentTarget.style.display = "none")}
      className="inline-block h-[1em] w-[1em] rounded-[3px] object-contain align-[-0.125em]"
    />
  );
}

export const isTypedBody = (type: string | null | undefined) => type != null && type !== "document";

export function TypeGlyph({ type, small = false }: { type: string | null | undefined; small?: boolean }) {
  if (type == null || type === "document") return null;
  return (
    <span
      className="inline-flex shrink-0 align-[-0.14em] text-neutral-500 dark:text-neutral-400"
      role="img"
      aria-label={pageTypeLabel(type)}
      title={pageTypeLabel(type)}
    >
      <PageTypeIcon type={type} className={small ? "size-3" : "size-3.5"} />
    </span>
  );
}

export function RowGlyph({ row, fallback }: { row?: { icon: string | null; pageType?: string | null }; fallback?: ReactNode }) {
  const own = pageIcon(row?.icon);
  if (!isTypedBody(row?.pageType)) return own ?? fallback;
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5">
      {own}
      <TypeGlyph type={row?.pageType} small={!!own} />
    </span>
  );
}

export function RowTitle({ row }: { row: { title: string; icon: string | null; pageType?: string | null } }) {
  return (
    <>
      {(row.icon || isTypedBody(row.pageType)) && (
        <span className="mr-1">
          <RowGlyph row={row} />
        </span>
      )}
      {row.title || <span className="text-neutral-400">{pageTitle("")}</span>}
    </>
  );
}

/**
 * A page's icon in lists (sidebar, breadcrumb, search): its own icon, or a generic one by kind. A database looks like
 * any other page: no mark of its own.
 * `generic`: show the generic icon of a page without one (off in the breadcrumb, where such pages show no icon).
 */
export function PageGlyph({
  icon,
  kind,
  pageType,
  size = 14,
  generic = true,
  fallback,
}: {
  icon: string | null | undefined;
  kind: PageKind;
  pageType?: string | null;
  size?: number;
  generic?: boolean;
  /** What a page without an icon shows instead of the generic icon. */
  fallback?: ReactNode;
}) {
  if (isTypedBody(pageType)) return <RowGlyph row={{ icon: icon ?? null, pageType }} />;
  const own = pageIcon(icon);
  if (own || !generic) return <>{own}</>;
  if (fallback !== undefined) return <>{fallback}</>;
  if (kind === "row") return <Rows3 size={size} className="inline text-neutral-400" />;
  return <FileText size={size} className="inline text-neutral-400" />;
}
