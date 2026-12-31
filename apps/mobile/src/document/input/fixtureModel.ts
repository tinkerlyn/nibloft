import { linkTarget } from "../read/model";
import { normalizeHref } from "../../reuse/content";
import {
  applyPatch,
  at,
  blockText,
  characters,
  hardBreak,
  isAtom,
  isList,
  scalarBoundary,
  sliceRuns,
  styleOf,
  textEditBlock,
  validText,
  type Acknowledgment,
  type BatchMember,
  type Block,
  type BlockFormat,
  type Edit,
  type EditBatch,
  type EditIntent,
  type Mark,
  type Operation,
  type Patch,
  type Point,
  type Refusal,
  type Run,
  type Selection,
  type Snapshot,
  type Span,
  type TextBlockType,
} from "./protocol";

/** The most UTF-16 units one edit may insert, and the most lines one paste may hold, as the editor will refuse. */
export const insertLimit = 24_000;
export const pasteLineLimit = 200;

function touchesProtection(block: Block, { from, to }: Span) {
  return isAtom(block) || block.protected?.some((span) => span.from < to && from < span.to);
}

function shiftedProtection(block: Block, range: Span, inserted: number) {
  const difference = inserted - (range.to - range.from);
  return block.protected?.map((span) => (span.from >= range.to ? { from: span.from + difference, to: span.to + difference } : span));
}

function applyOperation(blocks: readonly Block[], op: Operation): readonly Block[] {
  return applyPatch({ revision: 0, blocks }, { base: 0, revision: 1, operations: [op] }).blocks;
}

/** A line as another type. */
function ofKind(block: Block, kind: TextBlockType): Block {
  const list = kind === "bullet" || kind === "ordered" || kind === "task";
  return {
    ...block,
    kind,
    depth: list ? (block.depth ?? 0) : undefined,
    checked: kind === "task" ? (block.checked ?? false) : undefined,
    marker: undefined,
    continuation: undefined,
  };
}

/** A list item one level deeper or less deep. */
function indented(block: Block, format: "indent" | "outdent"): Block {
  return { ...block, depth: Math.min(6, Math.max(0, (block.depth ?? 0) + (format === "indent" ? 1 : -1))) };
}

/** List markers as the read view draws them: "•" for bullets, consecutive numbers per depth for numbered items. */
export function listMarkers(blocks: readonly Block[]): (string | undefined)[] {
  const counters: number[] = [];
  const kinds: (string | undefined)[] = [];
  return blocks.map((block) => {
    if (block.continuation) return undefined;
    if (!isList(block)) {
      counters.length = 0;
      kinds.length = 0;
      return undefined;
    }
    const depth = block.depth ?? 0;
    counters.length = depth + 1;
    kinds.length = depth + 1;
    const previous = kinds[depth];
    kinds[depth] = block.kind;
    if (block.kind === "task") return undefined;
    if (block.kind === "bullet") return "•";
    counters[depth] = (previous === "ordered" ? (counters[depth] ?? 0) : 0) + 1;
    return `${counters[depth]}.`;
  });
}

interface HistoryEntry {
  readonly blocks: readonly Block[];
  readonly selection?: Selection;
}

export class FixtureDocument {
  private snapshot: Snapshot;
  private nextBlock = 0;
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  /** Refuses every edit as `read-only`, as the editor does when access ends while an edit is on its way. */
  readOnly = false;

  constructor(blocks: readonly Block[]) {
    const markers = listMarkers(blocks);
    this.snapshot = { revision: 0, blocks: blocks.map((block, index) => (block.marker === markers[index] ? block : { ...block, marker: markers[index] })) };
  }

  project() {
    return this.snapshot;
  }

  restore(snapshot: Snapshot) {
    this.snapshot = snapshot;
  }

  state() {
    return { canUndo: this.undoStack.length > 0, canRedo: this.redoStack.length > 0 };
  }

  private newRef(blocks: readonly Block[]) {
    let ref: string;
    do ref = `fixture-${++this.nextBlock}`;
    while (blocks.some((item) => item.ref === ref));
    return ref;
  }

