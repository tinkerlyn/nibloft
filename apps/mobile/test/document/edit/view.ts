import * as Y from "yjs";
import { valueForRef } from "../../../src/document/edit/describe";
import {
  applyPatch,
  blockText,
  scalarBoundary,
  type Block,
  type Delivery,
  type Operation,
  type Patch,
  type Point,
  type Selection,
  type Snapshot,
  type Span,
} from "../../../src/document/input/protocol";

/**
 * The view's side of the protocol as the Swift module implements it, for tests: the display changes only through the
 * patches it receives, and every patch operation rebases the caret and the targets of requests still waiting, as
 * `mapSelection` in `InputProtocol.swift` and `apply(_:)` in `DocumentInputView.swift` do.
 */

/** `InputSpan.map`: an anchor through a text splice; `after` moves an anchor at the splice's start past its text. */
function mapAnchor(span: Span, offset: number, inserted: number, after: boolean) {
  if (offset < span.from || (offset === span.from && !after)) return offset;
  if (offset >= span.to) return offset + inserted - (span.to - span.from);
  return span.from + (after ? inserted : 0);
}

const samePoint = (a: Point, b: Point) => a.block === b.block && a.offset === b.offset;

/** `DocumentCoordinates.range(_:) != nil`: both ends in the display at valid offsets, in document order. */
function validRange(blocks: readonly Block[], selection: Selection) {
  const from = blocks.findIndex((block) => block.ref === selection.from.block);
  const to = blocks.findIndex((block) => block.ref === selection.to.block);
  if (from < 0 || to < 0) return false;
  const fromText = blockText(blocks[from]);
  const toText = blockText(blocks[to]);
  if (selection.from.offset > fromText.length || selection.to.offset > toText.length) return false;
  if (!scalarBoundary(fromText, selection.from.offset) || !scalarBoundary(toText, selection.to.offset)) return false;
  return from < to || (from === to && selection.from.offset <= selection.to.offset);
}

/** Whose change a patch shows, for an edit that waits: `.edit(by: .person)` and `.edit(by: .others)`. */
export type Mapping = "selection" | "own edit" | "edit";

/**
 * `conflicts(_:across:before:by:)`: any change of others to a block from the first to the last one of a range, or
 * between them; of the person's own, one between the two ends.
 */
function conflicts(target: Selection, op: Operation, before: readonly Block[], own: boolean) {
  const place = (ref: string) => before.findIndex((block) => block.ref === ref);
  const [first, last] = [place(target.from.block), place(target.to.block)];
  if (first < 0 || last <= first) return true;
  if (op.type === "replaceBlocks") return op.count ? op.index <= last && op.index + op.count > first : op.index > first && op.index <= last;
  const changed = place(op.block);
  if (changed < 0) return true;
  if (changed < first || changed > last) return false;
  if (!own) return true;
  if (op.type !== "replaceRuns") return false;
  return changed === first ? op.range.to > target.from.offset : changed < last || op.range.from < target.to.offset;
}

/**
 * `mapSelection(_:through:before:next:mode:)`. For an edit, a target whose interior a text operation changed, whose
 * block a structural operation removed or rewrote, or over several blocks what `conflicts` with it, maps to null: Swift
 * refuses it as a conflict.
 */
export function mapSelection(target: Selection, op: Operation, before: readonly Block[], next: readonly Block[], mode: Mapping): Selection | null {
  const collapsed = samePoint(target.from, target.to);
  if (mode !== "selection" && target.from.block !== target.to.block && conflicts(target, op, before, mode === "own edit")) return null;
  if (op.type === "replaceRuns") {
    const inserted = op.runs.reduce((total, run) => total + run.text.length, 0);
    const overlaps = target.from.block === op.block && target.to.block === op.block && op.range.from < target.to.offset && target.from.offset < op.range.to;
    if (overlaps && mode !== "selection") return null;
    let from = target.from;
    let to = target.to;
    if (target.from.block === op.block) from = { block: from.block, offset: mapAnchor(op.range, from.offset, inserted, true) };
    if (collapsed) return { from, to: from };
    if (target.to.block === op.block) to = { block: to.block, offset: mapAnchor(op.range, to.offset, inserted, false) };
    return from.block === to.block && from.offset > to.offset ? { from, to: from } : { from, to };
  }
  if (op.type !== "replaceBlocks") return target;
  const map = (point: Point): Point | null => {
    const surviving = next.find((block) => block.ref === point.block);
    if (surviving) {
      const original = before.find((block) => block.ref === point.block);
      if (
        mode !== "selection" &&
        (!original ||
          blockText(original) !== blockText(surviving) ||
          original.kind !== surviving.kind ||
          JSON.stringify(original.protected) !== JSON.stringify(surviving.protected))
      )
        return null;
      const text = blockText(surviving);
      let offset = Math.min(point.offset, text.length);
      if (!scalarBoundary(text, offset)) offset--;
      return { block: point.block, offset };
    }
    if (mode !== "selection" || !next.length) return null;
    return { block: next[Math.min(op.index, next.length - 1)].ref, offset: 0 };
  };
  const from = map(target.from);
  const to = map(target.to);
  if (!from || !to) return null;
  const result = { from, to };
  return validRange(next, result) ? result : { from, to: from };
}

/** A request waiting to be sent or acknowledged: Swift's `InputRequest` target and conflict flag. */
export interface Waiting {
  target: Selection;
  conflict: boolean;
}

/** The display a Swift view holds, its caret and the targets of its waiting requests. */
export class ViewModel {
  snapshot: Snapshot;
  caret: Selection | null = null;
  /** Whether only text operations touched the caret's block since it was placed: its oracle still applies. */
  caretTracked = false;
  readonly waiting: Waiting[] = [];
  /** Ops that changed the display, for counting. */
  operations = 0;

