import { useMemo } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import type { JSONContent } from "@tiptap/core";
import type { ClientPluginInfo } from "@nibloft/shared";
import type { ItemMarks } from "@nibloft/shared/link-kinds";
import { readOnly } from "./extensions";
import { usePlugins } from "../plugins/registry";
import type { EmbedProvider } from "../plugins/embeds";

interface Published {
  content: JSONContent;
  token: string;
  pageId: string;
  /** Embed providers of the addresses in it. */
  embeds?: EmbedProvider[];
  /** Keys and statuses of the items it links to. */
  items?: ItemMarks;
}

/** Read-only rendering of a page's published content (no connection to the collaboration server). */
export function PublicContent(props: Published) {
  const plugins = usePlugins();
  // Wait for the list, or show placeholders for the plugins' blocks on error.
  if (!plugins.data && !plugins.isError) return null;
  return <PublicEditor {...props} plugins={plugins.data ?? []} />;
}

function PublicEditor({ content, token, pageId, embeds, items, plugins }: Published & { plugins: ClientPluginInfo[] }) {
  const shown = useMemo(
    () => readOnly(content, { plugins, pageLink: { live: false, hrefFor: (id) => `/p/${token}/${id}`, items }, publicToken: token, pageId, embeds }),
    [content, token, pageId, embeds, items, plugins],
  );
  const editor = useEditor(
    {
      editable: false,
      ...shown,
      editorProps: { attributes: { class: "nibloft-content" } },
    },
    [shown],
  );
  return <EditorContent editor={editor} />;
}
