import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

/**
 * Which block of a page goes on as which one after an edit that adds and removes no line, so that as much text as possible
 * stays in the element it is in, where someone else can be typing in it. A line is never paired with another line. The
 * web's binding pairs blocks by their place, and where lines go from one list to another it writes each one's text into the
 * element of the one before it.
 */
export interface Pairing {
  /** For each new block inside `after`, the old one of `before` it is written to, and whether anything about it changes. */
  between(before: ProseMirrorNode, after: ProseMirrorNode): Paired[];
}
export type Paired = { from: number; update: boolean } | undefined;

/** What counts, beside the text: a block that has to stay where it is, more than a page of text, and any other one, next to nothing. */
const [FIXED, BLOCK] = [2 ** 32, 2 ** -10];

/** `fixed`: the nodes that stand for blocks the model does not know, and so cannot write anew. */
export function pairByLines(old: ProseMirrorNode, edited: ProseMirrorNode, fixed: { has(node: ProseMirrorNode): boolean }): Pairing {
  /** The lines a block holds, as the numbers of the first one and of the one after the last, and how much it holds. */
  const held = new Map<ProseMirrorNode, { start: number; end: number; size: number }>();
  for (const page of [old, edited]) {
    let line = 0;
    const measure = (node: ProseMirrorNode): number => {
      const start = line;
      let size = fixed.has(node) ? FIXED : BLOCK;
      if (node.isTextblock) {
        line++;
        size += node.content.size + 1;
      } else for (const child of node.children) size += measure(child);
      held.set(node, { start, end: line, size });
      return size;
    };
    measure(page);
  }

  const known = new Map<ProseMirrorNode, Map<ProseMirrorNode, { size: number; paired: Paired[] }>>();
  /** How much of a block can stay if it goes on as another one. */
  const stays = (a: ProseMirrorNode, b: ProseMirrorNode): number => {
    const [one, other] = [held.get(a)!, held.get(b)!];
    if (a === b) return one.size;
    if (a.type !== b.type || one.start >= other.end || other.start >= one.end) return 0;
    return a.isTextblock ? one.size : BLOCK + inside(a, b).size;
  };

  function inside(before: ProseMirrorNode, after: ProseMirrorNode) {
    const found = known.get(before)?.get(after);
    if (found) return found;
    const pairs: { from: number; to: number; size: number }[] = [];
    const places = new Map(after.children.map((node, to) => [node, to]));
    let first = 0;
    for (const [from, node] of before.children.entries()) {
      const { start, end, size } = held.get(node)!;
      if (start === end) {
        // Without lines, such as a divider: only as itself.
        const to = places.get(node);
        if (to !== undefined) pairs.push({ from, to, size });
        continue;
      }
      while (first < after.childCount && held.get(after.child(first))!.end <= start) first++;
      for (let to = first; to < after.childCount && held.get(after.child(to))!.start < end; to++) {
        const size = stays(node, after.child(to));
        if (size) pairs.push({ from, to, size });
      }
    }
    // The pairs stand in the order of the lines, so the best choice up to each one follows from those before it.
    const best = [0];
    const earlier = pairs.map(({ from, to, size }, index) => {
      let count = index;
      while (count && (pairs[count - 1].from === from || pairs[count - 1].to === to)) count--;
      best.push(Math.max(best[index], best[count] + size));
      return count;
    });
    const paired = Array<Paired>(after.childCount).fill(undefined);
    for (let count = pairs.length; count;) {
      if (best[count] === best[count - 1]) {
        count--;
        continue;
      }
      const { from, to } = pairs[count - 1];
      paired[to] = { from, update: before.child(from) !== after.child(to) };
      count = earlier[count - 1];
    }
    const result = { size: best.at(-1)!, paired };
    if (!known.has(before)) known.set(before, new Map());
    known.get(before)!.set(after, result);
    return result;
  }
  return { between: (before, after) => inside(before, after).paired };
}
