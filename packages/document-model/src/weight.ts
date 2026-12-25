import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Block } from "./projection";

/**
 * What a structural edit may copy, in UTF-16 units of text plus a fixed allowance per block, mark run and atom, so that
 * one update stays under the server's 128 KiB limit even for text of three UTF-8 bytes per unit. The iPad's editor
 * weighs most edits before it asks the model; a move, which can copy either of two blocks, is weighed here.
 */
export const COPY_LIMIT = 24_000;
export const COPY_ALLOWANCE = { block: 64, run: 32, atom: 64 } as const;

/** By block: a new projection keeps the objects of the blocks that did not change. */
const weights = new WeakMap<Block, number>();

/** Text plus allowances for a block and everything inside it. */
export function copyWeight(block: Block): number {
  const known = weights.get(block);
  if (known !== undefined) return known;
  let total: number = COPY_ALLOWANCE.block;
  if (block.kind === "text-block") {
    total += block.length;
    for (const part of block.inline) total += part.kind === "text" ? COPY_ALLOWANCE.run : COPY_ALLOWANCE.atom;
  } else if (block.kind === "block") {
    for (const child of block.children) total += copyWeight(child);
  }
  weights.set(block, total);
  return total;
}

/** The same for a block of a document the model has made and not written yet. */
export function nodeWeight(node: ProseMirrorNode): number {
  if (node.isText) return COPY_ALLOWANCE.run + node.text!.length;
  let total: number = node.isInline ? COPY_ALLOWANCE.atom : COPY_ALLOWANCE.block;
  node.forEach((child) => (total += nodeWeight(child)));
  return total;
}
