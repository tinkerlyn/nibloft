import type { Block as ModelBlock, DocumentProjection, Inline, ProjectedMark, TextChange, TextSplice } from "../../reuse/document";
import { blockColor, codeLanguageLabel, linkTarget, listMarker, type NumberingType } from "../read/model";
import {
  atom,
  characters,
  hardBreak,
  isAtom,
  plainText,
  sliceRuns,
  styleOf,
  type Atom,
  type Block,
  type BlockKind,
  type Callout,
  type Mark,
  type Operation,
  type Patch,
  type Run,
  type Snapshot,
  type Span,
  type ToggleFrame,
} from "../input/protocol";

/**
 * The adapter turns the model's guarded projection into the input's display blocks and projection changes into display
 * patches. Display offsets are model offsets: UTF-16 text, one unit per hard break or inline atom. In the display,
 * characters that end a line of stored text are hard breaks, and U+FFFC is an atom's only (`displayText`). It reads the
 * projection only; edits go through the controller and the model.
 */

/** Labels the adapter cannot compute from the projection alone. */
export interface Describe {
  /** A mention, date, page link, link chip or inline equation. */
  atom(inline: Pick<Extract<Inline, { kind: "inline-atom" }>, "name" | "attrs">): string;
  /** Where a link to a page leads, and what it shows of an item beside the label. */
  link?(inline: Pick<Extract<Inline, { kind: "inline-atom" }>, "name" | "attrs">): Omit<Atom, "kind" | "label"> | undefined;
  /** Inline content the model protects, inside the text block that holds it. */
  opaque(inline: Extract<Inline, { kind: "opaque-inline" }>, block: Extract<ModelBlock, { kind: "text-block" }>): string;
  /** A block the input cannot edit: the read view's name for it, an SF Symbol and up to three lines of its text. */
  card(block: ModelBlock): CardDescription;
  /**
   * What the labels depend on besides the projection, such as today's date and the page catalog: when the value
   * changes (compared with `Object.is`), every label is computed again.
   */
  version?(): unknown;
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

/** Which cards to describe again: every one, or those of contents blocks. */
export type CardScope = "all" | "contents";
const inScope = ({ block, model }: Entry, scope: CardScope) =>
  block.kind === "card" && (scope === "all" || (model?.kind === "opaque-block" && model.name === "tableOfContents"));

/** The one display block of a Document without blocks: it exists only in the display. */
export const PLACEHOLDER_REF = "nibloft:empty";

interface Frame {
  readonly quote: number;
  /** The enclosing callouts, without the marks of their first and last blocks. */
  readonly callouts?: readonly Callout[];
  readonly toggles?: readonly ToggleFrame[];
  /** On the title of a toggle: whether it is open, the level of the heading it shows as, and the text a closed one holds. */
  readonly toggle?: { readonly open: boolean; readonly level: unknown; readonly held?: string };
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
  /** Whether an atom label is among the entries, which a change of `Describe.version` invalidates. */
  readonly labels: boolean;
  readonly labelGeneration: number;
  /** Whether the block is or holds a toggle, on display or not, which opening or closing one invalidates. */
  readonly toggles: boolean;
  readonly openGeneration: number;
}

const sameItem = (a?: ItemPlace, b?: ItemPlace) =>
  a === b || (!!a && !!b && a.ref === b.ref && a.model === b.model && a.kind === b.kind && a.checked === b.checked && a.list === b.list && a.depth === b.depth);

const calloutKeys = ["ref", "emoji", "background", "quote", "depth", "first", "last"] as const;

const sameCallouts = (a: readonly Callout[] = [], b: readonly Callout[] = []) =>
  a === b || (a.length === b.length && a.every((callout, level) => calloutKeys.every((key) => callout[key] === b[level][key])));

const sameToggles = (a: readonly ToggleFrame[] = [], b: readonly ToggleFrame[] = []) =>
  a === b || (a.length === b.length && a.every(({ quote, callouts }, level) => quote === b[level].quote && callouts === b[level].callouts));

const sameFrame = (a: Frame, b: Frame) =>
  a.quote === b.quote &&
  sameCallouts(a.callouts, b.callouts) &&
  sameToggles(a.toggles, b.toggles) &&
  a.toggle?.open === b.toggle?.open &&
  a.toggle?.level === b.toggle?.level &&
  a.toggle?.held === b.toggle?.held &&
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

/** The address of a link chip, when it leads somewhere. */
function chipLink({ name, attrs }: { name: string; attrs: { readonly href?: unknown } }): { href?: string } {
  return name === "linkChip" && typeof attrs.href === "string" && linkTarget(attrs.href) ? { href: attrs.href } : {};
}

export const markKey = (mark: Mark) => (mark.type === "link" ? `link:${mark.href}` : "color" in mark ? `${mark.type}:${mark.color}` : mark.type);
const atomKey = ({ kind, label, href, page, item, spoken }: Atom) => JSON.stringify([kind, label, href, page, item?.key, item?.status?.name, item?.status?.color, item?.status?.group, spoken]);
const runKey = (run: Run) => (run.atom ? `\u0000${atomKey(run.atom)}` : (run.marks ?? []).map(markKey).join("|"));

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

/**
 * Stored text as the view can show it, at the same length. A character that would end the block's paragraph there breaks
 * the line: code has newline characters, and so has a line of text that a browser made of code. U+FFFC is an atom's.
 */
function displayText(text: string) {
  if (!/[\r\n\u2029\uFFFC]/.test(text)) return text;
  return text
    .replace(/\r(?=\n)/g, " ")
    .replace(/[\r\n\u2029]/g, hardBreak)
    .replaceAll(atom, "\uFFFD");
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
        const text = displayText(part.text);
        runs.push(marks.length ? { text, marks } : { text });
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
        runs.push({ text: atom, atom: { kind: "known", label: describe.atom(part), ...chipLink(part), ...describe.link?.(part) } });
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

/** A callout's blocks with its first and last ones marked, for the callout at `level` among those around them. */
function edged(entries: readonly Entry[], level: number): Entry[] {
  return entries.map((entry, index) => {
    const edge = { ...(index === 0 ? { first: true as const } : {}), ...(index === entries.length - 1 ? { last: true as const } : {}) };
    if (index > 0 && index < entries.length - 1) return entry;
    const callouts = entry.block.callouts!.map((callout, at) => (at === level ? { ...callout, ...edge } : callout));
    return { ...entry, block: { ...entry.block, callouts } };
  });
}

/** A toggle of the page, on display or not. */
interface Toggle {
  readonly ref: string;
  readonly title: string;
}

const isToggle = (block: ModelBlock): block is Extract<ModelBlock, { kind: "block" }> => block.kind === "block" && block.name === "details";
/** How many toggles that left the page the adapter remembers. */
const GONE_LIMIT = 100;
const noToggles: readonly Toggle[] = [];
const togglesByBlock = new WeakMap<ModelBlock, readonly Toggle[]>();

/** The toggles in a block, itself included, in the order of the page. */
function togglesIn(block: ModelBlock): readonly Toggle[] {
  if (block.kind !== "block") return noToggles;
  let found = togglesByBlock.get(block);
  if (!found) {
    const inside = block.children.flatMap(togglesIn);
    const title = block.children[0];
    const text = title?.kind === "text-block" ? title.inline.map((part) => (part.kind === "text" ? part.text : "")).join("") : "";
    found = isToggle(block) ? [{ ref: block.ref, title: text }, ...inside] : inside.length ? inside : noToggles;
    togglesByBlock.set(block, found);
  }
  return found;
}

/** The toggles around a block of the page, the outermost first; undefined for one that is not in it. */
function togglesAround(blocks: readonly ModelBlock[], ref: string): string[] | undefined {
  for (const block of blocks) {
    if (block.ref === ref) return [];
    const inside = block.kind === "block" ? togglesAround(block.children, ref) : undefined;
    // A title shows whether its toggle is open or not.
    if (inside) return isToggle(block) && block.children[0].ref !== ref ? [block.ref, ...inside] : inside;
  }
}

export interface UpdateOptions {
  /** The change is the person's own: a toggle that it brings is open. `new`: they made one just now, whatever was there before. */
  own?: "edit" | "new";
  /** Blocks that have to show, as the caret goes to them: the toggles around them open. */
  shows?: readonly string[];
}

export interface AdapterOptions {
  describe: Describe;
  /** The refs of the toggles that are open. The adapter keeps it up to date; none at first, as on the web. */
  open?: Set<string>;
  /** The display revision of the first snapshot. */
  revision?: number;
}

/**
 * One display per input view. `update` brings the display to a projection and returns the patch that does it, or
 * null when nothing visible changed. The display revision advances by one per patch; `modelRevision` is the model
 * revision the display shows. A batch must name the current display revision, so the controller applies it against
 * the model revision the display shows, after bringing the display up to date.
 *
 * Text patches name where text really changed: the controller passes every change set the binding publishes to
 * `record`, and their splices, which come from the identity of each unit, place each text operation.
 */
export class DisplayAdapter {
  private readonly describe: Describe;
  private readonly cache = new WeakMap<ModelBlock, Flattened>();
  private readonly inlines = new WeakMap<ModelBlock, { inlines: Inlines; labelGeneration: number }>();
  private cards = new WeakMap<ModelBlock, CardDescription>();
  private readonly open: Set<string>;
  private openGeneration = 0;
  /** The toggles of the projection shown last, those inside closed ones included. */
  private toggles: readonly Toggle[] = [];
  /** Toggles that left the page, the last ones: an undo can bring one back. */
  private readonly gone: Toggle[] = [];
  private generation = 0;
  private labelGeneration = 0;
  private labelVersion: unknown;
  private entries: readonly Entry[] = [];
  private byRef = new Map<string, Entry>();
  private displayRevision: number;
  private shownModelRevision = -1;
  /** Splices published since the display last changed, per text block, in publication order. */
  private pending = new Map<string, (readonly TextSplice[])[]>();
  /** Text blocks that changed without splices since the adapter was made: patched as a whole, and counted for tests. */
  unplacedTextChanges = 0;

  constructor(projection: DocumentProjection, { describe, open = new Set(), revision = 0 }: AdapterOptions) {
    this.describe = describe;
    this.open = open;
    this.toggles = projection.blocks.flatMap(togglesIn);
    this.labelVersion = describe.version?.();
    this.displayRevision = revision;
    this.entries = this.flatten(projection);
    for (const entry of this.entries) this.byRef.set(entry.block.ref, entry);
    this.shownModelRevision = projection.revision;
  }

  get revision() {
    return this.displayRevision;
  }

  get modelRevision() {
    return this.shownModelRevision;
  }

  /** Takes the text splices of a published change set; the next update places its text operations with them. */
  record(changes: readonly TextChange[]) {
    for (const { ref, splices } of changes) {
      let list = this.pending.get(ref);
      if (!list) this.pending.set(ref, (list = []));
      list.push(splices);
    }
  }

  /**
   * Brings the display to the projection of another binding of the same Document, such as one rebuilt from an
   * earlier state: refs survive, revisions start again, and splices recorded against the old binding no longer apply.
   */
  rebind(projection: DocumentProjection): Patch | null {
    this.pending.clear();
    this.shownModelRevision = -1;
    return this.update(projection);
  }

  snapshot(): Snapshot {
    return { revision: this.displayRevision, blocks: this.entries.map((entry) => entry.block) };
  }

  blocks(): readonly Block[] {
    return this.entries.map((entry) => entry.block);
  }

  /** How many blocks the display holds. */
  get size() {
    return this.entries.length;
  }

  entry(ref: string): Entry | undefined {
    return this.byRef.get(ref);
  }

  /** The display block after or before one, in display order. */
  neighbor(ref: string, step: 1 | -1): Entry | undefined {
    const index = this.entries.findIndex((entry) => entry.block.ref === ref);
    return index < 0 ? undefined : this.entries[index + step];
  }

  hasCards(only: CardScope = "all") {
    return this.entries.some((entry) => inScope(entry, only));
  }

  /** Brings the display to `projection`. */
  update(projection: DocumentProjection, { own, shows = [] }: UpdateOptions = {}): Patch | null {
    const relabel = this.checkLabels();
    const current = projection.revision === this.shownModelRevision;
    if (!current) this.followToggles(projection, own);
    const hidden = this.openAround(projection, shows);
    if (current && !relabel && !hidden) return null;
    return this.commit(this.flatten(projection), projection.revision);
  }

  // Toggles

  /** The toggles that are open, those inside closed ones included. */
  get openToggles(): readonly string[] {
    return this.toggles.filter(({ ref }) => this.open.has(ref)).map(({ ref }) => ref);
  }

  /** Opens or closes toggles of the page, and brings the display to `projection`. */
  disclose(projection: DocumentProjection, refs: readonly string[], open: boolean): Patch | null {
    const changing = refs.filter((ref) => this.open.has(ref) !== open);
    if (changing.length) {
      for (const ref of changing) {
        if (open) this.open.add(ref);
        else this.open.delete(ref);
      }
      this.openChanged();
      this.shownModelRevision = -1;
    }
    return this.update(projection);
  }

  /** The toggles that are closed, on display or inside another one. */
  get closedToggles(): readonly string[] {
    return this.toggles.filter(({ ref }) => !this.open.has(ref)).map(({ ref }) => ref);
  }

  /** The toggles around a block of the page, the outermost first; undefined for one that is not in it. */
  around(projection: DocumentProjection, ref: string) {
    return togglesAround(projection.blocks, ref);
  }

  private openChanged() {
    this.openGeneration++;
    // What a card says can have changed while a closed toggle hid it (`refreshCards`).
    this.cards = new WeakMap();
    this.generation++;
  }

  /**
   * An edit that moves a toggle, and an undo that brings one back, writes it again, under another ref: it is as open as it
   * was, found by its title. Any other new one is closed, unless it came with an edit of the person's own.
   */
  private followToggles(projection: DocumentProjection, own?: UpdateOptions["own"]) {
    const next = projection.blocks.flatMap(togglesIn);
    const previous = this.toggles;
    this.toggles = next;
    if (next.length === previous.length && next.every(({ ref }, index) => ref === previous[index].ref)) return;
    const refs = new Set(next.map(({ ref }) => ref));
    const known = new Set(previous.map(({ ref }) => ref));
    const gone = previous.filter(({ ref }) => !refs.has(ref));
    const take = (list: Toggle[], at: number) => (at < 0 ? undefined : list.splice(at, 1)[0]);
    let changed = false;
    for (const { ref, title } of next) {
      if (known.has(ref)) continue;
      const named = (toggle: Toggle) => toggle.title === title;
      const before = own === "new" ? undefined : (take(gone, gone.findIndex(named)) ?? take(this.gone, this.gone.findLastIndex(named)));
      if (!(before ? this.open.has(before.ref) : own)) continue;
      this.open.add(ref);
      changed = true;
    }
    this.gone.push(...gone);
    this.gone.splice(0, this.gone.length - GONE_LIMIT);
    if (changed) this.openChanged();
  }

  /** Opens the closed toggles around blocks; whether there were any. A block on display stays so: nothing hides it but `disclose`. */
  private openAround(projection: DocumentProjection, refs: readonly string[]) {
    const hidden = refs.filter((ref) => !this.byRef.has(ref));
    if (!hidden.length || this.toggles.every(({ ref }) => this.open.has(ref))) return false;
    const closed = hidden.flatMap((ref) => togglesAround(projection.blocks, ref) ?? []).filter((ref) => !this.open.has(ref));
    for (const ref of closed) this.open.add(ref);
    if (closed.length) this.openChanged();
    return closed.length > 0;
  }

  /** Whether the labels' inputs changed since the display was made; if so, every label is computed again. */
  private checkLabels() {
    const version = this.describe.version?.();
    if (Object.is(version, this.labelVersion)) return false;
    this.labelVersion = version;
    this.labelGeneration++;
    return true;
  }

  /**
   * Describes every card again: changes inside an opaque block leave its projected object, and so its card, as they
   * were. With "contents", only the cards of contents blocks, which list headings that stand elsewhere on the page.
   * Returns the patch for the previews that changed.
   */
  refreshCards(projection: DocumentProjection, only: CardScope = "all"): Patch | null {
    let changed = false;
    for (const entry of this.entries) {
      if (!inScope(entry, only) || !entry.model) continue;
      const description = this.describe.card(entry.model);
      const previous = this.cards.get(entry.model);
      if (previous && previous.label === description.label && previous.icon === description.icon && previous.preview === description.preview) continue;
      this.cards.set(entry.model, description);
      changed = true;
    }
    if (!changed) return this.update(projection);
    if (projection.revision !== this.shownModelRevision) this.followToggles(projection);
    this.generation++;
    this.checkLabels();
    return this.commit(this.flatten(projection), projection.revision);
  }

  private commit(next: readonly Entry[], modelRevision: number): Patch | null {
    const splices = this.pending;
    this.pending = new Map();
    const operations = this.diff(this.entries, next, splices);
    this.entries = next;
    this.shownModelRevision = modelRevision;
    if (!operations.length) return null;
    const patch: Patch = { base: this.displayRevision, revision: this.displayRevision + 1, operations };
    this.displayRevision++;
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
    if (
      cached &&
      sameFrame(cached.frame, frame) &&
      (!cached.cards || cached.generation === this.generation) &&
      (!cached.labels || cached.labelGeneration === this.labelGeneration) &&
      (!cached.toggles || cached.openGeneration === this.openGeneration)
    )
      return cached;
    const entries = this.compute(block, frame);
    // A closed toggle has the text of what it holds, and with it that of cards and labels.
    const toggles = togglesIn(block).length > 0;
    const flattened: Flattened = {
      frame,
      entries,
      cards: toggles || entries.some((entry) => entry.block.kind === "card"),
      generation: this.generation,
      labels: toggles || entries.some((entry) => entry.block.runs.some((run) => run.atom)),
      labelGeneration: this.labelGeneration,
      toggles,
      openGeneration: this.openGeneration,
    };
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
    if (block.name === "callout") {
      const { emoji, color: stored } = block.attrs;
      const { color = frame.color, background } = blockColor(stored);
      const callout: Callout = compact({
        ref: block.ref,
        emoji: typeof emoji === "string" && emoji ? emoji : undefined,
        background,
        quote: frame.quote || undefined,
        depth: frame.depth < 0 ? undefined : frame.depth,
      });
      const callouts = [...(frame.callouts ?? []), callout];
      for (const child of block.children) push(this.flattenBlock(child, { ...frame, ...inner, callouts, color, first: false, marker: undefined }));
      return edged(entries, callouts.length - 1);
    }
    if (block.name === "details") {
      const [title, content] = block.children;
      const { quote, callouts = [] } = frame;
      const toggles = [...(frame.toggles ?? []), compact({ quote: quote || undefined, callouts: callouts.length || undefined })];
      const color = textColor(block.attrs.color) ?? frame.color;
      const open = this.open.has(block.ref);
      const around = { ...frame, ...inner, toggles, color, first: false, marker: undefined };
      const held = content.kind === "block" ? content.children.map((child) => this.flattenBlock(child, { ...around, parent: content.ref })) : [];
      const text = open
        ? ""
        : plainText(
            held.flatMap(({ entries }) => entries.map((entry) => entry.block)),
            true,
          );
      push(this.flattenBlock(title, { ...around, toggle: { open, level: block.attrs.level, held: text || undefined } }));
      if (open) held.forEach(push);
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
    let cached = this.inlines.get(block);
    if (!cached || cached.labelGeneration !== this.labelGeneration) {
      cached = { inlines: inlineRuns(block, this.describe), labelGeneration: this.labelGeneration };
      this.inlines.set(block, cached);
    }
    const inline = cached.inlines;
    const { item } = frame;
    // The item's first paragraph carries its marker or checkbox; its later blocks are continuations.
    const head = frame.first ? item : undefined;
    const { toggle } = frame;
    const stored = toggle ? toggle.level : block.attrs.level;
    const level = stored === 2 || stored === 3 ? stored : 1;
    const heading = toggle ? !!toggle.level : block.name === "heading";
    const code = block.name === "codeBlock";
    const kind: BlockKind = head ? head.kind : heading ? (`heading${level}` as const) : code ? "codeBlock" : "paragraph";
    const align = block.attrs.textAlign;
    const { language } = block.attrs;
    const display: Block = compact({
      ref: block.ref,
      kind,
      depth: item ? item.depth : undefined,
      checked: head?.kind === "task" ? head.checked : undefined,
      quote: frame.quote || undefined,
      callouts: frame.callouts,
      toggles: frame.toggles,
      toggle: toggle && (toggle.open ? "open" : "closed"),
      marker: head ? frame.marker : undefined,
      continuation: item && !head ? true : undefined,
      align: align === "center" || align === "right" || align === "justify" ? align : undefined,
      // Code has the colour of code, whatever stands around it, as in the read view.
      color: code ? undefined : (textColor(block.attrs.color) ?? frame.color),
      label: code && typeof language === "string" ? (codeLanguageLabel(language) ?? undefined) : undefined,
      preview: toggle?.held,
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
      callouts: frame.callouts,
      toggles: frame.toggles,
      continuation: item ? true : undefined,
      label: card?.label,
      icon: card?.icon,
      preview: card?.preview || undefined,
      runs: [],
    });
    return { block: display, model: block, item, first: false, root: frame.root, parent: frame.parent };
  }

  // Diffing

  private diff(previous: readonly Entry[], next: readonly Entry[], splices: ReadonlyMap<string, readonly (readonly TextSplice[])[]>): Operation[] {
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
        const placed = splices.get(after.block.ref);
        const text = blockOperations(before.block, after.block, j, placed);
        if (text.unplaced) this.unplacedTextChanges++;
        operations.push(...text.operations);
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

const styleKeys = ["kind", "depth", "checked", "quote", "toggle", "marker", "continuation", "align", "color", "label", "icon", "preview"] as const;

export function sameStyle(a: Block, b: Block) {
  return styleKeys.every((key) => a[key] === b[key]) && sameCallouts(a.callouts, b.callouts) && sameToggles(a.toggles, b.toggles);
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

/** A text change in absolute terms: old units [oldFrom, oldTo) became new units [newFrom, newTo). */
interface Region {
  oldFrom: number;
  oldTo: number;
  newFrom: number;
  newTo: number;
}

type Step = { kind: "retain" | "remove" | "insert"; length: number };

function steps(splices: readonly TextSplice[]): Step[] {
  const result: Step[] = [];
  let cursor = 0;
  for (const { offset, removed, inserted } of splices) {
    if (offset > cursor) result.push({ kind: "retain", length: offset - cursor });
    if (removed) result.push({ kind: "remove", length: removed });
    if (inserted) result.push({ kind: "insert", length: inserted });
    cursor = offset + inserted;
  }
  return result;
}

/** Two changes as one: `first` turns text 0 into text 1 and `second` text 1 into text 2. Retains run on implicitly. */
function composeSteps(first: readonly Step[], second: readonly Step[]): Step[] {
  const result: Step[] = [];
  const push = (kind: Step["kind"], length: number) => {
    if (!length) return;
    const last = result.at(-1);
    if (last?.kind === kind) last.length += length;
    else result.push({ kind, length });
  };
  let i = 0;
  let j = 0;
  let aUsed = 0;
  let bUsed = 0;
  while (i < first.length || j < second.length) {
    const b = second[j];
    if (b?.kind === "insert") {
      push("insert", b.length);
      j++;
      continue;
    }
    const a = first[i];
    if (a?.kind === "remove") {
      push("remove", a.length);
      i++;
      continue;
    }
    if (!a && !b) break;
    const aLeft = a ? a.length - aUsed : Number.POSITIVE_INFINITY;
    const bLeft = b ? b.length - bUsed : Number.POSITIVE_INFINITY;
    const length = Math.min(aLeft, bLeft);
    const aKind = a?.kind ?? "retain";
    const bKind = b?.kind ?? "retain";
    if (aKind === "retain") push(bKind === "retain" ? "retain" : "remove", length);
    else if (bKind === "retain") push("insert", length);
    // Inserted by the first and removed by the second: nothing remains.
    if (a && (aUsed += length) === a.length) {
      i++;
      aUsed = 0;
    }
    if (b && (bUsed += length) === b.length) {
      j++;
      bUsed = 0;
    }
  }
  while (result.at(-1)?.kind === "retain") result.pop();
  return result;
}

/** Splices published one after another as ordered, separate regions of one change. */
export function composeSplices(lists: readonly (readonly TextSplice[])[]): Region[] {
  let composed: Step[] = [];
  for (const list of lists) composed = composeSteps(composed, steps(list));
  const regions: Region[] = [];
  let oldAt = 0;
  let newAt = 0;
  let open: Region | undefined;
  for (const step of composed) {
    if (step.kind === "retain") {
      open = undefined;
      oldAt += step.length;
      newAt += step.length;
      continue;
    }
    if (!open) regions.push((open = { oldFrom: oldAt, oldTo: oldAt, newFrom: newAt, newTo: newAt }));
    if (step.kind === "remove") open.oldTo = oldAt += step.length;
    else open.newTo = newAt += step.length;
  }
  return regions;
}

/** Regions widened to whole scalars on both sides and merged where they meet; `regions` are in order. */
function widen(a: string, b: string, regions: readonly Region[]): Region[] {
  const result: Region[] = [];
  for (const region of regions) {
    const next = { ...region };
    while ((splitsPair(a, next.oldFrom) || splitsPair(b, next.newFrom)) && next.oldFrom > 0 && next.newFrom > 0) {
      next.oldFrom--;
      next.newFrom--;
    }
    while ((splitsPair(a, next.oldTo) || splitsPair(b, next.newTo)) && next.oldTo < a.length && next.newTo < b.length) {
      next.oldTo++;
      next.newTo++;
    }
    const last = result.at(-1);
    if (last && next.oldFrom <= last.oldTo) {
      last.oldTo = Math.max(last.oldTo, next.oldTo);
      last.newTo = Math.max(last.newTo, next.newTo);
    } else result.push(next);
  }
  return result;
}

/** Calls `visit` with each stretch outside the regions, in both texts; false if their lengths do not match. */
function retained(a: string, b: string, regions: readonly Region[], visit: (oldAt: number, newAt: number, length: number) => void) {
  let oldAt = 0;
  let newAt = 0;
  for (const region of [...regions, { oldFrom: a.length, oldTo: a.length, newFrom: b.length, newTo: b.length }]) {
    if (region.oldFrom - oldAt !== region.newFrom - newAt || region.oldFrom < oldAt) return false;
    visit(oldAt, newAt, region.oldFrom - oldAt);
    oldAt = region.oldTo;
    newAt = region.newTo;
  }
  return true;
}

/**
 * The regions that turn `a` into `b`, widened to whole scalars and merged where they meet, or undefined if the splices
 * cannot account for the change. Text outside the splices kept its units, so where it differs, those same units hold
 * other text now (as when Yjs replaces the halves of a surrogate pair it splits with U+FFFD): each such stretch is a
 * region of its own, in place.
 */
function checkRegions(a: string, b: string, regions: readonly Region[]): Region[] | undefined {
  let result = widen(a, b, regions);
  const inPlace: Region[] = [];
  const counted = retained(a, b, result, (oldAt, newAt, length) => {
    for (let at = 0; at < length; at++) {
      if (a[oldAt + at] === b[newAt + at]) continue;
      const from = at;
      while (at < length && a[oldAt + at] !== b[newAt + at]) at++;
      inPlace.push({ oldFrom: oldAt + from, oldTo: oldAt + at, newFrom: newAt + from, newTo: newAt + at });
    }
  });
  if (!counted) return undefined;
  if (inPlace.length)
    result = widen(
      a,
      b,
      [...result, ...inPlace].sort((x, y) => x.oldFrom - y.oldFrom),
    );
  let equal = true;
  const valid = retained(a, b, result, (oldAt, newAt, length) => {
    if (a.slice(oldAt, oldAt + length) !== b.slice(newAt, newAt + length)) equal = false;
  });
  return valid && equal ? result : undefined;
}

/**
 * Operations that turn one display block into the next version of it, at display index `index`. Text operations come
 * first, in order, each in the coordinates the earlier ones leave; mark changes in unchanged text follow, in the
 * final coordinates. `unplaced` is true when text changed without splices that account for it, and the whole text
 * was replaced.
 */
function blockOperations(
  before: Block,
  after: Block,
  index: number,
  placed?: readonly (readonly TextSplice[])[],
): { operations: Operation[]; unplaced: boolean } {
  if (before === after) return { operations: [], unplaced: false };
  if (isAtom(before) || isAtom(after)) {
    if (before.kind !== after.kind) return { operations: [{ type: "replaceBlocks", index, count: 1, blocks: [after] }], unplaced: false };
    return {
      operations: sameStyle(before, after) ? [] : [{ type: "attributes", block: after.ref, range: { from: 0, to: 0 }, runs: [], style: styleOf(after) }],
      unplaced: false,
    };
  }
  const operations: Operation[] = [];
  const ref = after.ref;
  const a = characters(before.runs);
  const b = characters(after.runs);
  let regions = checkRegions(a, b, placed?.length ? composeSplices(placed) : []);
  const unplaced = !regions;
  // Without splices that account for the change, the whole text changed as far as the view can be told.
  if (!regions) regions = [{ oldFrom: 0, oldTo: a.length, newFrom: 0, newTo: b.length }];
  for (const region of regions) {
    operations.push({
      type: "replaceRuns",
      block: ref,
      range: { from: region.newFrom, to: region.newFrom + region.oldTo - region.oldFrom },
      runs: sliceRuns(after.runs, region.newFrom, region.newTo),
      protected: after.protected,
    });
  }
  // Marks that changed in text that stayed.
  let oldAt = 0;
  let newAt = 0;
  for (const region of [...regions, { oldFrom: a.length, oldTo: a.length, newFrom: b.length, newTo: b.length }]) {
    const shift = newAt - oldAt;
    const marks = region.oldFrom > oldAt ? markDifference(before.runs, after.runs, oldAt, region.oldFrom, shift) : undefined;
    if (marks) {
      const range = { from: marks.from + shift, to: marks.to + shift };
      operations.push({ type: "attributes", block: ref, range, runs: sliceRuns(after.runs, range.from, range.to) });
    }
    oldAt = region.oldTo;
    newAt = region.newTo;
  }
  if (!regions.length && !sameSpans(before.protected, after.protected))
    operations.push({ type: "replaceRuns", block: ref, range: { from: 0, to: 0 }, runs: [], protected: after.protected });
  if (!sameStyle(before, after)) operations.push({ type: "attributes", block: ref, range: { from: 0, to: 0 }, runs: [], style: styleOf(after) });
  return { operations, unplaced };
}