  /** Commits operations as one patch, adding the attribute changes of markers whose number moved. */
  private commit(operations: Operation[], undoSelection?: Selection): Patch {
    // Markers follow kinds, depths and order, so a change of text or marks leaves them alone.
    if (!operations.some((op) => op.type === "replaceBlocks" || (op.type === "attributes" && op.style))) {
      this.undoStack.push({ blocks: this.snapshot.blocks, selection: undoSelection });
      this.redoStack = [];
      return this.advance(...operations);
    }
    let blocks = this.snapshot.blocks;
    for (const op of operations) blocks = applyOperation(blocks, op);
    const markers = listMarkers(blocks);
    const renumbered: Operation[] = [];
    blocks.forEach((block, index) => {
      if (block.marker === markers[index] || isAtom(block)) return;
      const style = { ...styleOf(block), marker: markers[index] };
      renumbered.push({ type: "attributes", block: block.ref, range: { from: 0, to: 0 }, runs: [], style });
    });
    this.undoStack.push({ blocks: this.snapshot.blocks, selection: undoSelection });
    this.redoStack = [];
    return this.advance(...operations, ...renumbered);
  }

  private advance(...operations: Operation[]): Patch {
    const base = this.snapshot.revision;
    const patch = { base, revision: base + 1, operations };
    this.snapshot = applyPatch(this.snapshot, patch);
    return patch;
  }

  applyBatch({ revision, edits }: EditBatch): Acknowledgment[] {
    const acks: Acknowledgment[] = [];
    const refuseRest = (from: number) => acks.push(...edits.slice(from).map(({ sequence }) => ({ sequence, status: "refused", reason: "stale" }) as const));
    if (revision !== this.snapshot.revision) {
      refuseRest(0);
      return acks;
    }
    const block = edits[0] && textEditBlock(edits[0].edit);
    for (let index = 0; index < edits.length;) {
      const member = edits[index];
      const textual = textEditBlock(member.edit);
      if ((index < edits.length - 1 && textual === undefined) || (textual !== undefined && textual !== block)) {
        acks.push({ sequence: member.sequence, status: "refused", reason: "unsupported" });
        refuseRest(index + 1);
        return acks;
      }
      const group = coalescedGroup(edits, index);
      const current = this.snapshot.revision;
      const combined = group.length > 1 ? this.apply({ revision: current, sequence: group.at(-1)!.sequence, edit: coalesce(group) }) : undefined;
      if (combined?.status === "applied") {
        acks.push(...group.slice(0, -1).map(({ sequence }) => ({ sequence, status: "applied" }) as const), combined);
        index += group.length;
        continue;
      }
      // A refused group is applied member by member, so the refusal names the member that caused it.
      for (const item of group) {
        const ack = this.apply({ revision: this.snapshot.revision, sequence: item.sequence, edit: item.edit });
        acks.push(ack);
        index++;
        if (ack.status === "refused") {
          refuseRest(index);
          return acks;
        }
      }
    }
    return acks;
  }

