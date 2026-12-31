import type { StatusGroup } from "../../reuse/database";

export type BlockRef = string;

export interface Point {
  readonly block: BlockRef;
  readonly offset: number;
}

export interface Selection {
  readonly from: Point;
  readonly to: Point;
}

export interface Span {
  readonly from: number;
  readonly to: number;
}

export type Mark =
  | { readonly type: "bold" | "italic" | "underline" | "strike" | "code" }
  | { readonly type: "link"; readonly href: string }
  | { readonly type: "color" | "highlight"; readonly color: string };

/** An inline atom: a mention, date, page link, link chip or inline equation (`known`), or content the model protects. */
export interface Atom {
  readonly kind: "known" | "opaque";
  readonly label: string;
  /** Link chips: the address, which the view offers to open or to show as a link. Links to pages: the page's address here. */
  readonly href?: string;
  /** A link to a page or an item. A tap opens it where the text is only read, and it can't be shown as a link. */
  readonly page?: true;
  /** A link to an item: its key, with which the label begins, and its status. */
  readonly item?: AtomItem;
  /** What VoiceOver reads where that is not the label. */
  readonly spoken?: string;
}

export interface AtomItem {
  readonly key: string;
  readonly status?: { readonly name: string; readonly color: string; readonly group: StatusGroup };
}

/** A run of text. An atom run is exactly one U+FFFC; U+FFFC appears nowhere else. */
export interface Run {
  readonly text: string;
  readonly marks?: readonly Mark[];
  readonly atom?: Atom;
}

/** Text blocks, then the atom blocks: a divider drawn as a rule, and a card for a block the input cannot edit. */
export type BlockKind = TextBlockType | "divider" | "card";
export type TextBlockType = "paragraph" | "heading1" | "heading2" | "heading3" | "bullet" | "ordered" | "task" | "codeBlock";
export type Align = "left" | "center" | "right" | "justify";

/** One callout around a block. Neighbouring blocks with the same `ref` at the same place share one box. */
export interface Callout {
  readonly ref: BlockRef;
  /** Absent for a callout without one. */
  readonly emoji?: string;
  /** A palette colour name for the box; absent for the usual fill. */
  readonly background?: string;
  /** The quotes and the list nesting (from 0) around the callout, which indent its box. */
  readonly quote?: number;
  readonly depth?: number;
  /** On the callout's first block, which shows the emoji, and on its last one. */
  readonly first?: true;
  readonly last?: true;
}

/** A toggle around a block, or the one whose title the block is. The quotes and callouts around it tell what it indents. */
export interface ToggleFrame {
  readonly quote?: number;
  readonly callouts?: number;
}

export interface BlockStyle {
  readonly kind: BlockKind;
  /** List nesting, from 0. */
  readonly depth?: number;
  readonly checked?: boolean;
  /** The number of enclosing quotes; one bar is drawn per quote. */
  readonly quote?: number;
  /** The enclosing callouts, the outermost first. */
  readonly callouts?: readonly Callout[];
  /** The toggles the block belongs to, the outermost first: each indents it by the arrow's column. A title counts its own. */
  readonly toggles?: readonly ToggleFrame[];
  /** On the title of a toggle, which shows the arrow: whether what the toggle holds is on display, below the title. */
  readonly toggle?: "open" | "closed";
  /** The list marker text ("•", "3.", "c."), computed in JavaScript. Absent on to-dos, which draw a checkbox. */
  readonly marker?: string;
  /** A later paragraph or heading of a list item: indented like the item, without a marker. */
  readonly continuation?: boolean;
  readonly align?: Align;
  /** A palette colour name for the block's text. */
  readonly color?: string;
  /**
   * Cards: the read view's name for the block, an SF Symbol and up to three lines of its text. A code block's label is its
   * language, absent for plain text. `preview` on the title of a closed toggle: all the text it holds, for a copy.
   */
  readonly label?: string;
  readonly icon?: string;
  readonly preview?: string;
}

