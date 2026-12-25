import { Fragment } from "@tiptap/pm/model";
import * as Y from "yjs";
import type { Placement, RefusalReason } from "./edits";
import { attributesReason, offsetIsValid, type Entry, type Inspection, type TextRange } from "./projection";
import { removeUnits } from "./ranges";
import { documentSchema as schema, validUnicode, type Attributes, type InlineAtomName } from "./schema";
import { newChildren, newElement } from "./wire";

/**
 * Puts a mention, a date, a page link, a link chip or an equation in place of a range of one text block (the "@ann" it was
 * chosen with, or an empty range), and `text` without marks after it: the web's commands write a space there. The caller
 * gives the attributes the web's command would, a new random `id` included: the server tells a person once per `id`.
 */
export interface InsertInline {
  type: "insertInline";
  range: TextRange;
  name: InlineAtomName;
  attrs?: Attributes;
  text?: string;
}

/**
 * The text node the range ends in keeps its characters where it can. Only with text of it on both sides of the range is
 * what follows written again after the new node, as after a hard break and as the web writes it.
 */
export function planInsertInline(
  { entries }: Inspection,
  { range: { from, to }, name, attrs = {}, text = "" }: InsertInline,
  read: (entry: Entry) => void,
): (() => Placement) | RefusalReason {
  const entry = entries.get(from.block);
  if (!entry || !entries.has(to.block)) return "missing-block";
  if (entry.view.kind === "opaque-block") return "protected-content";
  if (to.block !== from.block) return "unsupported-structure";
  if (entry.view.kind !== "text-block" || !offsetIsValid(entry, from.offset) || !offsetIsValid(entry, to.offset) || to.offset < from.offset) {
    return "invalid-range";
  }
  const type = Object.hasOwn(schema.nodes, name) ? schema.nodes[name] : undefined;
  if (!type?.isInline || !type.isAtom || type.isText || type === schema.nodes.hardBreak) return "unsupported-structure";
  if (attributesReason(name, attrs, type.spec.attrs ?? {})) return "invalid-attribute";
  if (!validUnicode(text)) return "invalid-text";
  if (!entry.clean) return "protected-content";
  const node = type.create(attrs);
  if (!entry.clean.type.validContent(Fragment.from(node))) return "unsupported-structure";
  read(entry);

  const { clean, segments } = entry;
  const y = entry.y as Y.XmlElement;
  const typed = text ? Fragment.from(schema.text(text)) : Fragment.empty;
  const next = segments.findIndex((part) => part.end > to.offset);
  const index = next < 0 ? segments.length : next;
  const after = segments[index];
  const caret = { y, offset: from.offset + 1 + text.length };
  const placed = (write: () => void) => () => {
    write();
    return { anchor: caret, head: caret };
  };
  if (after?.kind === "text" && after.start < from.offset) {
    const rest = newChildren(clean.copy(typed.append(clean.content.cut(to.offset, after.end))));
    return placed(() => {
      removeUnits(entry, from.offset, after.end);
      y.insert(index + 1, [newElement(node), ...rest]);
    });
  }
  // Put in before anything goes, so that the places of the segments still hold.
  return placed(() => {
    y.insert(index, [newElement(node), ...(after?.kind === "text" ? [] : newChildren(clean.copy(typed)))]);
    removeUnits(entry, from.offset, to.offset);
    if (after?.kind === "text" && text) after.y.insert(0, text, {});
  });
}