  apply(intent: EditIntent): Acknowledgment {
    const { sequence, edit } = intent;
    const refused = (reason: Refusal): Acknowledgment => ({ sequence, status: "refused", reason });
    const applied = (patch?: Patch, selection?: Selection): Acknowledgment => ({ sequence, status: "applied", patch, selection });
    if (intent.revision !== this.snapshot.revision) return refused("stale");
    if (this.readOnly) return refused("read-only");
    if (edit.type === "undo" || edit.type === "redo") return this.history(edit.type, sequence);
    const { blocks } = this.snapshot;

    if (edit.type === "deleteBlock") {
      const index = blocks.findIndex((block) => block.ref === edit.block);
      const block = blocks[index];
      if (!block) return refused("invalid-range");
      if (block.kind !== "divider") return refused(block.kind === "card" ? "protected" : "unsupported");
      const replacement: Block[] = blocks.length === 1 ? [{ ref: this.newRef(blocks), kind: "paragraph", runs: [] }] : [];
      const next = blocks.slice(index + 1).find((item) => !isAtom(item));
      const previous = blocks
        .slice(0, index)
        .reverse()
        .find((item) => !isAtom(item));
      const landing = next ? at({ block: next.ref, offset: 0 }) : previous ? at({ block: previous.ref, offset: blockText(previous).length }) : undefined;
      const patch = this.commit([{ type: "replaceBlocks", index, count: 1, blocks: replacement }], at({ block: block.ref, offset: 0 }));
      return applied(patch, replacement[0] ? at({ block: replacement[0].ref, offset: 0 }) : landing);
    }

    const target = "range" in edit ? edit.range : "at" in edit ? at(edit.at) : undefined;
    if (!target) return refused("unsupported");
    const index = blocks.findIndex((block) => block.ref === target.from.block);
    const block = blocks[index];
    const endBlock = blocks.findIndex((item) => item.ref === target.to.block);
    if (!block || endBlock < index) return refused("invalid-range");
    const text = blockText(block);
    const range = { from: target.from.offset, to: target.to.offset };
    if (!scalarBoundary(text, range.from) || !scalarBoundary(blockText(blocks[endBlock]), range.to)) return refused("invalid-range");
    if (edit.type === "moveBlock") {
      const up = edit.direction === "up";
      const passed = blocks[up ? index - 1 : endBlock + 1];
      if (!passed) return applied();
      const moved = blocks.slice(index, endBlock + 1);
      const swapped = up ? [...moved, passed] : [passed, ...moved];
      return applied(this.commit([{ type: "replaceBlocks", index: up ? index - 1 : index, count: swapped.length, blocks: swapped }], target), target);
    }
    if (endBlock !== index) {
      if (edit.type === "toggleMark" || edit.type === "setLink") {
        const operations = this.marked(edit, target);
        return typeof operations === "string" ? refused(operations) : applied(this.commit(operations, target), target);
      }
      if (edit.type === "formatBlocks") {
        const covered = blocks.slice(index, endBlock + 1);
        const card = covered.find((item) => item.kind === "card" || item.protected?.length);
        if (card) return refused("protected");
        const next = edit.format === "codeBlock" ? undefined : this.formatted(covered, edit.format);
        return next
          ? applied(
              this.commit(
                next.map((block) => this.restyle(block)),
                target,
              ),
              target,
            )
          : refused("unsupported");
      }
      return refused(blocks.slice(index, endBlock + 1).some((item) => isAtom(item) || item.protected?.length) ? "protected" : "unsupported");
    }
    if (range.from > range.to) return refused("invalid-range");
    const selection = (offset: number, ref = block.ref) => at({ block: ref, offset });

    // Enter on a divider or card, and a block inserted after the caret's block, add blocks without touching its text.
    if (edit.type === "split" && isAtom(block)) {
      const ref = this.newRef(blocks);
      const paragraph: Block = { ref, kind: "paragraph", runs: [], quote: block.quote };
      return applied(this.commit([{ type: "replaceBlocks", index: index + 1, count: 0, blocks: [paragraph] }], target), selection(0, ref));
    }
    if (edit.type === "insertBlock") {
      const ref = this.newRef(blocks);
      if (edit.blockType === "quote") {
        const quoted: Block = { ref, kind: "paragraph", runs: [], quote: Math.max(1, block.quote ?? 0) };
        return applied(this.commit([{ type: "replaceBlocks", index: index + 1, count: 0, blocks: [quoted] }], target), selection(0, ref));
      }
      const after = blocks[index + 1];
      const inserted: Block[] = [{ ref, kind: "divider", runs: [] }];
      if (!after || isAtom(after)) inserted.push({ ref: this.newRef([...blocks, ...inserted]), kind: "paragraph", runs: [] });
      const landing = inserted[1]?.ref ?? after!.ref;
      return applied(this.commit([{ type: "replaceBlocks", index: index + 1, count: 0, blocks: inserted }], target), selection(0, landing));
    }
    if (touchesProtection(block, range)) return refused("protected");
    if (block.kind === "codeBlock") {
      const answer = this.inCode(edit, block, index, range);
      if (answer) return typeof answer === "string" ? refused(answer) : applied(this.commit(answer.operations, target), answer.selection);
    }

    switch (edit.type) {
      case "insert":
      case "replace":
      case "delete": {
        const input = edit.type === "delete" ? "" : edit.text;
        if (!validText(input)) return refused("invalid-text");
        if (input.length > insertLimit) return refused("too-large");
        if (!input && range.from === range.to) return applied(undefined, selection(range.from));
        return applied(this.commit([this.splice(block, range, this.typed(block, range, input))], target), selection(range.from + input.length));
      }
      case "paste": {
        const lines = edit.text.split(/\r\n|\r|\n/u);
        if (edit.text.length > insertLimit || lines.length > pasteLineLimit) return refused("too-large");
        if (!lines.every(validText)) return refused("invalid-text");
        if (lines.length > 1 && block.protected?.length) return refused("protected");
        // As if each line after the first were typed after Enter: one patch, one undo step.
        let working = blocks;
        let current = block;
        let caret = range.from;
        const operations: Operation[] = [];
        const push = (op: Operation) => {
          operations.push(op);
          working = applyOperation(working, op);
        };
        lines.forEach((line, lineIndex) => {
          if (lineIndex > 0) {
            const position = working.findIndex((item) => item.ref === current.ref);
            const [before, next] = this.splitBlock(working[position], caret, working);
            push({ type: "replaceBlocks", index: position, count: 1, blocks: [before, next] });
            current = next;
            caret = 0;
          }
          const span = lineIndex === 0 ? range : { from: caret, to: caret };
          const live = working.find((item) => item.ref === current.ref)!;
          if (line || span.from !== span.to) push(this.splice(live, span, this.typed(live, span, line)));
          caret = span.from + line.length;
        });
        if (!operations.length) return applied(undefined, selection(caret));
        return applied(this.commit(operations, target), selection(caret, current.ref));
      }
      case "toggleMark":
      case "setLink": {
        if (range.from === range.to) return refused("unsupported");
        const operations = this.marked(edit, target);
        return typeof operations === "string" ? refused(operations) : applied(this.commit(operations, target), target);
      }
      case "split": {
        if (block.protected?.length) return refused("protected");
        const [before, next] = this.splitBlock(block, range.from, blocks);
        return applied(this.commit([{ type: "replaceBlocks", index, count: 1, blocks: [before, next] }], target), selection(0, next.ref));
      }
      case "joinBackward":
      case "joinForward": {
        const backward = edit.type === "joinBackward";
        if (range.from !== (backward ? 0 : text.length)) return refused("invalid-range");
        // Backspace at the start lifts a list item, a quoted line or a callout's line out before it joins, as on the web.
        if (backward && (isList(block) || block.continuation || block.quote || block.callouts)) {
          const lifted: Block =
            isList(block) || block.continuation
              ? { ...block, kind: "paragraph", depth: undefined, checked: undefined, marker: undefined, continuation: undefined }
              : { ...block, callouts: undefined, quote: block.callouts ? block.quote : block.quote! > 1 ? block.quote! - 1 : undefined };
          return applied(this.commit([this.restyle(lifted)], target), selection(0));
        }
        const start = index - Number(backward);
        const left = blocks[start];
        const right = blocks[start + 1];
        if (!left || !right) return applied();
        if ([left, right].some((item) => isAtom(item) || item.protected?.length)) return refused("protected");
        const joined = { ...left, runs: [...left.runs, ...right.runs] };
        return applied(this.commit([{ type: "replaceBlocks", index: start, count: 2, blocks: [joined] }], target), selection(blockText(left).length, left.ref));
      }
      // This model has text and marks only, and takes what only code can have above.
      case "indentCode":
      case "outdentCode":
      case "exitCode":
      case "insertInline":
      case "showLinkAs":
      case "formatBlocks":
        return refused("unsupported");
      case "setBlockType": {
        return applied(this.commit([this.restyle(ofKind(block, edit.blockType))], target), target);
      }
      case "toggleDetails":
        return refused("unsupported");
      case "toggleCallout": {
        const callouts = block.callouts ? undefined : [{ ref: `${block.ref}:callout`, emoji: "💡", first: true as const, last: true as const }];
        return applied(this.commit([this.restyle({ ...block, callouts })], target), target);
      }
      case "indent":
      case "outdent":
      case "toggleTask": {
        if (edit.type === "toggleTask" ? block.kind !== "task" : !isList(block)) return refused("unsupported");
        const next: Block = edit.type === "toggleTask" ? { ...block, checked: !block.checked } : indented(block, edit.type);
        return applied(this.commit([this.restyle(next)], target));
      }
    }
  }

