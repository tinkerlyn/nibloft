import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import { contentFor, isCode } from "./code";
import { allows, caret, type EditIntent, type Placement, type Plan, type ReadBlock } from "./edits";
import { attributesReason, offsetIsValid, type BlockRef, type Entry, type Inspection } from "./projection";
import { unknownIn, type Refusal } from "./ranges";
import { documentSchema as schema } from "./schema";
import { COPY_LIMIT, copyWeight } from "./weight";
import { newElement } from "./wire";

/**
 * Toggles: a title, which is text with marks and nothing else, and the blocks it holds. Whether one is open is no part
 * of the page: where a key does something else for an open one, the edit names the toggles that are (`open`). The keys
 * are the web's. A page never gets a title that a browser would not take: it deletes such a toggle for everyone.
 */
export type ToggleEdit =
  /** Makes a toggle of a line of text: the line is its title, and it holds an empty line. With `level`, the title is a heading. */
  | { type: "wrapInToggle"; block: BlockRef; level?: 1 | 2 | 3 }
  /** Makes a line of text of a toggle's title, with what the toggle held after it. */
  | { type: "unwrapToggle"; block: BlockRef };

type Element = Y.XmlElement;

export const isTitle = ({ view }: Entry) => view.kind === "text-block" && view.name === "detailsSummary";
const isLine = (entry: Entry) => entry.view.kind === "text-block" && !isTitle(entry) && !isCode(entry);
const isEmpty = ({ view, clean }: Entry) => view.kind === "text-block" && !view.length && !!clean;
const emptyLine = () => newElement(schema.nodes.paragraph.create());
const placed = (y: Element): Placement => ({ ...caret(y), editedBlocks: [y] });

/** What an edit at a toggle does; undefined where the toggle makes no difference to it. */
export function planToggle(
  fragment: Y.XmlFragment,
  inspection: Inspection,
  entry: Entry,
  intent: EditIntent,
  read: ReadBlock,
  trailingParagraph: boolean,
): Plan | Refusal | undefined {
  const holder = inspection.parents.get(entry.parent);
  /** As on the web, a page body ends with a paragraph. `last`: the name of what ends up in the place of `target`. */
  const padding = (target: Entry, last: string) => {
    const end = inspection.roots.at(-1);
    return trailingParagraph && (target === end ? last : end?.view.name) !== "paragraph" ? [new Y.XmlElement("paragraph")] : [];
  };
  switch (intent.type) {
    case "wrapInToggle": {
      const toggle = toggleOf(entry, intent.level);
      if (typeof toggle === "string") return toggle;
      if (!allows(inspection, entry, 1, toggle)) return "unsupported-structure";
      const y = newElement(toggle);
      const pad = padding(entry, "details");
      return () => {
        entry.parent.delete(entry.index, 1);
        entry.parent.insert(entry.index, [y]);
        if (pad.length) fragment.insert(fragment.length, pad);
        return caret(y.get(0) as Element, toggle.firstChild!.content.size);
      };
    }
    case "unwrapToggle":
    case "backspaceAtBlockStart": {
      if (isTitle(entry)) {
        const toggle = holder!;
        const blocks = heldBy(toggle, intent.type === "unwrapToggle");
        if (!Array.isArray(blocks)) return blocks;
        read(toggle);
        const lines = blocks.map(newElement);
        const pad = padding(toggle, blocks.at(-1)!.type.name);
        return () => {
          toggle.parent.delete(toggle.index, 1);
          toggle.parent.insert(toggle.index, lines);
          if (pad.length) fragment.insert(fragment.length, pad);
          return placed(lines[0]);
        };
      }
      if (intent.type === "unwrapToggle" || !isLine(entry) || !isEmpty(entry)) return undefined;
      // An empty line goes and the caret with it to the text before: a line with text is not joined to a toggle.
      const siblings = holder?.children ?? inspection.roots;
      const above = siblings[entry.index - 1];
      let into: Entry | undefined;
      if (holder?.view.name === "detailsContent" && !above) into = siblings.length > 1 ? inspection.parents.get(holder.parent)!.children[0] : undefined;
      else if (above?.view.kind === "block" && above.view.name === "details") into = lastShown(above, intent.open ?? []);
      if (into?.view.kind !== "text-block") return undefined;
      read(into);
      const place = caret(into.y as Element, into.view.length);
      const stays = trailingParagraph && entry === inspection.roots.at(-1) && entry.view.name === "paragraph";
      return () => {
        if (!stays) entry.parent.delete(entry.index, 1);
        return place;
      };
    }
    case "splitBlock": {
      const leaves = leavesToggle(inspection, entry, intent);
      if (!leaves && !isTitle(entry)) return undefined;
      if (!offsetIsValid(entry, intent.offset)) return "invalid-range";
      const line = emptyLine();
      const toggle = leaves ? inspection.parents.get(holder!.parent)! : holder!;
      const [, content] = toggle.children;
      if (isTitle(entry) && intent.open?.includes(toggle.view.ref)) {
        const [first] = content.children;
        if (content.children.length === 1 && first.view.name === "paragraph" && isEmpty(first)) {
          read(first);
          return () => caret(first.y as Element);
        }
        return () => {
          (content.y as Element).insert(0, [line]);
          return placed(line);
        };
      }
      return () => {
        // What a toggle holds is never nothing: its only line stays.
        if (leaves && entry.index) entry.parent.delete(entry.index, 1);
        toggle.parent.insert(toggle.index + 1, [line]);
        return placed(line);
      };
    }
    case "insertHardBreak":
      return isTitle(entry) ? "unsupported-structure" : undefined;
    default:
      return undefined;
  }
}