export interface Block extends BlockStyle {
  readonly ref: BlockRef;
  readonly runs: readonly Run[];
  readonly protected?: readonly Span[];
}

export interface Snapshot {
  readonly revision: number;
  readonly blocks: readonly Block[];
}

export type Operation =
  | { readonly type: "replaceBlocks"; readonly index: number; readonly count: number; readonly blocks: readonly Block[] }
  | { readonly type: "replaceRuns"; readonly block: BlockRef; readonly range: Span; readonly runs: readonly Run[]; readonly protected?: readonly Span[] }
  | { readonly type: "attributes"; readonly block: BlockRef; readonly range: Span; readonly runs: readonly Run[]; readonly style?: BlockStyle };

export interface Patch {
  readonly base: number;
  readonly revision: number;
  readonly operations: readonly Operation[];
}

export type BlockFormat = Exclude<TextBlockType, "codeBlock"> | "quote" | "callout" | "indent" | "outdent";

export type Edit =
  | { readonly type: "insert"; readonly at: Point; readonly text: string }
  | { readonly type: "delete"; readonly range: Selection }
  | { readonly type: "replace"; readonly range: Selection; readonly text: string }
  | { readonly type: "split" | "joinBackward" | "joinForward" | "indent" | "outdent" | "toggleTask" | "toggleCallout" | "toggleDetails"; readonly at: Point }
  /** In a code block: Tab and Shift-Tab, and Shift-Return, which goes on below it. Return is a `split` there too. */
  | { readonly type: "indentCode" | "outdentCode"; readonly range: Selection }
  | { readonly type: "exitCode"; readonly at: Point }
  | { readonly type: "toggleMark"; readonly range: Selection; readonly mark: Mark }
  | { readonly type: "setLink"; readonly range: Selection; readonly href?: string | null }
  /** `fragment`, `html`: the same with its structure, where a Nibloft editor copied it, as the pasteboard has it (`copied`). */
  | { readonly type: "paste"; readonly range: Selection; readonly text: string; readonly fragment?: string; readonly html?: string }
  | { readonly type: "deleteBlock"; readonly block: BlockRef }
  /** The blocks or list items the selection covers change places with the one above or below them, and stay selected. */
  | { readonly type: "moveBlock"; readonly range: Selection; readonly direction: "up" | "down" }
  | { readonly type: "setBlockType"; readonly at: Point; readonly blockType: TextBlockType }
  | { readonly type: "insertBlock"; readonly at: Point; readonly blockType: "divider" | "quote" }
  /**
   * Over several blocks: what `setBlockType`, a quote, `toggleCallout`, `indent` and `outdent` are at a caret. In a comment
   * also at a caret, and also for code: made of the lines, or taken from them.
   */
  | { readonly type: "formatBlocks"; readonly range: Selection; readonly format: BlockFormat | "codeBlock" }
  /**
   * What was chosen in the "@" list, in place of the "@" and the word typed after it, or in place of a key. `expected`: those characters, as the
   * view showed them; `inline`: the node (`InlineNode`) as JSON, which the view passes on unread.
   */
  | { readonly type: "insertInline"; readonly range: Selection; readonly expected: string; readonly inline: string }
  /** The link at a point, or just before it, as a chip, or the chip there as a link again. */
  | { readonly type: "showLinkAs"; readonly at: Point; readonly style: "chip" | "link" }
  | { readonly type: "undo" | "redo" };

export interface EditIntent {
  readonly revision: number;
  readonly sequence: number;
  readonly edit: Edit;
}

export interface BatchMember {
  readonly sequence: number;
  readonly edit: Edit;
}

/**
 * Every request queued while the previous batch was in flight. Members target the state left by the earlier members,
 * starting from `revision`. Text edits inside one block come first, followed by at most one other edit.
 */