  /** What a key or a command does in a code block, where it is not what it does in any line of text. */
  private inCode(edit: Edit, block: Block, index: number, range: Span): { operations: Operation[]; selection: Selection } | Refusal | undefined {
    const { ref } = block;
    const text = blockText(block);
    const caret = (offset: number, to = offset): Selection => ({ from: { block: ref, offset }, to: { block: ref, offset: to } });
    const put = (span: Span, inserted: string) => ({
      operations: [this.splice(block, span, inserted ? [{ text: inserted }] : [])],
      selection: caret(span.from + inserted.length),
    });
    const leave = (operations: Operation[]) => {
      const below: Block = { ref: this.newRef(this.snapshot.blocks), kind: "paragraph", quote: block.quote, callouts: block.callouts, runs: [] };
      return {
        operations: [...operations, { type: "replaceBlocks" as const, index: index + 1, count: 0, blocks: [below] }],
        selection: at({ block: below.ref, offset: 0 }),
      };
    };
    switch (edit.type) {
      case "paste": {
        const pasted = edit.text.replace(/\r\n|\r|\n/gu, hardBreak);
        if (pasted.length > insertLimit) return "too-large";
        return validText(pasted) ? put(range, pasted) : "invalid-text";
      }
      case "split": {
        const leaves = range.from === text.length && text.endsWith(hardBreak + hardBreak);
        return leaves ? leave(put({ from: text.length - 2, to: text.length }, "").operations) : put(range, hardBreak);
      }
      case "exitCode":
        return leave([]);
      case "indentCode":
      case "outdentCode": {
        const { from, to } = range;
        const empty = from === to;
        const starts = [edit.type === "outdentCode" && empty ? text.lastIndexOf(hardBreak, from - 1) + 1 : from];
        for (let next = text.indexOf(hardBreak, from); !empty && next >= 0 && next < to; next = text.indexOf(hardBreak, next + 1)) starts.push(next + 1);
        const operations = starts.reverse().map((start) => {
          const spaces = edit.type === "indentCode" ? 0 : /^ {0,2}/.exec(text.slice(start))![0].length;
          return this.splice(block, { from: start, to: start + spaces }, edit.type === "indentCode" ? [{ text: "  " }] : []);
        });
        const moved = operations.reduce((sum, op) => sum + ("range" in op ? characters(op.runs).length + op.range.from - op.range.to : 0), 0);
        return { operations, selection: empty ? caret(Math.max(starts[0]!, from + moved)) : caret(from, to + moved) };
      }
      case "toggleMark":
      case "setLink":
        return "unsupported";
    }
  }

