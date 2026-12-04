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

/**
 * A page's icon in lists (sidebar, breadcrumb, search): its own icon, or a generic one by kind. A database looks like
 * any other page: no mark of its own.
 * `generic`: show the generic icon of a page without one (off in the breadcrumb, where such pages show no icon).
 */
export function PageGlyph({
  icon,
  kind,
  size = 14,
  generic = true,
  fallback,
}: {
  icon: string | null | undefined;
  kind: PageKind;
  size?: number;
  generic?: boolean;
  /** What a page without an icon shows instead of the generic icon. */
  fallback?: ReactNode;
}) {
  const own = pageIcon(icon);
  if (own || !generic) return <>{own}</>;
  if (fallback !== undefined) return <>{fallback}</>;
  if (kind === "row") return <Rows3 size={size} className="inline text-neutral-400" />;
  return <FileText size={size} className="inline text-neutral-400" />;
}