export interface EditBatch {
  readonly revision: number;
  readonly edits: readonly BatchMember[];
}

export interface SelectionIntent {
  readonly revision: number;
  readonly selection: Selection;
  /** The text has the keyboard's focus: the selection is where the person works, not only where it was left. */
  readonly focused?: boolean;
}

export interface CompositionEvent {
  readonly phase: "begin" | "update" | "end";
  readonly revision: number;
  readonly target: Selection;
  readonly markedLength: number;
}

/**
 * `changed`: someone else changed one of the blocks an edit over several of them was for. `range-too-large`: such an edit
 * deletes more than undo could bring back. `closed`: it would change what a closed toggle holds, which nobody sees.
 */
export type Refusal =
  | "stale"
  | "conflict"
  | "changed"
  | "protected"
  | "closed"
  | "invalid-range"
  | "invalid-text"
  | "unsupported"
  | "undo-unavailable"
  | "too-large"
  | "range-too-large"
  | "read-only";

/** Why an edit is refused, and what to call the block in the way, if the refusal is about one (`blockName`). */
export interface Refused {
  readonly reason: Refusal;
  readonly name?: string;
}

export type Acknowledgment =
  | { readonly sequence: number; readonly status: "applied"; readonly patch?: Patch; readonly selection?: Selection }
  | ({ readonly sequence: number; readonly status: "refused" } & Refused);

export type Delivery =
  | { readonly type: "remote"; readonly patch: Patch }
  | { readonly type: "acks"; readonly acks: readonly Acknowledgment[] }
  | { readonly type: "snapshot"; readonly snapshot: Snapshot }
  /**
   * What a `copy` event asked for: the content with its structure, for this app and as HTML for the web's editor and other
   * apps. Neither where there is none, or, `stale`, when the display has changed since.
   */
  | { readonly type: "copied"; readonly id: number; readonly fragment?: string; readonly html?: string; readonly stale?: true }
  | { readonly type: "state"; readonly canUndo: boolean; readonly canRedo: boolean };

/**
 * The "@" the person typed and the word after it up to the caret, or a key the caret is at, for the list to choose from, and where the "@" stands
 * in the view, in points: the list goes under its line or above it. `bottom`: where the keyboard begins to cover the view.
 */
export interface MentionQuery {
  /** Another number for each "@": a choice names the one it was made for. */
  readonly id: number;
  readonly query: string;
  /** The caret is at a key (WEB-12), which `query` is: the item it names is offered in its place. */
  readonly key?: true;
  readonly x: number;
  readonly top: number;
  readonly height: number;
  readonly bottom: number;
}
/** The keys the view gives to the list while it shows choices (`setListOpen`): the arrows, Return or Tab, and Escape. */
export type ListKey = "up" | "down" | "choose" | "close";

export type InputEvent =
  | ({ readonly type: "edits" } & EditBatch)
  | { readonly type: "selection"; readonly selectionIntent: SelectionIntent }
  /** The person copied or cut: the text is on the pasteboard already, and `copied` adds the structure. `id`: which copy it was. */
  | { readonly type: "copy"; readonly id: number; readonly revision: number; readonly range: Selection }
  | { readonly type: "composition"; readonly event: CompositionEvent }
  | ({ readonly type: "refused" } & Refused)
  | { readonly type: "resync" }
  | { readonly type: "open"; readonly block: BlockRef }
  /** The arrow of a toggle, whose title `block` is. No edit: it works on a page nobody may edit, too. */
  | { readonly type: "disclose"; readonly block: BlockRef; readonly open: boolean }
  /** Find on the page began or ended: it looks in closed toggles as well. `block`: where the selection is at its end. */
  | { readonly type: "find"; readonly active: boolean; readonly block?: BlockRef }
  | { readonly type: "openLink"; readonly href: string }
  /** Without `mention`, none is being typed any more: the list closes. */
  | { readonly type: "mention"; readonly mention?: MentionQuery }
  | { readonly type: "listKey"; readonly key: ListKey }
  | { readonly type: "scroll"; readonly offset: number }
  /** A comment: Return or Command-Return sends it, Escape leaves it, and `offset` is how tall its text is, in points. */
  | { readonly type: "submit" | "cancel" }
  /** A comment that takes files: there are some to paste, and no text. */
  | { readonly type: "pasteFiles" }
  | { readonly type: "height"; readonly offset: number }
  | { readonly type: "timing"; readonly sequence: number; readonly milliseconds: number };

