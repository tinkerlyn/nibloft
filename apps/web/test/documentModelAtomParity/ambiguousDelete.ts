import * as Y from "yjs";
import { canon, deletedItemClocks, frag, normalizedWire, yTextblock } from "./gen";

/** A `replaceText` in the n-th text block, in the block's UTF-16 offsets. */
export type TextRequest = { block: number; from: number; to: number; text: string };

const same = (a: Iterable<string>, b: Iterable<string>) => canon([...a].sort()) === canon([...b].sort());

/** The Yjs id of every offset of the n-th text block: a UTF-16 unit of text, or an inline element. */
function unitIds(doc: Y.Doc, block: number): string[] {
  const ids = (item: Y.Item) => Array.from({ length: item.length }, (_, k) => `${item.id.client}:${item.id.clock + k}`);
  return yTextblock(doc, block)
    .toArray()
    .flatMap((child) => {
      if (!(child instanceof Y.XmlText)) return ids((child as Y.XmlElement)._item!);
      const out: string[] = [];
      for (let item = child._start; item; item = item.right) if (!item.deleted && item.countable) out.push(...ids(item));
      return out;
    });
}

/** The ids the request names. */
export const requestedIds = (base: Y.Doc, { block, from, to }: TextRequest) => unitIds(base, block).slice(from, to);

/** Everything of `base` that an edit deleted anywhere in the document, except Yjs's own format boundaries. */
export const removedIds = (base: Y.Doc, edited: Y.Doc) =>
  deletedItemClocks(base, edited).filter((id) => {
    const [client, clock] = id.split(":").map(Number);
    return !((Y.getItem(base.store, Y.createID(client, clock)) as Y.Item).content instanceof Y.ContentFormat);
  });

/**
 * The one known difference in which characters a deletion takes (packages/document-model/README.md, "Which of two equal
 * characters a deletion takes"). The model deletes the range the request names; the web's text diff deletes a range of
 * the same length that starts elsewhere, and both leave the same document. Compares the ranges themselves: that the
 * text repeats is not enough.
 *
 * The two removed texts need not be equal as strings: "cß" of "cßc" against "ßc". They are the same characters, begun
 * at a different one, which follows from the equal length and the equal result.
 *
 * Returns the ids the request names, or null when the edit is anything else.
 */
export function ambiguousDelete(base: Y.Doc, native: Y.Doc, web: Y.Doc, request: TextRequest): ReadonlySet<string> | null {
  if (request.text) return null;
  const requested = requestedIds(base, request);
  if (!same(removedIds(base, native), requested)) return null;
  const byWeb = new Set(removedIds(base, web));
  if (same(byWeb, requested)) return null;
  const units = unitIds(base, request.block);
  const start = units.findIndex((id) => byWeb.has(id));
  if (start < 0 || !same(byWeb, units.slice(start, start + requested.length))) return null;
  return canon(normalizedWire(frag(native))) === canon(normalizedWire(frag(web))) ? new Set(requested) : null;
}

/** The ids of the characters that carry a mark whose attributes hold `marker`. */
function markedIds(doc: Y.Doc, marker: string): string[] {
  const out: string[] = [];
  const read = (text: Y.XmlText) => {
    const open = new Set<string>();
    for (let item = text._start; item; item = item.right) {
      if (item.deleted) continue;
      if (item.content instanceof Y.ContentFormat) {
        const { key, value } = item.content;
        if (value && Object.values(value).includes(marker)) open.add(key);
        else open.delete(key);
      } else if (open.size) for (let k = 0; k < item.length; k++) out.push(`${item.id.client}:${item.id.clock + k}`);
    }
  };
  const walk = (parent: Y.XmlFragment) =>
    parent.toArray().forEach((child) => {
      if (child instanceof Y.XmlText) read(child);
      else if (child instanceof Y.XmlElement) walk(child);
    });
  walk(frag(doc));
  return out;
}

/**
 * Of the peer's markers that only the web keeps, those the known difference does not explain: all of them without the
 * shape (`deleted` is null). With it, a marker is explained when it is a mark that covered nothing but characters the
 * request deletes, so that nothing of it can be left natively. Had it covered one character more, that character would
 * still be there with the mark on it.
 */
export function unexplained(markers: readonly string[], deleted: ReadonlySet<string> | null, peer: Y.Doc): string[] {
  return markers.filter((marker) => {
    const marked = markedIds(peer, marker);
    return !deleted || !marked.length || marked.some((id) => !deleted.has(id));
  });
}