  constructor(snapshot: Snapshot) {
    this.snapshot = snapshot;
  }

  get revision() {
    return this.snapshot.revision;
  }

  get blocks() {
    return this.snapshot.blocks;
  }

  receive(delivery: Delivery) {
    if (delivery.type === "remote") this.apply(delivery.patch);
    else if (delivery.type === "snapshot") this.snapshot = delivery.snapshot;
    else if (delivery.type === "acks") {
      for (const ack of delivery.acks) {
        if (ack.status === "applied" && ack.patch) this.apply(ack.patch, "own edit");
      }
    }
  }

  /** Applies a patch operation by operation, rebasing the caret (selection mode) and waiting targets (edit mode). */
  apply(patch: Patch, mode: Exclude<Mapping, "selection"> = "edit") {
    if (patch.base !== this.snapshot.revision) throw new Error(`Display revision gap: ${patch.base} after ${this.snapshot.revision}`);
    let blocks = this.snapshot.blocks;
    for (const op of patch.operations) {
      const before = blocks;
      blocks = applyPatch({ revision: 0, blocks: before }, { base: 0, revision: 1, operations: [op] }).blocks;
      this.operations++;
      if (this.caret) {
        if (op.type === "replaceBlocks" && before.slice(op.index, op.index + op.count).some((block) => block.ref === this.caret!.from.block)) {
          this.caretTracked = false;
        }
        this.caret = mapSelection(this.caret, op, before, blocks, "selection");
      }
      for (const request of this.waiting) {
        if (request.conflict) continue;
        const mapped = mapSelection(request.target, op, before, blocks, mode);
        if (mapped) request.target = mapped;
        else request.conflict = true;
      }
    }
    this.snapshot = { revision: patch.revision, blocks };
  }
}

/**
 * The identity of every display unit of a text block: the Yjs ID of each UTF-16 unit of its text, and of each inline
 * element (one unit). Positions compared through these follow the characters themselves, not equal strings. A text
 * unit's identity includes its code unit: when Yjs replaces the halves of a surrogate pair it split with U+FFFD, the
 * items keep their IDs but the display can only show a replacement, so the oracle counts them as replaced too.
 */
export function unitIds(doc: Y.Doc, ref: string): string[] | undefined {
  const element = valueForRef(doc, ref);
  if (!(element instanceof Y.XmlElement)) return;
  const ids: string[] = [];
  for (let item = element._start; item; item = item.right) {
    if (item.deleted || !item.countable) continue;
    if (item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlText) {
      for (let unit = item.content.type._start; unit; unit = unit.right) {
        if (unit.deleted || !unit.countable) continue;
        const text = unit.content instanceof Y.ContentString ? unit.content.str : undefined;
        for (let index = 0; index < unit.length; index++) ids.push(`${unit.id.client}:${unit.id.clock + index}:${text?.charCodeAt(index) ?? ""}`);
      }
    } else ids.push(`${item.id.client}:${item.id.clock}`);
  }
  return ids;
}

/** The code unit a text unit's identity records, or undefined for an inline element. */
const codeOf = (id: string) => id.split(":")[2] || undefined;

/**
 * Where each original unit is now. A unit that is still there is where it is. A run of units that is gone, but whose
 * surviving neighbours now enclose exactly the same characters, is those characters: an undo step can delete text and
 * insert equal text at the same place, and the display, which cannot tell, rightly shows no change.
 */
function positions(original: readonly string[], now: readonly string[]) {
  const index = new Map(now.map((id, at) => [id, at]));
  const result = new Map<number, number>();
  for (let at = 0; at < original.length;) {
    const found = index.get(original[at]);
    if (found !== undefined) {
      result.set(at, found);
      at++;
      continue;
    }
    let end = at;
    while (end < original.length && !index.has(original[end])) end++;
    const left = at > 0 ? result.get(at - 1)! + 1 : 0;
    const right = end < original.length ? index.get(original[end])! : now.length;
    if (right - left === end - at) {
      let same = true;
      for (let offset = 0; offset < end - at && same; offset++) {
        const code = codeOf(original[at + offset]);
        same = code !== undefined && code === codeOf(now[left + offset]);
      }
      if (same) for (let offset = 0; offset < end - at; offset++) result.set(at + offset, left + offset);
    }
    at = end;
  }
  return result;
}

/**
 * Where a caret placed at `offset` over `original` units must be now: before the character that was after it, or at
 * the end if it was at the end. Undefined once that character is gone: Swift then moves the caret by the patches,
 * which is safe (a caret is not an edit, and typing goes where it is shown), but no identity says where it belongs.
 */
export function caretNow(original: readonly string[], offset: number, now: readonly string[]): number | undefined {
  if (offset >= original.length) return now.length;
  return positions(original, now).get(offset);
}

/**
 * Where a target captured over `original` units must be now: a range covers exactly the characters it covered (null if
 * any of them was removed or something came between them, which Swift must refuse as a conflict); a caret sits before
 * the nearest character after it that is still there, where Swift's `after` mapping puts it.
 */
export function expectedSpan(original: readonly string[], from: number, to: number, now: readonly string[]): Span | null {
  const position = positions(original, now);
  if (from < to) {
    const first = position.get(from);
    if (first === undefined) return null;
    for (let at = from; at < to; at++) if (position.get(at) !== first + (at - from)) return null;
    return { from: first, to: first + (to - from) };
  }
  for (let at = from; at < original.length; at++) {
    const found = position.get(at);
    if (found !== undefined) return { from: found, to: found };
  }
  return { from: now.length, to: now.length };
}