export const atom = "\uFFFC";
/** A line break in a block: a hard break, or a newline character, which code has. */
export const hardBreak = "\u2028";
export const characters = (runs: readonly Run[]) => runs.map((run) => run.text).join("");
export const blockText = (block: Block) => (isAtom(block) ? atom : characters(block.runs));
export const isAtom = (block: Pick<Block, "kind">) => block.kind === "card" || block.kind === "divider";
export const isList = (block: Pick<Block, "kind">) => block.kind === "bullet" || block.kind === "ordered" || block.kind === "task";
export const at = (point: Point): Selection => ({ from: point, to: point });

/** What a refusal calls a block: a card's label, or how its text starts. Swift's `InputBlock.name`. */
export function blockName(block: Block): string | undefined {
  if (block.kind === "card") return block.label;
  const text = [...plainText([block]).trim()];
  return text.length > 40 ? `${text.slice(0, 40).join("").trimEnd()}…` : text.join("") || undefined;
}

/** Text edits inside one block: the members a batch may hold before its last one. */
export function textEditBlock(edit: Edit): BlockRef | undefined {
  if (edit.type === "insert") return edit.at.block;
  if (edit.type !== "delete" && edit.type !== "replace") return;
  return edit.range.from.block === edit.range.to.block ? edit.range.from.block : undefined;
}

export function scalarBoundary(text: string, offset: number): boolean {
  if (!Number.isInteger(offset) || offset < 0 || offset > text.length) return false;
  const previous = text.charCodeAt(offset - 1);
  const next = text.charCodeAt(offset);
  return !(previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff);
}

export function validText(text: string): boolean {
  return !/[\r\n\uFFFC]/u.test(text) && !/[\uD800-\uDFFF]/u.test(text);
}

/** U+FFFC only as a whole atom run, every other run valid text. */
export function validRun(run: Run): boolean {
  return run.atom ? run.text === atom && typeof run.atom.label === "string" && (run.atom.kind === "known" || run.atom.kind === "opaque") : validText(run.text);
}

/** Where an atom run's U+FFFC is in a block: one offset per atom. */
export function atomOffsets(runs: readonly Run[]): number[] {
  const offsets: number[] = [];
  let offset = 0;
  for (const run of runs) {
    if (run.atom) offsets.push(offset);
    offset += run.text.length;
  }
  return offsets;
}

/**
 * Plain text for the pasteboard: atom labels and card previews in place of U+FFFC, and the lines of code as they are stored.
 * `held`: with what closed toggles hold, below their titles.
 */
export function plainText(blocks: readonly Block[], held = false): string {
  return blocks
    .map((block) => {
      if (block.kind === "card") return block.preview ?? block.label ?? "";
      if (block.kind === "divider") return "";
      const text = block.runs.map((run) => (run.atom ? run.atom.label : run.text)).join("");
      if (held && block.toggle === "closed" && block.preview) return `${text}\n${block.preview}`;
      return block.kind === "codeBlock" ? text.replaceAll(hardBreak, "\n") : text;
    })
    .join("\n");
}

export function sliceRuns(runs: readonly Run[], from: number, to: number): Run[] {
  let offset = 0;
  return runs.flatMap((run) => {
    const start = Math.max(0, from - offset);
    const end = Math.min(run.text.length, to - offset);
    offset += run.text.length;
    return start < end ? [{ ...run, text: run.text.slice(start, end) }] : [];
  });
}

