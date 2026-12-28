import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { t } from "@nibloft/shared";
import { Link } from "react-router-dom";
import { useLinkedPage } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { RowGlyph } from "../lib/icons";

export function PageLinkView({ node, extension }: NodeViewProps) {
  const pageId = node.attrs.pageId as string | null;
  const { source } = extension.options as { source?: string };
  const title = node.attrs.title as string | null;
  // An older version comes with the titles its reader may see.
  const known = useLinkedPage(pageId ?? "", source);
  const page = known !== undefined || source ? known : title === null ? null : { title, icon: null };
  if (!pageId || page === null) {
    return (
      <NodeViewWrapper as="span" className="page-link page-link-private" contentEditable={false}>
        🔒 {t("page.notFound")}
      </NodeViewWrapper>
    );
  }
  return (
    <NodeViewWrapper as="span" contentEditable={false}>
      <Link to={`/page/${pageId}`} className="page-link" data-page-link={pageId} data-title={page?.title}>
        <RowGlyph row={page} fallback="📄" /> {page ? pageTitle(page.title) : "…"}
      </Link>
    </NodeViewWrapper>
  );
}
