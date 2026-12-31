import type { CommentLine } from "../../reuse/comments";
import { codeLanguageLabel, listMarker } from "../../document/read/model";
import {
  atom,
  characters,
  hardBreak,
  sliceRuns,
  styleOf,
  type Atom,
  type Block,
  type Mark,
  type Operation,
  type Run,
  type Span,
} from "../../document/input/protocol";

/** The lines of a comment that is written, as the input view shows them, and what changed from one state of them to the next. */

export type AtomLabel = (name: string, attrs: Readonly<Record<string, unknown>>) => Atom;

export function displayBlocks(lines: readonly CommentLine[], label: AtomLabel): Block[] {
  return lines.map(({ ref, node, quote, item }): Block => {
    const code = node.type.name === "codeBlock";
    const runs: Run[] = [];
    node.forEach((part) => {
      if (part.type.name === "hardBreak") runs.push({ text: hardBreak });
      else if (!part.isText) runs.push({ text: atom, atom: label(part.type.name, part.attrs) });
      else {
        const marks = part.marks.map((mark): Mark =>
          mark.type.name === "link" ? { type: "link", href: String(mark.attrs.href) } : { type: mark.type.name as "bold" | "italic" | "code" },
        );
        const text = part.text!.replace(/[\r\n\u2029]/g, hardBreak).replaceAll(atom, "\uFFFD");
        runs.push({ text, ...(marks.length && { marks }) });
      }
    });
    const language = code && typeof node.attrs.language === "string" ? codeLanguageLabel(node.attrs.language) : null;
    return {
      ref,
      kind: item?.first ? item.list : code ? "codeBlock" : "paragraph",
      ...(item && { depth: item.depth }),
      ...(item && !item.first && { continuation: true }),
      ...(item?.first && { marker: item.list === "bullet" ? "•" : listMarker("1", item.number) }),
      ...(quote && { quote }),
      ...(language && { label: language }),
      runs,
    };
  });
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** What an edit put in the place of a stretch of one block, so that the caret and what waits behind it stay in their places. */
export interface Splice {
  readonly block: string;
  readonly range: Span;
  readonly text: string;
}

/** The operations that make `after` of `before`. Lines never change places: one that did would come with another ref. */
export function displayOperations(before: readonly Block[], after: readonly Block[], splice?: Splice): Operation[] {
  const operations: Operation[] = [];
  const [kept, there] = [new Set(after.map(({ ref }) => ref)), new Set(before.map(({ ref }) => ref))];
  let i = 0;
  for (let j = 0; i < before.length || j < after.length;) {
    const [old, next] = [before[i], after[j]];
    if (old && next && old.ref === next.ref) {
      operations.push(...blockOperations(old, next, splice?.block === next.ref ? splice : undefined));
      i++;
      j++;
      continue;
    }
    const from = i;
    const blocks: Block[] = [];
    while (i < before.length && !kept.has(before[i]!.ref)) i++;
    const index = j;
    while (j < after.length && !there.has(after[j]!.ref)) blocks.push(after[j++]!);
    // Not reached: neither side moved on.
    if (i === from && !blocks.length) return [{ type: "replaceBlocks", index: 0, count: before.length, blocks: after }];
    operations.push({ type: "replaceBlocks", index, count: i - from, blocks });
  }
  return operations;
}

function blockOperations(before: Block, after: Block, splice?: Splice): Operation[] {
  if (same(before, after)) return [];
  const [old, text] = [characters(before.runs), characters(after.runs)];
  const block = after.ref;
  const operations: Operation[] = [];
  let shown = before;
  if (old !== text) {
    const { from, to, inserted } = change(old, text, splice);
    const runs = sliceRuns(after.runs, from, from + inserted);
    operations.push({ type: "replaceRuns", block, range: { from, to }, runs });
    shown = { ...before, runs: joined([...sliceRuns(before.runs, 0, from), ...runs, ...sliceRuns(before.runs, to, old.length)]) };
  }
  if (!same({ ...shown, runs: joined(shown.runs) }, { ...after, runs: joined(after.runs) }))
    operations.push({
      type: "attributes",
      block,
      range: { from: 0, to: text.length },
      runs: after.runs,
      ...(!same(styleOf(before), styleOf(after)) && { style: styleOf(after) }),
    });
  return operations;
}

function joined(runs: readonly Run[]): Run[] {
  const result: Run[] = [];
  for (const run of runs) {
    const last = result.at(-1);
    if (last && !last.atom && !run.atom && same(last.marks, run.marks)) result[result.length - 1] = { ...last, text: last.text + run.text };
    else result.push(run);
  }
  return result;
}

const inPair = (text: string, at: number) => /[\ud800-\udbff]/.test(text[at - 1] ?? "") && /[\udc00-\udfff]/.test(text[at] ?? "");

function change(old: string, text: string, splice?: Splice): Span & { inserted: number } {
  if (splice && old.slice(0, splice.range.from) + splice.text + old.slice(splice.range.to) === text) return { ...splice.range, inserted: splice.text.length };
  let from = 0;
  while (from < old.length && from < text.length && old[from] === text[from]) from++;
  let end = 0;
  while (end < old.length - from && end < text.length - from && old[old.length - 1 - end] === text[text.length - 1 - end]) end++;
  // Never half a character that takes two units.
  if (inPair(old, from) || inPair(text, from)) from--;
  if (end && (inPair(old, old.length - end) || inPair(text, text.length - end))) end--;
  return { from, to: old.length - end, inserted: text.length - end - from };
}
