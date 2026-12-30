import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { t } from "@nibloft/shared";
import type { ItemMarks } from "@nibloft/shared/link-kinds";
import { Link } from "react-router-dom";
import { useLinkedPage } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { RowGlyph } from "../lib/icons";
import { statusMark } from "./pageLinks";

export function PageLinkView({ node, extension }: NodeViewProps) {
  const pageId = node.attrs.pageId as string | null;
  const { source, items } = extension.options as { source?: string; items?: ItemMarks };
  const title = node.attrs.title as string | null;
  // An older version comes with what its reader may see.
  const known = useLinkedPage(pageId ?? "", source);
  const page = known !== undefined || source ? known : title === null ? null : { title, icon: null };
  if (!pageId || page === null) {
    return (
      <NodeViewWrapper as="span" className="page-link page-link-private" contentEditable={false}>
        🔒 {t("page.notFound")}
      </NodeViewWrapper>
    );
  }
  const item = known?.item ?? items?.[pageId];
  return (
    <NodeViewWrapper as="span" contentEditable={false}>
      <Link to={`/page/${pageId}`} className="page-link" data-page-link={pageId} data-title={page?.title}>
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
    </NodeViewWrapper>
  );
}