  private history(direction: "undo" | "redo", sequence: number): Acknowledgment {
    const from = direction === "undo" ? this.undoStack : this.redoStack;
    const to = direction === "undo" ? this.redoStack : this.undoStack;
    const entry = from.pop();
    if (!entry) return { sequence, status: "refused", reason: "undo-unavailable" };
    to.push({ blocks: this.snapshot.blocks, selection: entry.selection });
    const patch = this.advance({ type: "replaceBlocks", index: 0, count: this.snapshot.blocks.length, blocks: entry.blocks });
    const selection = entry.selection && entry.blocks.some((block) => block.ref === entry.selection!.from.block) ? entry.selection : undefined;
    return { sequence, status: "applied", patch, selection };
  }

  /** A mark or a link over the text of one or more blocks, off only if all of it has the mark. Dividers are passed over. */
  private marked(edit: Extract<Edit, { type: "toggleMark" | "setLink" }>, { from, to }: Selection): Operation[] | Refusal {
    let mark: Mark | undefined;
    if (edit.type === "toggleMark") mark = edit.mark;
    else if (edit.href != null) {
      const href = normalizeHref(edit.href);
      if (!href || !linkTarget(href)) return "invalid-text";
      mark = { type: "link", href };
    }
    const { blocks } = this.snapshot;
    const covered = blocks.slice(
      blocks.findIndex((block) => block.ref === from.block),
      blocks.findIndex((block) => block.ref === to.block) + 1,
    );
    const pieces = covered.map((block) => ({
      block,
      range: { from: block.ref === from.block ? from.offset : 0, to: block.ref === to.block ? to.offset : blockText(block).length },
    }));
    if (pieces.some(({ block, range }) => block.kind !== "divider" && touchesProtection(block, range))) return "protected";
    const texts = pieces
      .filter(({ block, range }) => !isAtom(block) && range.from < range.to)
      .map((piece) => ({ ...piece, runs: sliceRuns(piece.block.runs, piece.range.from, piece.range.to) }));
    if (!texts.length) return "unsupported";
    const wanted = edit.type === "toggleMark" ? edit.mark : undefined;
    const remove = wanted ? texts.every(({ runs }) => runs.every((run) => run.marks?.some((item) => sameMark(item, wanted)))) : !mark;
    return texts.map(({ block, range, runs }) => ({
      type: "attributes",
      block: block.ref,
      range,
      runs: runs.map((run) => {
        const others = (run.marks ?? []).filter((item) => item.type !== (wanted?.type ?? "link"));
        return { ...run, marks: remove || !mark ? others : [...others, mark] };
      }),
    }));
  }

