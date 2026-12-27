import type { ProseMirrorNode } from "./collab.js";

/** Levels of blocks a page takes, its text included (checkContent). */
export const MAX_CONTENT_DEPTH = 50;
/** Longest equation kept, as in the editor. */
export const MAX_LATEX = 10_000;

/** Told the beginning of each passage an import kept as plain text because a page can't hold it as it was. */
export type Simplified = (passage: string) => void;

/** Levels from a block that holds others to the text of the first paragraph in it. */
const LEVELS_INSIDE: Record<string, number> = {
  blockquote: 2, callout: 2, bulletList: 3, orderedList: 3, taskList: 3, details: 3, tabsBlock: 3, columns: 3, table: 4,
}; // prettier-ignore

const plainText = (n: ProseMirrorNode): string => n.text ?? (n.content ?? []).map(plainText).join(" ");
export const passageOf = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 80);

/**
 * Makes what an import read fit in a page: a block nested deeper than a page goes becomes lines of text, with the markers
 * of its lists and to-dos; an equation longer than the editor draws becomes code. Everything else stays as it is.
 */
export function fitContent(doc: ProseMirrorNode, simplified?: Simplified): ProseMirrorNode {
  const fit = (node: ProseMirrorNode, depth: number) => {
    if (!node.content) return;
    const content: ProseMirrorNode[] = [];
    for (const child of node.content) {
      const latex = child.type === "mathBlock" || child.type === "mathInline" ? String(child.attrs?.latex) : "";
      if (latex.length > MAX_LATEX) {
        const text = (value: string) => ({ type: "text", text: value });
        content.push(child.type === "mathBlock" ? { type: "codeBlock", attrs: { language: "latex" }, content: [text(latex)] } : text(`$${latex}$`));
        simplified?.(passageOf(latex));
      } else if (depth + 1 + (LEVELS_INSIDE[child.type] ?? 0) > MAX_CONTENT_DEPTH) {
        const from = content.length;
        lines(child, 0, content);
        simplified?.(
          passageOf(
            content
              .slice(from, from + 5)
              .map(plainText)
              .join(" "),
          ),
        );
      } else {
        fit(child, depth + 1);
        content.push(child);
      }
    }
    node.content = content;
  };
  fit(doc, 0);
  return doc;
}

/** The blocks inside a block, one after the other in `out`: its lists as lines starting with their markers. */
function lines(node: ProseMirrorNode, level: number, out: ProseMirrorNode[]) {
  const start = (text: string, content: ProseMirrorNode[] = []) => out.push({ type: "paragraph", content: [{ type: "text", text }, ...content] });
  const children = node.content ?? [];
  switch (node.type) {
    case "bulletList":
    case "orderedList":
    case "taskList":
      children.forEach((item, i) => {
        const marker =
          node.type === "taskList" ? (item.attrs?.checked ? "- [x]" : "- [ ]") : node.type === "orderedList" ? `${Number(node.attrs?.start ?? 1) + i}.` : "-";
        const [first, ...rest] = item.content ?? [];
        // The levels past the twentieth are written alike: a line never becomes mostly spaces.
        start(`${"  ".repeat(Math.min(level, 20))}${marker} `, first?.content);
        for (const block of rest) lines(block, level + 1, out);
      });
      break;
    case "detailsSummary":
      if (children.length) out.push({ type: "paragraph", content: children });
      break;
    case "tabsPanel":
    case "callout":
      if (node.attrs?.title || node.attrs?.emoji) start(String(node.attrs.title || node.attrs.emoji));
      for (const block of children) lines(block, level, out);
      break;
    default:
      // A paragraph, a heading, code, an image: as it is. Of any other block, what it holds.
      if (!children.length || node.type === "paragraph" || node.type === "heading" || node.type === "codeBlock") out.push(node);
      else for (const block of children) lines(block, level, out);
  }
}
