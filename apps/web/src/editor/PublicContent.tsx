import { useMemo } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import type { JSONContent } from "@tiptap/core";
import type { ClientPluginInfo } from "@nibloft/shared";
import { readOnlyExtensions } from "./extensions";
import { usePlugins } from "../plugins/registry";
import type { EmbedProvider } from "../plugins/embeds";

interface Published {
  content: JSONContent;
  token: string;
  pageId: string;
  /** Embed providers of the addresses in it. */
  embeds?: EmbedProvider[];
}

/** Read-only rendering of a page's published content (no connection to the collaboration server). */
export function PublicContent(props: Published) {
  const plugins = usePlugins();
  // Wait for the list, or show placeholders for the plugins' blocks on error.
  if (!plugins.data && !plugins.isError) return null;
  return <PublicEditor {...props} plugins={plugins.data ?? []} />;
}

function PublicEditor({ content, token, pageId, embeds, plugins }: Published & { plugins: ClientPluginInfo[] }) {
  const extensions = useMemo(
    () => readOnlyExtensions(content, { plugins, pageLink: { live: false, hrefFor: (id) => `/p/${token}/${id}` }, publicToken: token, pageId, embeds }),
    [content, token, pageId, embeds, plugins],
  );
  const editor = useEditor(
    {
      editable: false,
      content,
      extensions,
      editorProps: { attributes: { class: "nibloft-content" } },
    },
    [extensions],
  );
  return <EditorContent editor={editor} />;
}
