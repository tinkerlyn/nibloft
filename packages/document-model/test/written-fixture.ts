import * as Y from "yjs";
import { DOCUMENT_FIELD, type Block, type BlockRef, type EditIntent, type UnitRange } from "../src/index";

/** Random walks for what an edit wrote (`writtenBy`): their numbers, the units of a document and the edits to pick from. */

export type Pick = (below: number) => number;
export function random(seed: number): Pick {
  let state = Math.imul(seed, 0x9e3779b1);
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) % below;
  };
}

export const idOf = (client: number, clock: number) => `${client}:${clock}`;
/** Every ID a range names, in order. */
export const idsOf = ({ client, clock, len }: UnitRange) => Array.from({ length: len }, (_, k) => idOf(client, clock + k));

const INLINE = new Set(["hardBreak", "mathInline", "dateMention"]);
/** How a line break is shown: a hard break, and the newline character that stands for one in code. */
export const LINE_BREAK = "<hardBreak>";
/**
 * The units of a document in document order, by ID, each with what it shows; with `all`, the deleted ones too. With
 * `breaks`, a space shows a line break: the title of a toggle has one in its place, and the walks type no space.
 */
export function units(doc: Y.Doc, all = false, breaks = false): Map<string, string> {
  const found = new Map<string, string>();
  const visit = (type: { _start: Y.Item | null }) => {
    for (let item = type._start; item; item = item.right) {
      if (item.deleted && !all) continue;
      const { client, clock } = item.id;
      if (item.content instanceof Y.ContentString)
        for (const [k, shown] of item.content.str.split("").entries())
          found.set(idOf(client, clock + k), shown === "\n" || (breaks && shown === " ") ? LINE_BREAK : shown);
      else if (item.content instanceof Y.ContentType) {
        const node = item.content.type;
        if (node instanceof Y.XmlElement && INLINE.has(node.nodeName)) found.set(idOf(client, clock), `<${node.nodeName}>`);
        else visit(node);
      }
    }
  };
  visit(doc.getXmlFragment(DOCUMENT_FIELD));
  return found;
}

export type TextBlock = Extract<Block, { kind: "text-block" }>;
/** Every block of a projection, in document order. */
export function flat(blocks: readonly Block[]): Block[] {
  return blocks.flatMap((block) => [block, ...(block.kind === "block" ? flat(block.children) : [])]);
}
export const isText = (block: Block): block is TextBlock => block.kind === "text-block";
/** What Enter types in a block of code, from which offset, and how much it takes away; undefined elsewhere, where it cuts the block. */
export function enterInCode(block: TextBlock, offset: number) {
  if (block.name !== "codeBlock") return undefined;
  const leaves =
    offset === block.length &&
    block.inline
      .map((part) => (part.kind === "text" ? part.text : ""))
      .join("")
      .endsWith("\n\n");
  return leaves ? { offset: offset - 2, length: 2, typed: "" } : { offset, length: 0, typed: LINE_BREAK };
}
/**
 * What else a random walk has: callouts or toggles in place of quotes, code among the lines, blocks that move past others, or
 * a type, a list, a quote, a callout or a depth for several lines at once, with code and toggles among them.
 */
export type Extra = "callouts" | "code" | "moves" | "toggles" | "formats";
export const FORMATS = ["paragraph", "heading", "bulletList", "orderedList", "taskList", "blockquote", "callout", "indent", "outdent"] as const;
export const range = (block: BlockRef, from: number, to = from) => ({ from: { block, offset: from }, to: { block, offset: to } });

const LISTS = new Set(["bulletList", "orderedList", "taskList"]);
/** The block Backspace joins one with that stands right after a list: the last one of the last item of the innermost list. */
export function joinedInList(blocks: readonly Block[], ref: BlockRef): Block | undefined {
  const at = blocks.findIndex((block) => block.ref === ref);
  if (at < 0) return blocks.flatMap((block) => (block.kind === "block" ? (joinedInList(block.children, ref) ?? []) : []))[0];
  let children: readonly Block[] = [];
  for (
    let list: Block | undefined = blocks[at - 1];
    list?.kind === "block" && LISTS.has(list.name);
    list = [...children].reverse().find(({ name }) => LISTS.has(name))
  ) {
    const item = list.children.at(-1);
    children = item?.kind === "block" ? item.children : [];
  }
  return children.at(-1);
}

