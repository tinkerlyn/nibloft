import { commentHref, commentPageId, isCommentPageId, type CommentNode, type CopiedNodes } from "../../reuse/comments";
import { readHtml } from "../../reuse/document";

/**
 * What a Nibloft editor copied, as far as a comment can hold it. Any app can write to a pasteboard, so nothing on it is
 * trusted: each node is made anew here from what a comment knows, a page is one of this server or its words, and of a block
 * that a comment does not have its lines go in.
 */

type Raw = { type?: unknown; attrs?: unknown; content?: unknown; marks?: unknown; text?: unknown };
const DEPTH = 64;
const NODES = 5_000;

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const list = (value: unknown): Raw[] => (Array.isArray(value) ? value.map((entry) => record(entry)) : []);
const words = (value: unknown) => (typeof value === "string" ? value.replaceAll("\uFFFC", "") : "");

/** `form`: what this app or the web's editor put on the pasteboard beside the text. */
export function pastedNodes(form: { fragment?: string; html?: string }, issuer: string): CopiedNodes | undefined {
  let raw: unknown;
  try {
    raw = form.fragment ? JSON.parse(form.fragment) : form.html ? readHtml(form.html) : undefined;
  } catch {
    return undefined;
  }
  const { content, openStart, openEnd } = record(raw);
  if (!Array.isArray(content) || !content.length) return undefined;
  const origin = new URL(issuer).origin;
  let left = NODES;
  /** Whether everything stands as deep as it did, so that it can be cut open where it was. */
  let exact = true;

  const inline = (nodes: Raw[]): CommentNode[] =>
    nodes.flatMap((node): CommentNode[] => {
      if (left-- < 0) throw new RangeError();
      const attrs = record(node.attrs);
      const marks = list(node.marks).flatMap((mark): NonNullable<CommentNode["marks"]> => {
        const href = mark.type === "link" ? commentHref(record(mark.attrs).href) : null;
        return href ? [{ type: "link", attrs: { href } }] : mark.type === "bold" || mark.type === "italic" || mark.type === "code" ? [{ type: mark.type }] : [];
      });
      const text = (value: string, more = marks): CommentNode[] => (value ? [{ type: "text", text: value, ...(more.length && { marks: more }) }] : []);
      const formatted = marks.filter(({ type }) => type !== "link");
      switch (node.type) {
        case "text":
          return text(words(node.text));
        case "hardBreak":
          return [{ type: "hardBreak" }];
        case "userMention":
          if (typeof attrs.userId === "string" && /^[A-Za-z0-9-]{1,64}$/.test(attrs.userId))
            return [{ type: "userMention", attrs: { userId: attrs.userId, name: words(attrs.name) }, marks: formatted }];
          return text(attrs.name ? `@${words(attrs.name)}` : "");
        case "pageLink": {
          const pageId = typeof attrs.href === "string" ? commentPageId(attrs.href, origin) : null;
          return pageId && isCommentPageId(pageId) ? [{ type: "pageLink", attrs: { pageId }, marks: formatted }] : text(words(attrs.title));
        }
        case "linkChip": {
          const href = commentHref(attrs.href);
          return text(words(attrs.title) || (href ?? ""), href ? [{ type: "link", attrs: { href } }] : []);
        }
        case "dateMention":
          return text(words(attrs.date).replace("T", " "));
        case "mathInline":
          return text(words(attrs.latex));
        default:
          return inline(list(node.content));
      }
    });

  const blocks = (nodes: Raw[], depth: number): CommentNode[] => {
    if (depth > DEPTH) throw new RangeError();
    return nodes.flatMap((node): CommentNode[] => {
      if (left-- < 0) throw new RangeError();
      const attrs = record(node.attrs);
      const inside = () => blocks(list(node.content), depth + 1);
      switch (node.type) {
        case "paragraph":
        case "heading":
          return [{ type: "paragraph", content: inline(list(node.content)) }];
        case "codeBlock": {
          const text = list(node.content)
            .map((part) => words(part.text))
            .join("");
          return [
            {
              type: "codeBlock",
              attrs: { language: typeof attrs.language === "string" ? attrs.language : null },
              content: text ? [{ type: "text", text }] : [],
            },
          ];
        }
        case "blockquote": {
          const content = inside();
          return content.length ? [{ type: "blockquote", content }] : [];
        }
        case "bulletList":
        case "orderedList":
        case "taskList": {
          const content = list(node.content).map((entry): CommentNode => {
            const lines = blocks(list(entry.content), depth + 2);
            return { type: "listItem", content: lines[0]?.type === "paragraph" ? lines : [{ type: "paragraph" }, ...lines] };
          });
          const start = Number.isSafeInteger(attrs.start) ? attrs.start : 1;
          return content.length ? [node.type === "orderedList" ? { type: "orderedList", attrs: { start }, content } : { type: "bulletList", content }] : [];
        }
        case "detailsSummary":
          exact = false;
          return [{ type: "paragraph", content: inline(list(node.content)) }];
        default:
          exact = false;
          return inside();
      }
    });
  };

  try {
    const nodes = blocks(list(content), 0);
    if (!nodes.length) return undefined;
    const deep = (value: unknown, edge: CommentNode) => (exact && typeof value === "number" && value >= 0 ? value : edge.type === "paragraph" && value ? 1 : 0);
    return { content: nodes, openStart: deep(openStart, nodes[0]!), openEnd: deep(openEnd, nodes.at(-1)!) };
  } catch {
    return undefined;
  }
}
