import { type Node as ProseMirrorNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import { allows, caret, type Plan, type ReadBlock } from "./edits";
import type { Entry, Inspection } from "./projection";
import { documentSchema as schema } from "./schema";
import { newElement } from "./wire";

const empty = () => schema.nodes.callout.createAndFill()!;

/** A line put in a callout of its own, or taken out of the callout that holds it. */
export function planCallout(
  fragment: Y.XmlFragment,
  inspection: Inspection,
  entry: Entry,
  type: "wrapInCallout" | "liftFromCallout",
  read: ReadBlock,
  trailingParagraph: boolean,
): Plan {
  if (!entry.clean) return "protected-content";
  if (entry.view.kind !== "text-block") return "unsupported-structure";
  const planned = type === "wrapInCallout" ? wrap(inspection, entry, entry.clean) : lift(inspection, entry, entry.clean, read);
  if (typeof planned === "string") return planned;
  const { target, last, run } = planned;
  const roots = inspection.roots;
  // As on the web, a page body ends with a paragraph.
  const pad = trailingParagraph && (target === roots.at(-1) ? last : roots.at(-1)?.view.name) !== "paragraph";
  return () => {
    const line = run();
    if (pad) fragment.insert(fragment.length, [new Y.XmlElement("paragraph")]);
    return caret(line);
  };
}

/** The block the edit replaces, the name of what stands last in its place, and the edit, which returns the line. */
type Planned = { target: Entry; last: string; run: () => Y.XmlElement };

/** As the web's `wrapIn`: a new callout, with the web's emoji and no colour, around the line as it is. */
function wrap(inspection: Inspection, entry: Entry, line: ProseMirrorNode): Planned | "unsupported-structure" {
  const callout = schema.nodes.callout.create(null, line);
  if (!allows(inspection, entry, 1, callout)) return "unsupported-structure";
  const y = newElement(callout);
  return {
    target: entry,
    last: "callout",
    run() {
      entry.parent.delete(entry.index, 1);
      entry.parent.insert(entry.index, [y]);
      return y.get(0) as Y.XmlElement;
    },
  };
}

/**
 * As ProseMirror's `lift`: the line goes to where the callout is, before, after or between what is left of it. A line
 * from the middle leaves two callouts. Yjs cannot move content, so one part is copied into a new callout: the smaller
 * one the model fully knows. The link to the callout (`blockId`) stays with the part that keeps its items.
 */
function lift(inspection: Inspection, entry: Entry, line: ProseMirrorNode, read: ReadBlock): Planned | "unsupported-structure" | "protected-content" {
  const callout = inspection.parents.get(entry.parent);
  if (callout?.view.kind !== "block" || callout.view.name !== "callout") return "unsupported-structure";
  const holder = inspection.parents.get(callout.parent);
  if (holder && !holder.clean) return "protected-content";
  const before = callout.children.slice(0, entry.index);
  const after = callout.children.slice(entry.index + 1);
  if (!allows(inspection, callout, 1, ...(before.length ? [empty()] : []), line, ...(after.length ? [empty()] : []))) return "unsupported-structure";

  let copied: readonly Entry[] = [];
  if (before.length && after.length) {
    const size = (part: readonly Entry[]) => part.reduce((sum, child) => sum + (child.clean?.nodeSize ?? Infinity), 0);
    copied = size(after) <= size(before) ? after : before;
    if (copied.some((child) => !child.clean)) return "protected-content";
  }
  read(callout);
  const copy =
    copied.length > 0 &&
    newElement(
      schema.nodes.callout.create(
        { ...callout.view.attrs, blockId: null },
        copied.map((child) => child.clean!),
      ),
    );
  const y = newElement(line);
  const source = callout.y as Y.XmlElement;
  return {
    target: callout,
    last: after.length ? "callout" : line.type.name,
    run() {
      if (!before.length && !after.length) callout.parent.delete(callout.index, 1);
      else if (copied === after) source.delete(entry.index, after.length + 1);
      else source.delete(entry.index - copied.length, copied.length + 1);
      // What keeps its items stands before the line unless the line was its first, or what stood before it was copied.
      const keepsBefore = before.length > 0 && copied !== before;
      callout.parent.insert(callout.index + Number(keepsBefore), copy ? (keepsBefore ? [y, copy] : [copy, y]) : [y]);
      return y;
    },
  };
}
