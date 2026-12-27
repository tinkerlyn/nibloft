import { Component, type ReactNode } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import type { PluginBlock } from "@nibloft/shared";
import { blockArriving, blockRenderer, capturePluginAccess, useAppPluginsVersion } from "./registry";
import { findEmbed, type EmbedProvider } from "./embeds";
import { authorizedPageWorkspace } from "../lib/offline-authorization";
import { t } from "@nibloft/shared";

export interface PluginNodeOptions {
  pluginId: string;
  pluginName: string;
  block: PluginBlock;
  /** The page being edited; null on public pages and in the history. */
  pageId: string | null;
  /** The page's space; null when it isn't known here, undefined on public pages, which have none to check. */
  workspaceId: string | null | undefined;
  pluginCanWrite?: () => boolean;
  /** On a public page: the embed providers its addresses need, sent with it. */
  published?: EmbedProvider[];
}

class Boundary extends Component<{ children: ReactNode; label: string }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  render() {
    return this.state.error ? (
      <Placeholder>
        {t("plugins.blockCrashed", { block: this.props.label, error: this.state.error })}
      </Placeholder>
    ) : (
      this.props.children
    );
  }
}

function Placeholder({ children }: { children: ReactNode }) {
  return (
    <div className="rounded border border-dashed border-neutral-300 px-3 py-2 text-sm text-neutral-500 dark:border-neutral-700">🧩 {children}</div>
  );
}

/** The space whose rules apply to a plugin block: see PluginNodeOptions. */
export const blockWorkspace = ({ pageId, workspaceId }: Pick<PluginNodeOptions, "pageId" | "workspaceId">) =>
  pageId ? (workspaceId ?? authorizedPageWorkspace(pageId) ?? null) : workspaceId;

function parse(data: unknown): Record<string, unknown> {
  try {
    const v = typeof data === "string" ? JSON.parse(data) : data;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** A block of a plugin in a page: drawn by the plugin's component, or a placeholder when the plugin is off. */
export function PluginBlockView({ node, extension, editor, updateAttributes }: NodeViewProps) {
  useAppPluginsVersion();
  const { pluginId, pluginName, block, pageId, pluginCanWrite, published } = extension.options as PluginNodeOptions;
  const workspace = blockWorkspace(extension.options as PluginNodeOptions);
  const Renderer = blockRenderer(pluginId, block.id, workspace, pageId ?? undefined);
  const current = capturePluginAccess(pluginId, workspace, pageId ?? undefined);
  return (
    <NodeViewWrapper className="plugin-block my-2" contentEditable={false} data-drag-handle="">
      {Renderer ? (
        <Boundary label={block.title}>
          <Renderer data={parse(node.attrs.data)} setData={(d) => {
            if (!editor.isDestroyed && editor.isEditable && current() && pluginCanWrite?.() !== false) updateAttributes({ data: JSON.stringify(d) });
          }} editable={editor.isEditable && current()} pageId={pageId} findEmbed={(url) => findEmbed(url, { workspaceId: workspace, pageId: pageId ?? undefined, published })} />
        </Boundary>
      ) : blockArriving(pluginId, workspace, pageId ?? undefined) ? (
        <div className="nt-skeleton py-2" role="status" aria-label={t("common.loading")}>
          <div className="nt-skeleton-bar h-4 w-full" />
        </div>
      ) : (
        <Placeholder>
          {t("plugins.blockDisabled", { block: block.title, plugin: pluginName })}
        </Placeholder>
      )}
    </NodeViewWrapper>
  );
}
