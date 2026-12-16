import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { t } from "@nibloft/shared";
import { Link } from "react-router-dom";
import { usePage } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { RowGlyph } from "../lib/icons";

export function PageLinkView({ node }: NodeViewProps) {
  const pageId = node.attrs.pageId as string | null;
  const page = usePage(pageId ?? "");
  if (!pageId || page.isError) {
    return (
      <NodeViewWrapper as="span" className="page-link page-link-private" contentEditable={false}>
        🔒 {t("page.notFound")}
      </NodeViewWrapper>
    );
  }
  const title = page.data ? pageTitle(page.data.title) : pageTitle(String(node.attrs.title ?? ""));
  return (
    <NodeViewWrapper as="span" contentEditable={false}>
      <Link to={`/page/${pageId}`} className="page-link" data-page-link={pageId} data-title={page.data?.title ?? node.attrs.title}>
        <RowGlyph row={page.data} fallback="📄" /> {title}
      </Link>
    </NodeViewWrapper>
  );
}