/** A toggle with a line as its title. A mention or the like is no text, so a line that holds one cannot be a title. */
function toggleOf({ clean, view }: Entry, level: number | undefined): ProseMirrorNode | "protected-content" | "unsupported-structure" | "invalid-attribute" {
  if (!clean) return "protected-content";
  const { details, detailsSummary, detailsContent, paragraph } = schema.nodes;
  const text = view.kind === "text-block" && view.name !== "detailsSummary" ? contentFor(detailsSummary, clean) : null;
  if (!text) return "unsupported-structure";
  // As on the web, the block keeps its colour, and a link to it leads to the toggle.
  const { color = null, blockId } = clean.attrs;
  const attrs = { color, blockId, level: level ?? null };
  if (attributesReason("details", attrs, details.spec.attrs!)) return "invalid-attribute";
  return details.create(attrs, [detailsSummary.create(null, text), detailsContent.create(null, paragraph.create())]);
}

/**
 * The title of a toggle as a line of text, and the blocks after it. From the menu, as the web's, the line keeps the
 * toggle's colour and its links, and an empty line that was all the toggle held goes; Backspace does neither.
 */
function heldBy(toggle: Entry, fromMenu: boolean): ProseMirrorNode[] | Refusal {
  if (!toggle.clean) return { reason: "protected-content", block: unknownIn(toggle) };
  if (copyWeight(toggle.view) > COPY_LIMIT) return { reason: "unsupported-structure", block: toggle.view.ref, tooLarge: true };
  const [title, content] = toggle.clean.content.content;
  const { color, blockId } = toggle.clean.attrs;
  const held = content.content.content;
  const lone = held.length === 1 && held[0].type === schema.nodes.paragraph && !held[0].content.size;
  return [schema.nodes.paragraph.create(fromMenu ? { color, blockId } : null, title.content), ...(fromMenu && lone ? [] : held)];
}

/** The last text a person sees of a block: of a closed toggle its title. */
function lastShown(entry: Entry, open: readonly BlockRef[]): Entry | undefined {
  if (entry.view.kind === "text-block") return entry;
  const shown = entry.view.name === "details" && !open.includes(entry.view.ref) ? entry.children.slice(0, 1) : entry.children;
  for (const child of [...shown].reverse()) {
    const last = lastShown(child, open);
    if (last) return last;
  }
}

/**
 * Whether Enter leaves the toggle: on an empty line at the end of what it holds. As on the web, one with a colour, an
 * alignment or a link to it is not taken for such a line; who edited it makes no difference here.
 */
export function leavesToggle(inspection: Inspection, entry: Entry, { offset, stay }: { offset: number; stay?: true }): boolean {
  const holder = inspection.parents.get(entry.parent);
  if (stay || offset || holder?.view.name !== "detailsContent" || entry.index !== holder.children.length - 1) return false;
  return entry.view.name === "paragraph" && isEmpty(entry) && ["color", "textAlign", "blockId"].every((key) => entry.clean!.attrs[key] === null);
}
