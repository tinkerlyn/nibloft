import type { Block as ModelBlock, DocumentProjection, Inline, ProjectedMark } from "../../reuse/document";
import { blockColor, linkTarget, listMarker, type NumberingType } from "../read/model";
import {
  atom,
  characters,
  hardBreak,
  isAtom,
  sliceRuns,
  styleOf,
  type Block,
  type BlockKind,
  type Mark,
  type Operation,
  type Patch,
  type Run,
  type Snapshot,
  type Span,
} from "../input/protocol";

/**
 * The adapter turns the model's guarded projection into the input's display blocks and projection changes into display
 * patches. Display offsets are model offsets: UTF-16 text, one unit per hard break or inline atom. It reads the
 * projection only; edits go through the controller and the model.
 */

/** Labels the adapter cannot compute from the projection alone. */
export interface Describe {
  /** A mention, date, page link, link chip or inline equation. */
  atom(inline: Extract<Inline, { kind: "inline-atom" }>): string;
  /** Inline content the model protects, inside the text block that holds it. */
  opaque(inline: Extract<Inline, { kind: "opaque-inline" }>, block: Extract<ModelBlock, { kind: "text-block" }>): string;
  /** A block the input cannot edit: the read view's name for it, an SF Symbol and up to three lines of its text. */
  card(block: ModelBlock): CardDescription;
}

export interface CardDescription {
  readonly label: string;
  readonly icon?: string;
  readonly preview?: string;
}

export type ListKind = "bullet" | "ordered" | "task";

/** The list item a leaf belongs to: task, indent and outdent commands target it. */
export interface ItemPlace {
  readonly ref: string;
  readonly model: ModelBlock;
  readonly kind: ListKind;
  readonly checked: boolean;
  /** The list holding the item. */
  readonly list: string;
  readonly depth: number;
}

/** A display block and where it sits in the model. */
export interface Entry {
  readonly block: Block;
  /** The projected text block, divider or opaque block. Absent only for the empty Document's placeholder. */
  readonly model?: ModelBlock;
  /** The closest list item holding the block. */
  readonly item?: ItemPlace;
  /** The item's first paragraph, which carries its marker or checkbox. */
  readonly first: boolean;
  /** The root block holding it (itself at the root). */
  readonly root: string;
  /** The projected parent's ref; null at the root. */
  readonly parent: string | null;
}

/** The one display block of a Document without blocks: it exists only in the display. */
export const PLACEHOLDER_REF = "nibloft:empty";

interface Frame {
  readonly quote: number;
  /** List depth: -1 outside lists. */
  readonly depth: number;
  readonly item?: ItemPlace;
  readonly first: boolean;
  readonly marker?: string;
  readonly color?: string;
  readonly root: string;
  readonly parent: string | null;
}

interface Flattened {
  readonly frame: Frame;
  readonly entries: readonly Entry[];
  /** Whether a card is among the entries, which a card refresh invalidates. */
  readonly cards: boolean;
  readonly generation: number;
}

const sameItem = (a?: ItemPlace, b?: ItemPlace) =>
  a === b || (!!a && !!b && a.ref === b.ref && a.model === b.model && a.kind === b.kind && a.checked === b.checked && a.list === b.list && a.depth === b.depth);

const sameFrame = (a: Frame, b: Frame) =>
  a.quote === b.quote &&
  a.depth === b.depth &&
  a.first === b.first &&
  a.marker === b.marker &&
  a.color === b.color &&
  a.root === b.root &&
  a.parent === b.parent &&
  sameItem(a.item, b.item);

const textColor = (value: unknown) => blockColor(value).color;
const numbering = (value: unknown): NumberingType => (value === "a" || value === "A" || value === "i" || value === "I" ? value : "1");
const listKinds: Record<string, ListKind | undefined> = { bulletList: "bullet", orderedList: "ordered", taskList: "task" };

/** Drops undefined fields, so display blocks compare and serialize the same however they were made. */
function compact<T extends object>(value: T): T {
  const result: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) if (field !== undefined) result[key] = field;
  return result as T;
}

function displayMark(mark: ProjectedMark): Mark | undefined {
  switch (mark.type) {
    case "bold":
    case "italic":
    case "underline":
    case "strike":
    case "code":
      return { type: mark.type };
    case "link": {
      const href = mark.attrs.href;
      return typeof href === "string" && linkTarget(href) ? { type: "link", href } : undefined;
    }
    case "textColor":
      return typeof mark.attrs.color === "string" ? { type: "color", color: mark.attrs.color } : undefined;
    case "highlight": {
      // The web stores "yellow" and draws "yellow-bg"; an older value may already carry the suffix.
      const color = typeof mark.attrs.color === "string" ? mark.attrs.color.replace(/-bg$/, "") : "yellow";
      return { type: "highlight", color: color || "yellow" };
    }
  }
}

