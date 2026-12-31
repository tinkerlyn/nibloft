import { COMMENT_FORMATS, COMMENT_MAX, COMMENT_REACTIONS, type CommentInfo, type CommentThread } from "@nibloft/shared";
import { z } from "zod";
import { id, json, read, write, type ToolKit } from "./mcp-kit.js";

/**
 * The tools for comments. They call the routes of the API (routes/comments.ts) like all others, so an agent is given the
 * comments that its person is given, on the pages its token reaches, and nothing here decides about it.
 */

interface CommentKit extends ToolKit {
  baseUrl: string;
  /** The id of a page, or of the item that a key names. */
  pageOf: (page: string, databaseId?: string) => Promise<string>;
}

const thePage = {
  pageId: z.string().min(1).describe("The page's id, or an item's key such as WEB-12."),
  databaseId: z.string().min(1).optional().describe("With a key that two databases use: the database of the item."),
};
const theText = {
  text: z
    .string()
    .min(1)
    .max(COMMENT_MAX)
    .describe(
      "The comment. **bold**, *italic*, `code`, [words](address), lists, > quotes and ``` blocks of code are formatting, and nothing else is. " +
        "<@id> mentions a person, who is told of it (ids from list_people). A link to a page of this server shows the page's own title.",
    ),
  format: z.enum(COMMENT_FORMATS).optional().describe('"plain": the text is shown as it stands, without formatting. "markdown" if not given.'),
};

const pathOf = async ({ pageOf }: CommentKit, page: string, databaseId?: string) => `/pages/${encodeURIComponent(await pageOf(page, databaseId))}/comments`;

const oneComment = (baseUrl: string, { id, authorId, authorName, createdAt, editedAt, format, body, files, reactions }: CommentInfo) => ({
  id,
  author: { id: authorId, name: authorName },
  createdAt,
  ...(editedAt && { editedAt }),
  format,
  text: body,
  ...(files.length && { files: files.map((file) => ({ name: file.filename, type: file.mimeType, size: file.size, url: `${baseUrl}${file.url}` })) }),
  ...(reactions.length && { reactions: Object.fromEntries(reactions.map(({ sign, people }) => [COMMENT_REACTIONS[sign], people.map(({ name }) => name)])) }),
});

export function commentReadTools(kit: CommentKit) {
  kit.tool(
    "read_comments",
    {
      title: "Read the comments of a page",
      description:
        "The threads of comments on a page or a database row, open ones first, each with its comments in order: author, date, text and the names of its files. " +
        "about is the passage a thread is about; without it, the thread is about the whole page. In a text, <@id> is a mention of a person (see list_people), " +
        "[@](/page/<id>) a link to a page, and ![@](/api/comments/files/<id>) the place of one of its files.",
      inputSchema: { ...thePage, openOnly: z.boolean().optional().describe("true: without the threads that are resolved.") },
      annotations: read,
    },
    async ({ pageId, databaseId, openOnly }) => {
      const { threads } = await kit.call<{ threads: CommentThread[] }>("GET", await pathOf(kit, pageId, databaseId));
      return json(
        threads
          .filter(({ resolvedAt }) => !openOnly || !resolvedAt)
          .map(({ id, quote, resolvedAt, resolvedByName, comments }) => ({
            threadId: id,
            ...(quote && { about: quote }),
            ...(resolvedAt && { resolved: { at: resolvedAt, by: resolvedByName } }),
            comments: comments.map((comment) => oneComment(kit.baseUrl, comment)),
          })),
      );
    },
  );
}

export function commentWriteTools(kit: CommentKit) {
  const { tool, call } = kit;
  const say = async (url: string, { text, format = "markdown" }: { text: string; format?: CommentInfo["format"] }) => {
    const { thread } = await call<{ thread: CommentThread }>("POST", url, { body: text, format });
    return json({ threadId: thread.id, comment: oneComment(kit.baseUrl, thread.comments.at(-1)!) });
  };

  tool(
    "add_comment",
    {
      title: "Comment on a page",
      description: "Starts a new thread of comments on a page or a database row as a whole. To answer a comment, use reply_to_comment.",
      inputSchema: { ...thePage, ...theText },
      annotations: write,
    },
    async ({ pageId, databaseId, ...text }) => say(await pathOf(kit, pageId, databaseId), text),
  );

  tool(
    "reply_to_comment",
    {
      title: "Answer a comment",
      description: "Adds a comment to a thread (see read_comments). Answering a resolved thread opens it again.",
      inputSchema: { threadId: id("thread"), ...theText },
      annotations: write,
    },
    ({ threadId, ...text }) => say(`/comments/threads/${encodeURIComponent(threadId)}/replies`, text),
  );

  tool(
    "resolve_comment",
    {
      title: "Resolve or reopen a thread",
      description: "Marks a thread of comments as resolved, or opens it again with resolved: false.",
      inputSchema: { threadId: id("thread"), resolved: z.boolean().optional().describe("true if not given.") },
      annotations: { ...write, idempotentHint: true },
    },
    async ({ threadId, resolved = true }) => {
      await call("POST", `/comments/threads/${encodeURIComponent(threadId)}/resolve`, { resolved });
      return json({ threadId, resolved });
    },
  );
}
