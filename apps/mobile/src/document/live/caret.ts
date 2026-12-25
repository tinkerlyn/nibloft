import * as Y from "yjs";
import { valueForRef } from "../edit/describe";
import type { Point, Selection } from "../input/protocol";

/** A caret as browsers draw it: Yjs positions relative to the text, in the JSON the web editor's caret extension uses. */
export type Caret = { anchor: unknown; head: unknown };

/** The position after the character before `point`, so that it stays behind what was typed; undefined if the block has no such offset. */
function relative(doc: Y.Doc, { block: ref, offset }: Point): Y.RelativePosition | undefined {
  const block = valueForRef(doc, ref);
  if (!(block instanceof Y.XmlElement) || offset < 0) return;
  let start = 0;
  let index = 0;
  for (const child of block.toArray()) {
    if (child instanceof Y.XmlText) {
      // The text the offset ends, before one it only starts.
      if (offset <= start + child.length) return Y.createRelativePositionFromTypeIndex(child, offset - start, -1);
      start += child.length;
    } else {
      if (offset === start) break;
      start++;
    }
    index++;
  }
  return offset === start ? Y.createRelativePositionFromTypeIndex(block, index, -1) : undefined;
}

/** Whether the server holds what `position` stands on. A position on text it lacks would show no caret in a browser. */
function held({ item, type }: Y.RelativePosition, clocks: ReadonlyMap<number, number>) {
  return [item, type].every((id) => !id || (clocks.get(id.client) ?? 0) > id.clock);
}

/**
 * The caret for a selection of the native editor in the editing document. Undefined while it cannot be told: the
 * selection is ahead of the document, or it stands on text that has not reached the server yet (`clocks`: what the
 * server holds, if it said). The caret then stays where it was until the text arrives.
 */
export function caretOf(doc: Y.Doc, selection: Selection, clocks?: ReadonlyMap<number, number>): Caret | undefined {
  const anchor = relative(doc, selection.from);
  const head = relative(doc, selection.to);
  if (!anchor || !head || (clocks && !(held(anchor, clocks) && held(head, clocks)))) return;
  return { anchor: Y.relativePositionToJSON(anchor), head: Y.relativePositionToJSON(head) };
}