  /** Lines in another format, all of them the same: nothing else of the web's rules for several blocks. */
  private formatted(covered: readonly Block[], format: BlockFormat): Block[] | undefined {
    const lines = covered.filter((block) => !isAtom(block));
    if (format === "quote") {
      const quoted = lines.every((block) => block.quote);
      return lines.map((block) => ({ ...block, quote: (block.quote ?? 0) + (quoted ? -1 : 1) || undefined }));
    }
    if (format === "callout") {
      const ref = lines.some((block) => !block.callouts) && `${lines[0]!.ref}:callout`;
      return lines.map((block, index) => ({
        ...block,
        callouts: ref ? [{ ref, emoji: "💡", ...(!index && { first: true as const }), ...(index === lines.length - 1 && { last: true as const }) }] : undefined,
      }));
    }
    if (format === "indent" || format === "outdent") {
      return lines.every(isList) ? lines.map((block) => indented(block, format)) : undefined;
    }
    return lines.map((block) => ofKind(block, format));
  }

  private restyle(next: Block): Operation {
    return { type: "attributes", block: next.ref, range: { from: 0, to: 0 }, runs: [], style: styleOf(next) };
  }

  /** The runs typed text takes: the marks of the text before it, never an atom or a link's end. */
  private typed(block: Block, range: Span, input: string): Run[] {
    if (!input) return [];
    const source = sliceRuns(block.runs, Math.max(0, range.from - Number(range.from === range.to && range.from > 0)), range.from + 1)[0];
    const marks = source?.atom ? undefined : source?.marks;
    return [{ text: input, marks }];
  }

