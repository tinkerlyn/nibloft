import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import type { ItemMarks } from "@nibloft/shared/link-kinds";
import { LinkedPage } from "./LinkedPage";

export function PageLinkView({ node, extension }: NodeViewProps) {
  const { source, items } = extension.options as { source?: string; items?: ItemMarks };
  return (
    <NodeViewWrapper as="span" contentEditable={false}>
      <LinkedPage pageId={node.attrs.pageId as string | null} title={node.attrs.title as string | null} source={source} items={items} />
    </NodeViewWrapper>
  );
}
