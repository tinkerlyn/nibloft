import { parseComment, tidyComment, writeComment, type CommentBlock, type CommentInline, type CommentText } from "./comment-format.js";
import { MENTION_ID } from "./comments.js";

/*
 * Between the text of a comment and the document of its editor, on the web and on the iPad: the nodes as JSON, as TipTap and
 * ProseMirror have them. A paragraph there is a line of the comment: an empty one stands for the empty line between two
 * paragraphs. A picture or a file is known in it by a key (files.ts of the web), which for one the comment has already is
 * its id.
 */

export interface CommentNode {
  type?: string;
  attrs?: Record<string, unknown>;
  content?: CommentNode[];
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  text?: string;
}

type Name = (userId: string) => string | undefined;
type FileId = (key: string) => string | undefined;
type Marks = NonNullable<CommentNode["marks"]>;

const MENTION = new RegExp(`<@(${MENTION_ID})>`);
const mention = (userId: string, name: Name, marks?: Marks): CommentNode => ({
  type: "userMention",
  attrs: { userId, name: name(userId) ?? "?" },
  ...(marks?.length && { marks }),
});
const line = (content: CommentNode[]): CommentNode => (content.length ? { type: "paragraph", content } : { type: "paragraph" });

/** The document of a comment. Without formatting, each of its lines as it stands. */
export function documentOf({ body, format }: CommentText, name: Name): CommentNode {
  const content = format === "markdown" ? nodesOf(parseComment(body), name) : body.split(/\r\n?|\n/).map((text) => plainLine(text, name));
  return { type: "doc", content: content.length ? content : [line([])] };
}

const plainLine = (text: string, name: Name) =>
  line(text.split(MENTION).flatMap((part, at) => (at % 2 ? [mention(part, name)] : part ? [{ type: "text", text: part }] : [])));

function nodesOf(blocks: CommentBlock[], name: Name): CommentNode[] {
  return blocks.flatMap((block, at): CommentNode[] => {
    if (block.type === "code")
      return [{ type: "codeBlock", attrs: { language: block.language }, content: block.text ? [{ type: "text", text: block.text }] : [] }];
    if (block.type === "quote") return [{ type: "blockquote", content: nodesOf(block.content, name) }];
    if (block.type === "list") {
      const content = block.items.map((item) => {
        const nodes = nodesOf(item, name);
        return { type: "listItem", content: nodes[0]?.type === "paragraph" ? nodes : [line([]), ...nodes] };
      });
      return [block.start === null ? { type: "bulletList", content } : { type: "orderedList", attrs: { start: block.start }, content }];
    }
    const lines: CommentNode[][] = [[]];
    for (const item of block.content) {
      if (item.type === "break") lines.push([]);
      else lines.at(-1)!.push(inlineOf(item, name));
    }
    return [...(blocks[at - 1]?.type === "paragraph" ? [line([])] : []), ...lines.map(line)];
  });
}

function inlineOf(item: Exclude<CommentInline, { type: "break" }>, name: Name): CommentNode {
  const marks: Marks = [
    ...("href" in item && item.href ? [{ type: "link", attrs: { href: item.href } }] : []),
    ...(item.bold ? [{ type: "bold" }] : []),
    ...(item.italic ? [{ type: "italic" }] : []),
    ...(item.type === "code" ? [{ type: "code" }] : []),
  ];
  if (item.type === "mention") return mention(item.userId, name, marks);
  if (item.type === "file") return { type: "commentFile", attrs: { key: item.fileId } };
  if (item.type === "page") return { type: "pageLink", attrs: { pageId: item.pageId }, ...(marks.length && { marks }) };
  return { type: "text", text: item.text, ...(marks.length && { marks }) };
}

/**
 * What is stored of what was written. Without anything but lines of text and people named in it, it is text as it stands
 * ("plain"), as all comments were before they had formatting: so one of those stays what it is until somebody uses some.
 * `fileId`: of the file with this key. One without an id is left out. `formatted`: also without any.
 */
export function commentOf(doc: CommentNode, fileId: FileId = (key) => key, formatted = false): CommentText {
  const lines = (doc.content ?? []).map((node) => (node.type === "paragraph" ? plainText(node.content ?? []) : null));
  if (!formatted && lines.every((text) => text !== null)) return { body: lines.join("\n").trim(), format: "plain" };
  return { body: writeComment(blocksOf(doc.content ?? [], fileId)), format: "markdown" };
}

/** Null for a line with formatting, or with text that would be read as somebody's name. */
function plainText(content: CommentNode[]): string | null {
  let text = "";
  for (const node of content) {
    if (node.marks?.length) return null;
    if (node.type === "hardBreak") text += "\n";
    else if (node.type === "userMention" && node.attrs?.userId) text += `<@${node.attrs.userId}>`;
    else if (node.type === "userMention") text += `@${node.attrs?.name ?? ""}`;
    else if (node.type !== "text" || MENTION.test(node.text ?? "")) return null;
    else text += node.text;
  }
  return text;
}

function blocksOf(nodes: CommentNode[], fileId: FileId): CommentBlock[] {
  const blocks: CommentBlock[] = [];
  let lines: CommentInline[] | null = null;
  for (const { type, content = [], attrs } of nodes) {
    if (type === "paragraph") {
      if (lines) lines.push({ type: "break" });
      else blocks.push({ type: "paragraph", content: (lines = []) });
      lines.push(...content.flatMap((node) => inlinesOf(node, fileId)));
      continue;
    }
    lines = null;
    if (type === "codeBlock") blocks.push({ type: "code", language: (attrs?.language as string | null) ?? null, text: content.map(({ text = "" }) => text).join("") });
    else if (type === "blockquote") blocks.push({ type: "quote", content: blocksOf(content, fileId) });
    else if (type === "bulletList" || type === "orderedList")
      blocks.push({
        type: "list",
        start: type === "orderedList" ? Number(attrs?.start ?? 1) : null,
        items: content.map((item) => blocksOf(item.content ?? [], fileId)),
      });
  }
  return tidyComment(blocks);
}

function inlinesOf(node: CommentNode, idOf: FileId): CommentInline[] {
  if (node.type === "hardBreak") return [{ type: "break" }];
  if (node.type === "commentFile") {
    const fileId = idOf(String(node.attrs?.key));
    return fileId ? [{ type: "file", fileId }] : [];
  }
  const has = (type: string) => node.marks?.find((mark) => mark.type === type);
  const marks = { ...(has("bold") && { bold: true as const }), ...(has("italic") && { italic: true as const }) };
  const href = has("link")?.attrs?.href as string | undefined;
  if (node.type === "pageLink" && node.attrs?.pageId) return [{ type: "page", pageId: node.attrs.pageId as string, ...marks }];
  if (node.type === "userMention" && node.attrs?.userId) return [{ type: "mention", userId: node.attrs.userId as string, ...marks }];
  // Somebody's group, or a link from an old copy: its words.
  const text = node.type === "text" ? (node.text ?? "") : node.type === "userMention" ? `@${node.attrs?.name ?? ""}` : String(node.attrs?.title ?? "");
  return text ? [{ type: has("code") ? "code" : "text", text, ...marks, ...(href && { href }) }] : [];
}
