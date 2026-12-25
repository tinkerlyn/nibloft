import { type Node as ProseMirrorNode, type NodeType } from "@tiptap/pm/model";
import type * as Y from "yjs";
import type { Placement, RefusalReason } from "./edits";
import type { Entry, Inspection } from "./projection";
import { documentSchema as schema } from "./schema";
import { newElement, writeAttributes } from "./wire";

/**
 * Making a list one of another kind, with everything in it, as TipTap's `toggleList` does. Between bullets and numbers the
 * items and the lists inside them stay as they are. To and from to-dos every item starts anew, so its check, repeat and
 * colour go, and the lists directly inside the items change with it. The list then joins one of its new kind right before
 * it, or else right after it; between two such lists it joins only the one before, as `convertToList` does.
 */
export function changeListKind(
  inspection: Inspection,
  list: Entry,
  name: "bulletList" | "orderedList" | "taskList",
  read: (entry: Entry, scope: "attributes") => void,
): (() => Placement) | RefusalReason {
  if (!list.clean) return "protected-content";
  const type = schema.nodes[name];
  const node = type.createChecked(null, type.validContent(list.clean.content) ? list.clean.content : newItems(list.clean, type));
  const siblings = inspection.parents.get(list.parent)?.children ?? inspection.roots;
  const joins = (neighbor: Entry | undefined) =>
    neighbor?.view.kind === "block" && neighbor.view.name === name && numbering(neighbor.view.attrs.type) === null ? neighbor : undefined;
  const before = joins(siblings[list.index - 1]);
  const join = before ?? joins(siblings[list.index + 1]);
  if (join) read(join, "attributes");
  const made = join ? node.children.map(newElement) : [newElement(node)];
  return () => {
    list.parent.delete(list.index, 1);
    if (!join) list.parent.insert(list.index, made);
    else {
      const target = join.y as Y.XmlElement;
      target.insert(before ? target.length : 0, made);
      // Two lists joined keep the first one's attributes, here those of the new list.
      if (!before) writeAttributes(target, node);
    }
    // The caret, in the paragraph the first item starts with.
    const first = (join ? made[0] : made[0].get(0)) as Y.XmlElement;
    const cursor = { y: first.get(0) as Y.XmlElement, offset: 0 };
    return { anchor: cursor, head: cursor };
  };
}

/** The items of `list` as those of a list of `type`. */
export function newItems(list: ProseMirrorNode, type: NodeType): ProseMirrorNode[] {
  const item = type.contentMatch.defaultType!;
  return list.children.map(({ children }) =>
    item.createChecked(
      null,
      children.map((child) => (child.type.isInGroup("list") ? type.createChecked(child.attrs, newItems(child, type)) : child)),
    ),
  );
}

/** Lists numbered in different styles stay apart; no style and "1" are the same. */
export const numbering = (style: unknown) => (!style || style === "1" ? null : style);