  private splitBlock(block: Block, offset: number, blocks: readonly Block[]): [Block, Block] {
    const ref = this.newRef(blocks);
    const tail = sliceRuns(block.runs, offset, blockText(block).length);
    const next: Block = isList(block)
      ? { ...block, ref, checked: block.kind === "task" ? false : undefined, runs: tail, protected: undefined }
      : { ref, kind: "paragraph", quote: block.quote, continuation: block.continuation, depth: block.depth, runs: tail };
    // The callouts go around both lines: the first keeps their tops, the second their bottoms.
    const callouts = (edge: "first" | "last") => block.callouts?.map((callout) => ({ ...callout, [edge]: undefined }));
    return [
      { ...block, callouts: callouts("last"), runs: sliceRuns(block.runs, 0, offset) },
      { ...next, callouts: callouts("first") },
    ];
  }

  remoteText(ref: string, range: Span, text: string): Patch | undefined {
    const block = this.snapshot.blocks.find((item) => item.ref === ref);
    if (!block || touchesProtection(block, range) || !validText(text)) return;
    if (range.to < range.from || ![range.from, range.to].every((offset) => scalarBoundary(blockText(block), offset))) return;
    // A remote change clears the history, as the editor does until undo is guarded against peers.
    this.undoStack = [];
    this.redoStack = [];
    return this.advance(this.splice(block, range, text ? [{ text }] : []));
  }

  private splice(block: Block, range: Span, runs: readonly Run[]): Operation {
    return { type: "replaceRuns", block: block.ref, range, runs, protected: shiftedProtection(block, range, characters(runs).length) };
  }
}

function landing(edit: Edit) {
  return edit.type === "insert" ? { block: edit.at.block, offset: edit.at.offset + edit.text.length } : undefined;
}

/** The members from `start` that can be applied as one model edit. */
function coalescedGroup(edits: readonly BatchMember[], start: number): BatchMember[] {
  const group = [edits[start]];
  const first = edits[start].edit;
  if (first.type !== "insert" && first.type !== "delete") return group;
  for (let index = start + 1; index < edits.length; index++) {
    const previous = edits[index - 1].edit;
    const next = edits[index].edit;
    const continues =
      next.type === "insert" && previous.type === "insert"
        ? next.at.block === previous.at.block && next.at.offset === landing(previous)!.offset
        : next.type === "delete" && previous.type === "delete"
          ? next.range.to.block === previous.range.from.block && next.range.to.offset === previous.range.from.offset && textEditBlock(next) !== undefined
          : false;
    if (!continues || next.type !== first.type) break;
    group.push(edits[index]);
  }
  return group;
}

function coalesce(group: readonly BatchMember[]): Edit {
  const first = group[0].edit;
  const last = group.at(-1)!.edit;
  if (first.type === "insert") return { type: "insert", at: first.at, text: group.map(({ edit }) => (edit.type === "insert" ? edit.text : "")).join("") };
  if (first.type !== "delete" || last.type !== "delete") throw new Error("Only insertions and deletions coalesce");
  return { type: "delete", range: { from: last.range.from, to: first.range.to } };
}

function sameMark(left: Mark, right: Mark) {
  if (left.type !== right.type) return false;
  if ("color" in left && "color" in right) return left.color === right.color;
  if ("href" in left && "href" in right) return left.href === right.href;
  return true;
}

/** Scripted edits can be sent by the Debug controls or by a repeating timer. */
export function scriptedRemote(model: FixtureDocument, point: Point | undefined, where: "before" | "inside" | "after") {
  const { blocks } = model.project();
  const current = Math.max(
    0,
    blocks.findIndex((block) => block.ref === point?.block),
  );
  const reference = point?.block === blocks[current]?.ref ? point : undefined;
  const nearby = where === "before" ? blocks.slice(0, current).reverse() : blocks.slice(current + 1);
  const target = (where === "inside" ? blocks[current] : nearby.find((block) => !isAtom(block))) ?? blocks[current];
  if (!target) return;
  const text = blockText(target);
  let offset = where === "before" ? 0 : where === "after" ? text.length : Math.min(reference?.offset ?? 0, text.length);
  if (!scalarBoundary(text, offset)) offset--;
  const next = text.codePointAt(offset);
  const to = where === "inside" && next !== undefined ? offset + (next > 0xffff ? 2 : 1) : offset;
  return model.remoteText(target.ref, { from: offset, to }, "⟦remote⟧");
}