export const markKey = (mark: Mark) => (mark.type === "link" ? `link:${mark.href}` : "color" in mark ? `${mark.type}:${mark.color}` : mark.type);
const runKey = (run: Run) => (run.atom ? `\u0000${run.atom.kind}:${run.atom.label}` : (run.marks ?? []).map(markKey).join("|"));

/** Runs with adjacent text of the same marks merged: the form flattening produces, for comparing displays. */
export function normalizeRuns(runs: readonly Run[]): Run[] {
  const result: Run[] = [];
  for (const run of runs) {
    if (!run.text) continue;
    const last = result.at(-1);
    if (last && !last.atom && !run.atom && runKey(last) === runKey(run)) result[result.length - 1] = { ...last, text: last.text + run.text };
    else result.push(compact({ text: run.text, marks: run.marks?.length ? run.marks : undefined, atom: run.atom }));
  }
  return result;
}

/** A display block in canonical form, for comparing a display replica with a fresh flattening. */
export function normalizeBlock(block: Block): Block {
  return compact({ ...block, runs: normalizeRuns(block.runs), protected: block.protected?.length ? block.protected : undefined });
}

interface Inlines {
  readonly runs: readonly Run[];
  readonly protected?: readonly Span[];
}

/** Display offsets equal model offsets: text keeps its UTF-16 length, a hard break or inline atom takes one unit. */
function inlineRuns(block: Extract<ModelBlock, { kind: "text-block" }>, describe: Describe): Inlines {
  const runs: Run[] = [];
  const spans: Span[] = [];
  const protect = (from: number, to: number, merge: boolean) => {
    const last = spans.at(-1);
    if (merge && last && last.to === from) spans[spans.length - 1] = { from: last.from, to };
    else spans.push({ from, to });
  };
  let previousText = false;
  for (const part of block.inline) {
    switch (part.kind) {
      case "text": {
        const marks = part.marks.flatMap((mark) => displayMark(mark) ?? []);
        runs.push(marks.length ? { text: part.text, marks } : { text: part.text });
        // Protected text of one shared text type is one span; an inline atom keeps its own.
        if (part.protected) protect(part.from, part.to, previousText);
        previousText = !!part.protected;
        break;
      }
      case "hard-break":
        runs.push({ text: hardBreak });
        previousText = false;
        break;
      case "inline-atom":
        runs.push({ text: atom, atom: { kind: "known", label: describe.atom(part) } });
        previousText = false;
        break;
      case "opaque-inline":
        // An empty protected text type occupies no offset: it shows as an empty span the model guards.
        if (part.from < part.to) runs.push({ text: atom, atom: { kind: "opaque", label: describe.opaque(part, block) } });
        protect(part.from, part.to, false);
        previousText = false;
        break;
    }
  }
  return { runs: normalizeRuns(runs), protected: spans.length ? spans : undefined };
}

export interface AdapterOptions {
  describe: Describe;
  /** The display revision of the first snapshot. */
  revision?: number;
}

/**
 * One display per input view. `update` brings the display to a projection and returns the patch that does it, or
 * null when nothing visible changed. The display revision advances by one per patch; `modelRevision` is the model
 * revision the display shows, the one to pass to `apply`.
 */
export class DisplayAdapter {
  private readonly describe: Describe;
  private readonly cache = new WeakMap<ModelBlock, Flattened>();
  private readonly inlines = new WeakMap<ModelBlock, Inlines>();
  private readonly cards = new WeakMap<ModelBlock, CardDescription>();
  private generation = 0;
  private entries: readonly Entry[] = [];
  private byRef = new Map<string, Entry>();
  private displayRevision: number;
  private shownModelRevision = -1;
  /** Which model revision each recent display revision shows. */
  private readonly shown = new Map<number, number>();

  constructor(projection: DocumentProjection, { describe, revision = 0 }: AdapterOptions) {
    this.describe = describe;
    this.displayRevision = revision;
    this.entries = this.flatten(projection);
    for (const entry of this.entries) this.byRef.set(entry.block.ref, entry);
    this.record(projection.revision);
  }

  get revision() {
    return this.displayRevision;
  }

  get modelRevision() {
    return this.shownModelRevision;
  }

  /** The model revision a display revision showed, while it is recent. */
  modelRevisionFor(displayRevision: number): number | undefined {
    return this.shown.get(displayRevision);
  }

  snapshot(): Snapshot {
    return { revision: this.displayRevision, blocks: this.entries.map((entry) => entry.block) };
  }