export function applyPatch(snapshot: Snapshot, patch: Patch): Snapshot {
  if (patch.base !== snapshot.revision || patch.revision !== patch.base + 1) throw new RangeError("Display revision gap");
  const blocks = [...snapshot.blocks];
  for (const op of patch.operations) {
    if (op.type === "replaceBlocks") {
      if (!Number.isInteger(op.index) || !Number.isInteger(op.count) || op.index < 0 || op.count < 0 || op.index + op.count > blocks.length)
        throw new RangeError("Invalid block splice");
      blocks.splice(op.index, op.count, ...op.blocks);
      continue;
    }
    const index = blocks.findIndex((block) => block.ref === op.block);
    const block = blocks[index];
    if (!block) throw new RangeError("Missing display block");
    const text = blockText(block);
    const { from, to } = op.range;
    if (from > to || !scalarBoundary(text, from) || !scalarBoundary(text, to)) throw new RangeError("Invalid UTF-16 range");
    if (op.type === "attributes" && text.slice(from, to) !== characters(op.runs)) throw new RangeError("Attributes changed characters");
    if (isAtom(block)) {
      if (op.type !== "attributes" || (op.style && op.style.kind !== block.kind)) throw new RangeError("Invalid atom update");
      blocks[index] = op.style ? withStyle(block, op.style) : block;
      continue;
    }
    if (op.type === "attributes" && op.style && isAtom({ ...block, ...op.style })) throw new RangeError("Atom requires a block splice");
    if (op.runs.some((run) => !validRun(run))) throw new RangeError("Invalid display text");
    blocks[index] = {
      ...(op.type === "attributes" && op.style ? withStyle(block, op.style) : block),
      ...(op.type === "replaceRuns" ? { protected: op.protected } : {}),
      runs: [...sliceRuns(block.runs, 0, from), ...op.runs, ...sliceRuns(block.runs, to, text.length)],
    };
  }
  // Only a block splice can repeat a ref or empty the Document.
  if (patch.operations.some((op) => op.type === "replaceBlocks") && (!blocks.length || new Set(blocks.map((block) => block.ref)).size !== blocks.length))
    throw new RangeError("Invalid block refs");
  return { revision: patch.revision, blocks };
}

function withStyle(
  block: Block,
  { kind, depth, checked, quote, callouts, toggles, toggle, marker, continuation, align, color, label, icon, preview }: BlockStyle,
): Block {
  return { ...block, kind, depth, checked, quote, callouts, toggles, toggle, marker, continuation, align, color, label, icon, preview };
}

/** The style fields of a block, for an `attributes` operation. */
export function styleOf({
  kind,
  depth,
  checked,
  quote,
  callouts,
  toggles,
  toggle,
  marker,
  continuation,
  align,
  color,
  label,
  icon,
  preview,
}: Block): BlockStyle {
  return { kind, depth, checked, quote, callouts, toggles, toggle, marker, continuation, align, color, label, icon, preview };
}

/** Map an anchor through a text splice. Affinity resolves an insertion at the anchor. */
export function mapOffset(offset: number, range: Span, inserted: number, affinity: "before" | "after"): number {
  if (offset < range.from || (offset === range.from && affinity === "before")) return offset;
  if (offset >= range.to) return offset + inserted - (range.to - range.from);
  return range.from + (affinity === "after" ? inserted : 0);
}

/** Pending explicit replacements refuse interior edits. Composition can retain the candidate as an insertion. */
export function rebaseRange(target: Span, change: Span, inserted: number, composing = false): Span | null {
  const overlap = change.from < target.to && target.from < change.to;
  if (overlap && !composing) return null;
  const from = mapOffset(target.from, change, inserted, "after");
  const to = overlap || target.from === target.to ? from : mapOffset(target.to, change, inserted, "before");
  return { from, to };
}
