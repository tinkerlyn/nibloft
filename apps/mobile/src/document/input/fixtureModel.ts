import {
  applyPatch,
  at,
  blockText,
  characters,
  isAtom,
  scalarBoundary,
  textEditBlock,
  sliceRuns,
  validText,
  type Acknowledgment,
  type Block,
  type BatchMember,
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
} from "./protocol";

const listKinds = new Set(["bullet", "ordered", "task"]);

function touchesProtection(block: Block, { from, to }: Span) {
  return isAtom(block) || block.protected?.some((span) => span.from < to && from < span.to);
}

function shiftedProtection(block: Block, range: Span, inserted: number) {
  const difference = inserted - (range.to - range.from);
  return block.protected?.map((span) => (span.from >= range.to ? { from: span.from + difference, to: span.to + difference } : span));
}

export class FixtureDocument {
  private snapshot: Snapshot;
  private nextBlock = 0;

  constructor(blocks: readonly Block[]) {
    this.snapshot = { revision: 0, blocks };
  }

  project() {
    return this.snapshot;
  }

  restore(snapshot: Snapshot) {
    this.snapshot = snapshot;
  }

  private advance(...operations: Operation[]): Patch {
    const base = this.snapshot.revision;
    const patch = { base, revision: base + 1, operations };
    this.snapshot = applyPatch(this.snapshot, patch);
    return patch;
  }

  /**
   * Applies a batch in order in one turn and answers with one acknowledgment per member. Consecutive insertions that
   * continue at the previous landing point, and consecutive backward deletions, become one model edit whose patch and
   * landing selection travel on the group's last acknowledgment. After a refused member the rest are refused as stale.
   */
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
    if (edit.type === "undo" || edit.type === "redo") return refused("undo-unavailable");

    const target = "range" in edit ? edit.range : "at" in edit ? at(edit.at) : undefined;
    if (!target) return refused("unsupported");
    const { blocks } = this.snapshot;
    const index = blocks.findIndex((block) => block.ref === target.from.block);
    const block = blocks[index];
    const endBlock = blocks.findIndex((item) => item.ref === target.to.block);
    if (!block || endBlock < index) return refused("invalid-range");
    const text = blockText(block);
    const range = { from: target.from.offset, to: target.to.offset };
    if (!scalarBoundary(text, range.from) || !scalarBoundary(blockText(blocks[endBlock]), range.to)) return refused("invalid-range");
    if (endBlock !== index) {
      return refused(blocks.slice(index, endBlock + 1).some((item) => isAtom(item) || item.protected?.length) ? "protected" : "unsupported");
    }
    if (range.from > range.to) return refused("invalid-range");
    if (touchesProtection(block, range)) return refused("protected");
    const selection = (offset: number, ref = block.ref) => at({ block: ref, offset });

    switch (edit.type) {
      case "insert":
      case "replace":
      case "delete": {
        const input = edit.type === "delete" ? "" : edit.text;
        if (!validText(input)) return refused("invalid-text");
        if (!input && range.from === range.to) return applied(undefined, selection(range.from));
        const inherited = sliceRuns(block.runs, Math.max(0, range.from - Number(range.from === range.to && range.from > 0)), range.from + 1)[0]?.marks;
        return applied(this.advance(this.splice(block, range, input ? [{ text: input, marks: inherited }] : [])), selection(range.from + input.length));
      }
      case "toggleMark": {
        if (range.from === range.to) return refused("unsupported");
        const selected = sliceRuns(block.runs, range.from, range.to);
        const has = (run: Run) => run.marks?.some((mark) => sameMark(mark, edit.mark));
        const remove = selected.every(has);
        const runs = selected.map((run) => {
          const marks = (run.marks ?? []).filter((mark) => mark.type !== edit.mark.type);
          return { ...run, marks: remove ? marks : [...marks, edit.mark] };
        });
        return applied(this.advance({ type: "attributes", block: block.ref, range, runs }), target);
      }
      case "split": {
        if (block.protected?.length) return refused("protected");
        let ref: string;
        do ref = `fixture-${++this.nextBlock}`;
        while (blocks.some((item) => item.ref === ref));
        const next: Block = listKinds.has(block.kind)
          ? {
              ...block,
              ref,
              checked: block.kind === "task" ? false : undefined,
              number: block.number === undefined ? undefined : block.number + 1,
              runs: sliceRuns(block.runs, range.from, text.length),
            }
          : { ref, kind: block.kind === "quote" ? "quote" : "paragraph", runs: sliceRuns(block.runs, range.from, text.length) };
        const before = { ...block, runs: sliceRuns(block.runs, 0, range.from) };
        return applied(this.advance({ type: "replaceBlocks", index, count: 1, blocks: [before, next] }), selection(0, ref));
      }
      case "joinBackward":
      case "joinForward": {
        const backward = edit.type === "joinBackward";
        if (range.from !== (backward ? 0 : text.length)) return refused("invalid-range");
        const start = index - Number(backward);
        const left = blocks[start];
        const right = blocks[start + 1];
        if (!left || !right) return applied();
        if ([left, right].some((item) => isAtom(item) || item.protected?.length)) return refused("protected");
        const joined = { ...left, runs: [...left.runs, ...right.runs] };
        return applied(this.advance({ type: "replaceBlocks", index: start, count: 2, blocks: [joined] }), selection(blockText(left).length, left.ref));
      }
      case "indent":
      case "outdent":
      case "toggleTask": {
        if (edit.type === "toggleTask" ? block.kind !== "task" : !listKinds.has(block.kind)) return refused("unsupported");
        const { kind, depth, checked, number } = block;
        const style = {
          kind,
          number,
          depth: edit.type === "toggleTask" ? depth : Math.min(6, Math.max(0, (depth ?? 0) + (edit.type === "indent" ? 1 : -1))),
          checked: edit.type === "toggleTask" ? !checked : checked,
        };
        return applied(this.advance({ type: "attributes", block: block.ref, range: { from: 0, to: 0 }, runs: [], style }));
      }
    }
  }

  remoteText(ref: string, range: Span, text: string): Patch | undefined {
    const block = this.snapshot.blocks.find((item) => item.ref === ref);
    if (!block || touchesProtection(block, range) || !validText(text)) return;
    if (range.to < range.from || ![range.from, range.to].every((offset) => scalarBoundary(blockText(block), offset))) return;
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