  blocks(): readonly Block[] {
    return this.entries.map((entry) => entry.block);
  }

  entry(ref: string): Entry | undefined {
    return this.byRef.get(ref);
  }

  /** The display block after or before one, in display order. */
  neighbor(ref: string, step: 1 | -1): Entry | undefined {
    const index = this.entries.findIndex((entry) => entry.block.ref === ref);
    return index < 0 ? undefined : this.entries[index + step];
  }

  hasCards() {
    return this.entries.some((entry) => entry.block.kind === "card");
  }

  /** Brings the display to `projection`. */
  update(projection: DocumentProjection): Patch | null {
    if (projection.revision === this.shownModelRevision) return null;
    const next = this.flatten(projection);
    return this.commit(next, projection.revision);
  }

  /**
   * Describes every card again: changes inside an opaque block leave its projected object, and so its card, as they
   * were. Returns the patch for the previews that changed.
   */
  refreshCards(projection: DocumentProjection): Patch | null {
    let changed = false;
    for (const entry of this.entries) {
      if (entry.block.kind !== "card" || !entry.model) continue;
      const description = this.describe.card(entry.model);
      const previous = this.cards.get(entry.model);
      if (previous && previous.label === description.label && previous.icon === description.icon && previous.preview === description.preview) continue;
      this.cards.set(entry.model, description);
      changed = true;
    }
    if (!changed) return this.update(projection);
    this.generation++;
    return this.commit(this.flatten(projection), projection.revision);
  }

  private record(modelRevision: number) {
    this.shownModelRevision = modelRevision;
    this.shown.set(this.displayRevision, modelRevision);
    if (this.shown.size > 64) this.shown.delete(this.shown.keys().next().value!);
  }

  private commit(next: readonly Entry[], modelRevision: number): Patch | null {
    const operations = this.diff(this.entries, next);
    this.entries = next;
    if (!operations.length) {
      this.record(modelRevision);
      return null;
    }
    const patch: Patch = { base: this.displayRevision, revision: this.displayRevision + 1, operations };
    this.displayRevision++;
    this.record(modelRevision);
    return patch;
  }

  // Flattening

  private flatten(projection: DocumentProjection): readonly Entry[] {
    if (!projection.blocks.length) {
      return [{ block: { ref: PLACEHOLDER_REF, kind: "paragraph", runs: [] }, first: false, root: PLACEHOLDER_REF, parent: null }];
    }
    const entries: Entry[] = [];
    for (const block of projection.blocks) {
      for (const entry of this.flattenBlock(block, { quote: 0, depth: -1, first: false, root: block.ref, parent: null }).entries) entries.push(entry);
    }
    return entries;
  }

  private flattenBlock(block: ModelBlock, frame: Frame): Flattened {
    const cached = this.cache.get(block);
    if (cached && sameFrame(cached.frame, frame) && (!cached.cards || cached.generation === this.generation)) return cached;
    const entries = this.compute(block, frame);
    const flattened: Flattened = { frame, entries, cards: entries.some((entry) => entry.block.kind === "card"), generation: this.generation };
    this.cache.set(block, flattened);
    return flattened;
  }

  private compute(block: ModelBlock, frame: Frame): readonly Entry[] {
    if (block.kind === "text-block") return [this.leaf(block, frame)];
    if (block.kind === "opaque-block") return [this.atomBlock(block, "card", frame)];
    if (block.name === "horizontalRule") return [this.atomBlock(block, "divider", frame)];
    const entries: Entry[] = [];
    const push = (flattened: Flattened) => {
      for (const entry of flattened.entries) entries.push(entry);
    };
    const inner = { root: frame.root, parent: block.ref };
    if (block.name === "blockquote") {
      const color = textColor(block.attrs.color) ?? frame.color;
      for (const child of block.children)
        push(this.flattenBlock(child, { ...frame, ...inner, quote: frame.quote + 1, color, first: false, marker: undefined }));
      return entries;
    }
    const kind = listKinds[block.name];
    if (kind) {
      const depth = frame.depth + 1;
      const start = typeof block.attrs.start === "number" && Number.isSafeInteger(block.attrs.start) ? block.attrs.start : 1;
      const type = numbering(block.attrs.type);
      block.children.forEach((child, index) => {
        const marker = kind === "bullet" ? "•" : kind === "ordered" ? listMarker(type, start + index) : undefined;
        if (child.kind !== "block" || (child.name !== "listItem" && child.name !== "taskItem")) {
          // An item the model protects shows as a card in its place.
          push(this.flattenBlock(child, { ...frame, ...inner, depth, first: false, marker: undefined }));
          return;
        }
        const item: ItemPlace = { ref: child.ref, model: child, kind, checked: child.attrs.checked === true, list: block.ref, depth };
        push(this.flattenBlock(child, { ...frame, ...inner, depth, item, marker, first: false }));
      });
      return entries;
    }
    if (block.name === "listItem" || block.name === "taskItem") {
      const color = textColor(block.attrs.color) ?? frame.color;
      block.children.forEach((child, index) =>
        push(
          this.flattenBlock(child, {
            ...frame,
            root: frame.root,
            parent: block.ref,
            color,
            first: index === 0,
            marker: index === 0 ? frame.marker : undefined,
          }),
        ),
      );
      return entries;
    }
    // Every known container is handled above; anything else shows as a card rather than disappearing.
    return [this.atomBlock(block, "card", frame)];
  }

