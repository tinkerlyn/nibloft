import type { QueryClient } from "@tanstack/react-query";
import { t, type CommentInfo, type CommentThread, type PageDetail } from "@nibloft/shared";
import {
  HIDDEN_PAGE,
  pagesLinkedIn,
  parseComment,
  writeComment,
  type CommentBlock,
  type CommentInline,
  type CommentText,
} from "@nibloft/shared/comment-format";
import { toast } from "../components/Toasts";
import { api } from "../lib/api";
import { linkBack, linkWords, markdownLink } from "../lib/itemFrom";
import { openNewItem } from "../lib/newItem";
import { keys } from "../lib/queries";

type Words = (id: string) => string | undefined;

/**
 * A comment as the description of an item, in Markdown: people by their names, links to pages as links that are stored by id
 * again, and without its pictures and files, which belong to the comment.
 */
export function commentDescription({ body, format }: CommentText, person: Words, page: Words): string {
  if (format === "plain") return body.replace(/<@([A-Za-z0-9-]+)>/g, (_, id: string) => `@${person(id) ?? "?"}`).trim();
  const links = new Map<string, string>();
  const inline = (item: CommentInline): CommentInline[] => {
    if (item.type === "file") return [];
    if (item.type === "mention") return [{ type: "text", text: `@${person(item.userId) ?? "?"}`, bold: item.bold, italic: item.italic }];
    if (item.type !== "page") return [item];
    const words = page(item.pageId);
    if (words === undefined) return [{ type: "text", text: HIDDEN_PAGE }];
    links.set(`[@](/page/${item.pageId})`, markdownLink(item.pageId, words));
    return [item];
  };
  const blocks = (list: CommentBlock[]): CommentBlock[] =>
    list.map((block) => {
      if (block.type === "paragraph") return { ...block, content: block.content.flatMap(inline) };
      if (block.type === "quote") return { ...block, content: blocks(block.content) };
      if (block.type === "list") return { ...block, items: block.items.map(blocks) };
      return block;
    });
  const written = writeComment(blocks(parseComment(body)));
  // The words of a link are put in after: `writeComment` never writes any.
  return [...links].reduce((text, [sign, link]) => text.split(sign).join(link), written);
}

interface Source {
  qc: QueryClient;
  pageId: string;
  threadId: string;
  comment: CommentInfo;
  person: Words;
  /** Puts the thread that a reply gives back in the panel's list. */
  update: (call: () => Promise<{ thread: CommentThread }>) => Promise<unknown>;
}

/** "Create item from this" on a comment: its text is the description, and a reply links the item once it is there. */
export async function itemFromComment({ qc, pageId, threadId, comment, person, update }: Source) {
  const linked = pagesLinkedIn({ body: comment.body, format: comment.format ?? "plain" });
  const page = await linkWords(`/pages/${pageId}/comments/links`, linked);
  openNewItem({
    text: commentDescription(comment, person, page),
    workspaceId: qc.getQueryData<PageDetail>(keys.page(pageId))?.workspaceId,
    onCreated: async (item) => {
      void linkBack(qc, item.id, pageId);
      try {
        // A link by id alone: whoever can't read the item learns nothing of it.
        await update(() =>
          api<{ thread: CommentThread }>(`/comments/threads/${threadId}/replies`, {
            method: "POST",
            body: { body: `[@](/page/${item.id})`, format: "markdown" },
          }),
        );
      } catch {
        toast({ text: t("newItem.notLinkedComment") });
      }
    },
  });
}
