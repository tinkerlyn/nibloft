import { useEffect, useState } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { useQueryClient } from "@tanstack/react-query";
import { t } from "@nibloft/shared";

/** How long the placeholder stays blank while the plugins are asked for: the block may come alive at once. */
const PATIENCE = 2000;

/** Stands for a block this editor has no code for (unknownBlocks.ts): the page keeps it as it is. */
export function UnknownBlockView({ node, extension }: NodeViewProps) {
  const qc = useQueryClient();
  const { live } = extension.options as { live: boolean };
  const name = live ? node.type.name : (node.attrs.name as string);
  const plugin = /^plugin_([a-z][a-z0-9_]{1,39}?)__/.exec(name)?.[1];
  const ask = live && !!plugin;
  const [asking, setAsking] = useState(ask);
  useEffect(() => {
    if (!ask) return;
    let shown = true;
    const answered = () => shown && setAsking(false);
    // Its plugin may have been installed since the list was read. With it, the editor is made again.
    void qc.refetchQueries({ queryKey: ["plugins"] }, { cancelRefetch: false }).then(answered);
    const timer = window.setTimeout(answered, PATIENCE);
    return () => {
      shown = false;
      window.clearTimeout(timer);
    };
  }, [ask, qc]);
  const inline = node.isInline;
  return (
    <NodeViewWrapper as={inline ? "span" : "div"} className={inline ? undefined : "my-2"} contentEditable={false} data-drag-handle="" data-unknown-shown={name}>
      <span
        className={`rounded border border-dashed border-neutral-300 text-sm text-neutral-500 dark:border-neutral-700 ${inline ? "px-1" : "block px-3 py-2"}`}
        aria-busy={asking || undefined}
      >
        🧩 {asking ? "" : plugin ? t("unknownBlock.plugin", { plugin }) : t("unknownBlock.newer")}
      </span>
    </NodeViewWrapper>
  );
}
