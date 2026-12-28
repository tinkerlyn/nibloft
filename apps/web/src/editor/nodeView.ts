import { createElement, type ComponentType } from "react";
import { ReactNodeViewRenderer as render, useEditorState, type NodeViewProps, type ReactNodeViewRendererOptions } from "@tiptap/react";

/**
 * Tiptap's, for blocks that offer their controls only while `editor.isEditable`: they are drawn again when that changes,
 * since an open page can be locked and unlocked. Also when only the option does: a synced block takes typing in a page
 * that takes none for what it holds (SyncedBlockView). Tiptap itself only draws a block again when its content changes.
 */
export function ReactNodeViewRenderer(view: ComponentType<NodeViewProps>, options?: Partial<ReactNodeViewRendererOptions>) {
  return render(function NodeView(props: NodeViewProps) {
    useEditorState({ editor: props.editor, selector: ({ editor }) => [editor.isEditable, editor.options.editable] });
    return createElement(view, props);
  }, options);
}
