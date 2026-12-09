import * as Y from "yjs";
import { offsetIsValid, touchesProtected, type Entry, type Inspection, type Segment, type TextPoint, type TextRange } from "./projection";
import { decodePosition, encodePosition } from "./wire";

export interface PassageAnchor {
  start: string;
  end: string;
}
export interface AnchoredPassage {
  anchor: PassageAnchor;
  quote: string;
}
export interface ResolvedPassage {
  range: TextRange;
  source: "relative" | "quote";
}

type TextSegment = Extract<Segment, { kind: "text" }>;

function textAt(entry: Entry, offset: number, start: boolean): TextSegment | undefined {
  return entry.segments.find(
    (part): part is TextSegment =>
      part.kind === "text" && !part.reason && (start ? part.start <= offset && offset < part.end : part.start < offset && offset <= part.end),
  );
}

function quotedText(entry: Entry, from: number, to: number) {
  if (entry.view.kind !== "text-block") return "";
  return entry.view.inline
    .flatMap((inline) =>
      inline.kind === "text" && inline.from < to && inline.to > from
        ? [inline.text.slice(Math.max(0, from - inline.from), Math.min(to, inline.to) - inline.from)]
        : [],
    )
    .join("");
}

export function createAnchor(inspection: Inspection, range: TextRange): AnchoredPassage | null {
  const entry = inspection.entries.get(range.from.block);
  if (!entry || range.from.block !== range.to.block) return null;
  const from = range.from.offset;
  const to = range.to.offset;
  if (from >= to || !offsetIsValid(entry, from) || !offsetIsValid(entry, to) || touchesProtected(entry, from, to)) return null;
  const start = textAt(entry, from, true);
  const end = textAt(entry, to, false);
  if (!start || !end) return null;
  return {
    anchor: {
      start: encodePosition(Y.createRelativePositionFromTypeIndex(start.y, from - start.start, 0)),
      end: encodePosition(Y.createRelativePositionFromTypeIndex(end.y, to - end.start, -1)),
    },
    quote: quotedText(entry, from, to).slice(0, 1000),
  };
}

function resolvePoint(doc: Y.Doc, inspection: Inspection, value: string): TextPoint | null {
  const relative = decodePosition(value);
  if (!relative || (relative.tname !== null && !doc.share.has(relative.tname))) return null;
  let point: Y.AbsolutePosition | null;
  try {
    point = Y.createAbsolutePositionFromRelativePosition(relative, doc);
  } catch {
    return null;
  }
  if (!point) return null;
  if (point.type instanceof Y.XmlText) {
    const text = inspection.texts.get(point.type);
    if (!text || text.segment.reason) return null;
    return { block: text.entry.view.ref, offset: text.segment.start + point.index };
  }
  if (point.type instanceof Y.XmlElement) {
    const entry = inspection.parents.get(point.type);
    if (entry?.view.kind === "text-block") {
      const offset = entry.segments[point.index]?.start ?? entry.view.length;
      return { block: entry.view.ref, offset };
    }
  }
  return null;
}

export function resolveAnchor(doc: Y.Doc, inspection: Inspection, anchor: PassageAnchor, quote?: string): ResolvedPassage | null {
  const from = resolvePoint(doc, inspection, anchor.start);
  const to = resolvePoint(doc, inspection, anchor.end);
  const entry = from && inspection.entries.get(from.block);
  if (
    from &&
    to &&
    entry &&
    to.block === from.block &&
    from.offset < to.offset &&
    offsetIsValid(entry, from.offset) &&
    offsetIsValid(entry, to.offset) &&
    !touchesProtected(entry, from.offset, to.offset)
  ) {
    return { range: { from, to }, source: "relative" };
  }
  if (!quote || quote.length > 1000) return null;
  let match: TextRange | null = null;
  for (const candidate of inspection.ordered) {
    if (candidate.view.kind !== "text-block") continue;
    // Use a sentinel for non-text and protected segments so fallback matches cannot cross them.
    const text = candidate.view.inline
      .map((inline) => (inline.kind === "text" && !inline.protected ? inline.text : "\ufffc".repeat(inline.to - inline.from)))
      .join("");
    for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
      const end = at + quote.length;
      if (
        !offsetIsValid(candidate, at) ||
        !offsetIsValid(candidate, end) ||
        touchesProtected(candidate, at, end) ||
        candidate.segments.some((part) => part.kind === "atom" && part.start < end && part.end > at)
      )
        continue;
      if (match) return null;
      const block = candidate.view.ref;
      match = { from: { block, offset: at }, to: { block, offset: end } };
    }
  }
  return match && { range: match, source: "quote" };
}

export interface RelativeSelection {
  anchor: string;
  head: string;
}

export function encodeSelection(inspection: Inspection, range: TextRange): RelativeSelection | null {
  const relative = ({ block, offset }: TextPoint) => {
    const entry = inspection.entries.get(block);
    if (!entry || !(entry.y instanceof Y.XmlElement) || !offsetIsValid(entry, offset) || touchesProtected(entry, offset, offset)) return null;
    const run = textAt(entry, offset, false) ?? textAt(entry, offset, true);
    if (run) return encodePosition(Y.createRelativePositionFromTypeIndex(run.y, offset - run.start, -1));
    const next = entry.segments.findIndex((part) => part.start >= offset);
    return encodePosition(Y.createRelativePositionFromTypeIndex(entry.y, next < 0 ? entry.y.length : next));
  };
  const anchor = relative(range.from);
  const head = relative(range.to);
  return anchor !== null && head !== null ? { anchor, head } : null;
}

export function resolveSelection(doc: Y.Doc, inspection: Inspection, selection: RelativeSelection): TextRange | null {
  const from = resolvePoint(doc, inspection, selection.anchor);
  const to = resolvePoint(doc, inspection, selection.head);
  return from && to ? { from, to } : null;
}