  private leaf(block: Extract<ModelBlock, { kind: "text-block" }>, frame: Frame): Entry {
    let inline = this.inlines.get(block);
    if (!inline) this.inlines.set(block, (inline = inlineRuns(block, this.describe)));
    const { item } = frame;
    // The item's first paragraph carries its marker or checkbox; its later blocks are continuations.
    const head = frame.first ? item : undefined;
    const level = block.attrs.level === 2 || block.attrs.level === 3 ? block.attrs.level : 1;
    const kind: BlockKind = head ? head.kind : block.name === "heading" ? (`heading${level}` as const) : "paragraph";
    const align = block.attrs.textAlign;
    const display: Block = compact({
      ref: block.ref,
      kind,
      depth: item ? item.depth : undefined,
      checked: head?.kind === "task" ? head.checked : undefined,
      quote: frame.quote || undefined,
      marker: head ? frame.marker : undefined,
      continuation: item && !head ? true : undefined,
      align: align === "center" || align === "right" || align === "justify" ? align : undefined,
      color: textColor(block.attrs.color) ?? frame.color,
      runs: inline.runs,
      protected: inline.protected,
    });
    return { block: display, model: block, item, first: !!head, root: frame.root, parent: frame.parent };
  }

  private atomBlock(block: ModelBlock, kind: "card" | "divider", frame: Frame): Entry {
    let card: CardDescription | undefined;
    if (kind === "card") {
      card = this.cards.get(block);
      if (!card) this.cards.set(block, (card = this.describe.card(block)));
    }
    const { item } = frame;
    const display: Block = compact({
      ref: block.ref,
      kind,
      depth: item ? item.depth : undefined,
      quote: frame.quote || undefined,
      continuation: item ? true : undefined,
      label: card?.label,
      icon: card?.icon,
      preview: card?.preview || undefined,
      runs: [],
    });
    return { block: display, model: block, item, first: false, root: frame.root, parent: frame.parent };
  }

  // Diffing

  private diff(previous: readonly Entry[], next: readonly Entry[]): Operation[] {
    let start = 0;
    while (start < previous.length && start < next.length && previous[start] === next[start]) start++;
    let oldEnd = previous.length;
    let newEnd = next.length;
    while (oldEnd > start && newEnd > start && previous[oldEnd - 1] === next[newEnd - 1]) {
      oldEnd--;
      newEnd--;
    }
    if (start === oldEnd && start === newEnd) return [];
    const oldMiddle = previous.slice(start, oldEnd);
    const newMiddle = next.slice(start, newEnd);
    for (const entry of oldMiddle) this.byRef.delete(entry.block.ref);
    for (const entry of newMiddle) this.byRef.set(entry.block.ref, entry);
    const oldRefs = new Set(oldMiddle.map((entry) => entry.block.ref));
    const newRefs = new Set(newMiddle.map((entry) => entry.block.ref));
    const operations: Operation[] = [];
    let spliceAt = -1;
    let removed = 0;
    let inserted: Block[] = [];
    const flush = () => {
      if (removed || inserted.length) operations.push({ type: "replaceBlocks", index: spliceAt, count: removed, blocks: inserted });
      spliceAt = -1;
      removed = 0;
      inserted = [];
    };
    let i = start;
    let j = start;
    while (i < oldEnd || j < newEnd) {
      const before = i < oldEnd ? previous[i] : undefined;
      const after = j < newEnd ? next[j] : undefined;
      if (before && after && before.block.ref === after.block.ref) {
        flush();
        operations.push(...blockOperations(before.block, after.block, j));
        i++;
        j++;
      } else if (before && !newRefs.has(before.block.ref)) {
        if (spliceAt < 0) spliceAt = j;
        removed++;
        i++;
      } else if (after && !oldRefs.has(after.block.ref)) {
        if (spliceAt < 0) spliceAt = j;
        inserted.push(after.block);
        j++;
      } else {
        // Surviving Yjs siblings never reorder, so this does not happen; replace the whole changed stretch if it does.
        return [{ type: "replaceBlocks", index: start, count: oldEnd - start, blocks: newMiddle.map((entry) => entry.block) }];
      }
    }
    flush();
    return operations;
  }
}

