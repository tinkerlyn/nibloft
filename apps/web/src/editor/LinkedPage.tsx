import { t } from "@nibloft/shared";
import type { ItemMarks } from "@nibloft/shared/link-kinds";
import { Link } from "react-router-dom";
import { useLinkedPage } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { RowGlyph } from "../lib/icons";
import { statusMark } from "./pageLinks";

/**
 * A page that a text links to, by its id: its title, and the key and status of an item. Drawn within `.nibloft-content` or
 * `.nt-comment`. `source` is what the text belongs to (`useLinkedPage`); `title` and `items` come with an older version.
 */
export function LinkedPage({ pageId, source, title = null, items }: { pageId: string | null; source?: string; title?: string | null; items?: ItemMarks }) {
  // An older version comes with what its reader may see.
  const { page: known, loading } = useLinkedPage(pageId ?? "", source);
  const page = known !== undefined || source ? known : title === null ? null : { title, icon: null };
  if (!pageId || page === null) return <span className="page-link page-link-private">🔒 {t("page.notFound")}</span>;
  const item = known?.item ?? items?.[pageId];
  return (
    <Link to={`/page/${pageId}`} className="page-link" data-page-link={pageId} data-title={page?.title} data-print-wait={loading ? "" : undefined}>
      <RowGlyph row={page} fallback="📄" />{" "}
      {item && (
        <>
          <span className="page-link-key">{item.key}</span>{" "}
        </>
      )}
      {page ? pageTitle(page.title) : "…"}
      {item?.status && (
        <>
          {" "}
          <span className={statusMark(item.status)}>{item.status.name}</span>
        </>
      )}
    </Link>
  );
}