/** What a move swaps, in the order it stands in before the edit, by the innermost list or page that holds both its ends. */
export function swappedIn(blocks: readonly Block[], { block, to = block, direction }: Extract<EditIntent, { type: "moveBlock" }>) {
  const lists = flat(blocks).flatMap((entry) => (entry.kind === "block" && LISTS.has(entry.name) ? [entry.children] : []));
  const placeIn = (siblings: readonly Block[], ref: BlockRef) => siblings.findIndex((sibling) => flat([sibling]).some((inside) => inside.ref === ref));
  const siblings = [blocks, ...lists].filter((list) => placeIn(list, block) >= 0 && placeIn(list, to) >= 0).at(-1)!;
  const [start, end] = [placeIn(siblings, block), placeIn(siblings, to) + 1];
  if (direction === "up") return start ? { upper: siblings.slice(start - 1, start), lower: siblings.slice(start, end) } : undefined;
  return end < siblings.length ? { upper: siblings.slice(start, end), lower: siblings.slice(end, end + 1) } : undefined;
}

/** A random edit of a document's blocks, and what it types. */
export function anyEdit(
  blocks: readonly Block[],
  r: Pick,
  token: (size: number) => string,
  extra?: Extra,
): { intent: EditIntent; typed: string } | "undo" | "redo" | undefined {
  const all = flat(blocks);
  const texts = all.filter(isText);
  const block = texts[r(texts.length || 1)];
  if (!block) return undefined;
  const at = r(block.length + 1);
  const to = Math.min(block.length, at + r(4));
  const next = texts[texts.indexOf(block) + 1] ?? block;
  const items = all.filter((entry) => entry.kind === "block" && (entry.name === "listItem" || entry.name === "taskItem"));
  const item = items[r(items.length || 1)]?.ref ?? block.ref;
  const { ref } = block;
  const typed = token(1 + r(3));
  const moving = (intent: EditIntent) => ({ intent, typed: "" });
  if (extra === "code" && !r(5)) return moving(r(5) ? { type: "setBlockType", block: ref, blockType: "codeBlock" } : { type: "exitCode", block: ref });
  if (extra === "callouts" && !r(5)) return moving({ type: r(2) ? "wrapInCallout" : "liftFromCallout", block: ref });
  if (extra === "toggles" && !r(5)) {
    const titles = texts.filter(({ name }) => name === "detailsSummary");
    return moving(titles.length && r(2) ? { type: "unwrapToggle", block: titles[r(titles.length)]!.ref } : { type: "wrapInToggle", block: ref });
  }
  /** The toggles that are open, which some keys go by. */
  const open = extra === "toggles" ? { open: all.filter(({ name }) => name === "details" && r(2)).map((toggle) => toggle.ref) } : {};
  if (extra === "moves" && !r(5)) return moving({ type: "moveBlock", block: ref, ...(r(3) ? {} : { to: next.ref }), direction: r(2) ? "up" : "down" });
  if (extra === "formats" && !r(3)) {
    const format = FORMATS[r(FORMATS.length)]!;
    // Lines of one list have others close by.
    const last = texts[Math.min(texts.length - 1, texts.indexOf(block) + 1 + r(format === "indent" || format === "outdent" ? 1 : 4))]!;
    const over = { from: { block: ref, offset: at }, to: { block: last.ref, offset: r(last.length + 1) } };
    return moving({ type: "formatBlocks", range: over, ...(format === "heading" ? { format, level: 2 } : { format }) });
  }
  switch (r(20)) {
    case 0:
    case 1:
    case 2:
      return { intent: { type: "replaceText", range: range(ref, at), text: typed }, typed };
    case 3:
      return { intent: { type: "replaceText", range: range(ref, at, to), text: typed }, typed };
    case 4:
      return moving({ type: "replaceText", range: range(ref, at, to), text: "" });
    case 5:
    case 6:
      return { intent: { type: "splitBlock", block: ref, offset: at, ...open }, typed: enterInCode(block, at)?.typed ?? "" };
    case 7:
      return { intent: { type: "insertHardBreak", block: ref, offset: at }, typed: LINE_BREAK };
    case 8:
    case 9:
      return moving({ type: "backspaceAtBlockStart", block: ref, ...open });
    case 10:
      return moving({ type: "joinBlocks", block: ref, next: next.ref });
    case 11:
      return moving({ type: "setBlockType", block: ref, blockType: r(2) ? "heading" : "paragraph" });
    case 12:
      return moving({ type: "convertToList", block: ref, listType: (["bulletList", "orderedList", "taskList"] as const)[r(3)]! });
    case 13: {
      // Over up to three lines, by what is there already: another draw would change the walk of every seed.
      const last = texts[texts.indexOf(block) + typed.length - 1] ?? block;
      return moving({
        type: "toggleMark",
        range: { from: { block: ref, offset: at }, to: { block: last.ref, offset: last === block ? to : Math.min(last.length, to) } },
        mark: "bold",
      });
    }
    case 14:
      return moving({ type: "insertBlock", blockType: r(2) ? "paragraph" : "horizontalRule" });
    case 15:
      return moving({ type: "deleteBlock", block: all[r(all.length)]!.ref });
    case 16:
      return moving({ type: r(2) ? "indentListItem" : "outdentListItem", block: item });
    case 17:
    case 18:
      return "undo";
    default:
      return "redo";
  }
}
