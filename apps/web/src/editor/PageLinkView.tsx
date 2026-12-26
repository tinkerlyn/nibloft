import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { t } from "@nibloft/shared";
import { Link } from "react-router-dom";
import { useListedPage, usePage } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { RowGlyph } from "../lib/icons";

export function PageLinkView({ node }: NodeViewProps) {
  const pageId = node.attrs.pageId as string | null;
  // From the sidebar's lists; only a page in none of them (a row, one not shared) is asked for.
  const { page: listed, loading } = useListedPage(pageId ?? "");
  const detail = usePage(pageId ?? "", !listed && !loading);
  if (!pageId || (!listed && detail.isError)) {
    return (
      <NodeViewWrapper as="span" className="page-link page-link-private" contentEditable={false}>
        🔒 {t("page.notFound")}
      </NodeViewWrapper>
    );
  }
  const page = listed ?? detail.data;
  const title = page ? pageTitle(page.title) : pageTitle(String(node.attrs.title ?? ""));
  return (
    <NodeViewWrapper as="span" contentEditable={false}>
      <Link to={`/page/${pageId}`} className="page-link" data-page-link={pageId} data-title={page?.title ?? node.attrs.title}>
        <RowGlyph row={page} fallback="📄" /> {title}
      </Link>
    </NodeViewWrapper>
  );
}
