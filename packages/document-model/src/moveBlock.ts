import * as Y from "yjs";
import { firstCaret, isItem, noChange, type Placement, type ReadBlock } from "./edits";
import type { BlockRef, Entry, Inspection } from "./projection";
import { unknownIn, type Refusal } from "./ranges";
import { COPY_LIMIT, copyWeight } from "./weight";
import { newElement } from "./wire";

/**
 * Moves a block past the one beside it, as the web's Mod+Shift+Arrow does: the list item around `block`, with all it
 * holds, or else the block of the page that `block` is or is in. Nothing goes into a list, a quote or a callout or
 * comes out of one, and the first one up or the last one down is no change.
 */
export interface MoveBlock {
  type: "moveBlock";
  block: BlockRef;
  /** The end of a selection of several blocks: those from `block`'s to this one's in the same parent move together. */
  to?: BlockRef;
  direction: "up" | "down";
}

/** Neighbours that change places: `upper` stands first before the edit and second after it. One of the two is `moved`. */
export interface Swap {
  readonly upper: readonly Entry[];
  readonly lower: readonly Entry[];
  readonly moved: readonly Entry[];
}

/** What a move swaps; undefined where there is nothing beside it to pass. */
export function swapFor(inspection: Inspection, { block, to = block, direction }: MoveBlock): Swap | Refusal | undefined {
  const [first, last] = [inspection.entries.get(block), inspection.entries.get(to)];
  if (!first || !last) return { reason: "missing-block" };
  const ends = movable(inspection, last);
  const start = movable(inspection, first).find(({ parent }) => ends.some((end) => end.parent === parent))!;
  const end = ends.find(({ parent }) => parent === start.parent)!;
  if (end.index < start.index) return { reason: "invalid-range" };
  const siblings = inspection.parents.get(start.parent)?.children ?? inspection.roots;
  const moved = siblings.slice(start.index, end.index + 1);
  const up = direction === "up";
  const past = siblings[up ? start.index - 1 : end.index + 1];
  if (!past) return undefined;
  return up ? { upper: [past], lower: moved, moved } : { upper: moved, lower: [past], moved };
}

/** What can move with a line: the list items around it, the innermost first, and the block of the page it is in. */
function movable(inspection: Inspection, entry: Entry): Entry[] {
  const holder = inspection.parents.get(entry.parent);
  if (!holder) return [entry];
  return [...(isItem(entry.view.name) ? [entry] : []), ...movable(inspection, holder)];
}

/**
 * Yjs cannot move content, so one side stays and the other is written anew on its other side: what moves, or, where the
 * model does not fully know that or it is over the copy limit, what it passes.
 */
export function planMoveBlock(
  fragment: Y.XmlFragment,
  inspection: Inspection,
  intent: MoveBlock,
  read: ReadBlock,
  trailingParagraph: boolean,
): (() => Placement | void) | Refusal {
  const swap = swapFor(inspection, intent);
  if (!swap) return noChange;
  if ("reason" in swap) return swap;
  const { upper, lower, moved } = swap;
  const known = (moved === upper ? [upper, lower] : [lower, upper]).filter((side) => side.every(({ clean }) => clean));
  if (!known.length) return { reason: "protected-content", block: unknownIn(moved.find(({ clean }) => !clean)!) };
  const copied = known.find((side) => side.reduce((total, { view }) => total + copyWeight(view), 0) <= COPY_LIMIT);
  if (!copied) return { reason: "unsupported-structure", tooLarge: true };
  copied.forEach((entry) => read(entry));

  const copies = copied.map(({ clean }) => newElement(clean!));
  const { parent, index } = upper[0];
  // As on the web, a page body ends with a paragraph.
  const last = inspection.roots.at(-1)!;
  const pad = trailingParagraph && (lower.includes(last) ? upper.at(-1)! : last).view.name !== "paragraph" ? new Y.XmlElement("paragraph") : undefined;
  return () => {
    parent.delete(copied[0].index, copied.length);
    parent.insert(index + (copied === lower ? 0 : lower.length), copies);
    if (pad) fragment.insert(fragment.length, [pad]);

    /** What stands for a block now: itself, or its place in the copy. */
    const now = (entry: Entry): unknown => {
      if (copied.includes(entry)) return copies[copied.indexOf(entry)];
      const holder = inspection.parents.get(entry.parent);
      const around = holder && now(holder);
      return around === holder?.y ? entry.y : (around as Y.XmlElement).get(entry.index);
    };
    const line = inspection.entries.get(intent.block)!;
    return {
      ...(line.view.kind !== "opaque-block" && firstCaret(now(line) as Y.XmlElement)),
      // ProseMirror moves a block down by writing the one below it above it, and the web notes the blocks it wrote as edited.
      editedBlocks: [...lower.flatMap((entry) => elementsIn(now(entry))), ...(pad ? [pad] : [])],
    };
  };
}

const elementsIn = (y: unknown): Y.XmlElement[] => (y instanceof Y.XmlElement ? [y, ...y.toArray().flatMap(elementsIn)] : []);