const styleKeys = ["kind", "depth", "checked", "quote", "marker", "continuation", "align", "color", "label", "icon", "preview"] as const;

export function sameStyle(a: Block, b: Block) {
  return styleKeys.every((key) => a[key] === b[key]);
}

function sameSpans(a?: readonly Span[], b?: readonly Span[]) {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((span, index) => span.from === right[index].from && span.to === right[index].to);
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;
const splitsPair = (text: string, offset: number) =>
  offset > 0 && offset < text.length && isHigh(text.charCodeAt(offset - 1)) && isLow(text.charCodeAt(offset));

/** The first and last offset (exclusive) in [from, to) where the runs' marks or atoms differ, for equal characters. */
function markDifference(a: readonly Run[], b: readonly Run[], from: number, to: number, shift = 0): Span | undefined {
  const keys = (runs: readonly Run[]) => {
    const result: { from: number; to: number; key: string }[] = [];
    let offset = 0;
    for (const run of runs) {
      result.push({ from: offset, to: offset + run.text.length, key: runKey(run) });
      offset += run.text.length;
    }
    return result;
  };
  const left = keys(a);
  const right = keys(b);
  let first = -1;
  let last = -1;
  let x = 0;
  let y = 0;
  for (let offset = from; offset < to;) {
    while (x < left.length && left[x].to <= offset) x++;
    while (y < right.length && right[y].to <= offset + shift) y++;
    const l = left[x];
    const r = right[y];
    if (!l || !r) break;
    const end = Math.min(to, l.to, r.to - shift);
    if (l.key !== r.key) {
      if (first < 0) first = offset;
      last = end;
    }
    offset = end;
  }
  return first < 0 ? undefined : { from: first, to: last };
}

/** Operations that turn one display block into the next version of it, at display index `index`. */
function blockOperations(before: Block, after: Block, index: number): Operation[] {
  if (before === after) return [];
  if (isAtom(before) || isAtom(after)) {
    if (before.kind !== after.kind) return [{ type: "replaceBlocks", index, count: 1, blocks: [after] }];
    return sameStyle(before, after) ? [] : [{ type: "attributes", block: after.ref, range: { from: 0, to: 0 }, runs: [], style: styleOf(after) }];
  }
  const operations: Operation[] = [];
  const ref = after.ref;
  const a = characters(before.runs);
  const b = characters(after.runs);
  if (a === b) {
    const marks = markDifference(before.runs, after.runs, 0, a.length);
    if (marks) operations.push({ type: "attributes", block: ref, range: marks, runs: sliceRuns(after.runs, marks.from, marks.to) });
    if (!sameSpans(before.protected, after.protected))
      operations.push({ type: "replaceRuns", block: ref, range: { from: 0, to: 0 }, runs: [], protected: after.protected });
  } else {
    const limit = Math.min(a.length, b.length);
    let prefix = 0;
    while (prefix < limit && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
    while (splitsPair(a, prefix) || splitsPair(b, prefix)) prefix--;
    let suffix = 0;
    while (suffix < limit - prefix && a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)) suffix++;
    while (suffix > 0 && (splitsPair(a, a.length - suffix) || splitsPair(b, b.length - suffix))) suffix--;
    const head = markDifference(before.runs, after.runs, 0, prefix);
    if (head) operations.push({ type: "attributes", block: ref, range: head, runs: sliceRuns(after.runs, head.from, head.to) });
    operations.push({
      type: "replaceRuns",
      block: ref,
      range: { from: prefix, to: a.length - suffix },
      runs: sliceRuns(after.runs, prefix, b.length - suffix),
      protected: after.protected,
    });
    // The tail compares old offsets with new ones shifted by the length change, then speaks in new offsets.
    const shift = b.length - a.length;
    const tail = markDifference(before.runs, after.runs, a.length - suffix, a.length, shift);
    if (tail) {
      const range = { from: tail.from + shift, to: tail.to + shift };
      operations.push({ type: "attributes", block: ref, range, runs: sliceRuns(after.runs, range.from, range.to) });
    }
  }
  if (!sameStyle(before, after)) operations.push({ type: "attributes", block: ref, range: { from: 0, to: 0 }, runs: [], style: styleOf(after) });
  return operations;
}
