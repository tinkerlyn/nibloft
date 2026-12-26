import { EditorContent, useEditor } from "@tiptap/react";
import type { JSONContent } from "@tiptap/core";
import type { ClientPluginInfo } from "@nibloft/shared";
import { baseExtensions } from "./extensions";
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
  // Unknown plugin blocks would make the content invalid: wait for the list (or show it without them on error).
  if (!plugins.data && !plugins.isError) return null;
  return <PublicEditor {...props} plugins={plugins.data ?? []} />;
}

function PublicEditor({ content, token, pageId, embeds, plugins }: Published & { plugins: ClientPluginInfo[] }) {
  const editor = useEditor(
    {
      editable: false,
      content,
      extensions: baseExtensions({
        collaborative: false,
        plugins,
        pageLink: { live: false, hrefFor: (id) => `/p/${token}/${id}` },
        publicToken: token,
        pageId,
        embeds,
      }),
      editorProps: { attributes: { class: "nibloft-content" } },
    },
    [content, token, pageId, embeds, plugins],
  );
  return <EditorContent editor={editor} />;
}
