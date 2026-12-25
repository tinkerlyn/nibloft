import * as Y from "yjs";
import { expect, it } from "vitest";
import { createEditingContext, type StepResult } from "../../../src/document/edit/context";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { bindDocument, DOCUMENT_FIELD, type Block, type EditIntent } from "../../../src/reuse/document";
import { contentDocument, loadDocument, range } from "./helpers";

/**
 * A random walk of undo and redo on the iPad while someone else edits the same text (README, Undo: "Changes by someone
 * else"): each side's updates reach the other at random moments, so an undo meets typing it has seen, typing that crossed
 * it and typing still on its way. Every character is unique and says who wrote it. After every undo and redo on the iPad:
 *
 * - every character of the other person's that stood there still does; only a redo of the iPad's own deletion takes away
 *   what that deletion had taken;
 * - what stays is in the order it was in, and what comes back is what the iPad had taken away.
 *
 * `one paragraph` only types, deletes and marks characters. There no step may be dropped, and once both sides have read
 * everything, each character of the other person's stands on both, unless one of them deleted it. `several blocks` adds
 * Enter, joins, block types, lists and edits over several blocks on both sides, whose steps go when a change reaches their
 * blocks. `one code block` is as `one paragraph`, with line breaks typed among the characters, and `code among blocks` as
 * `several blocks`, with code between them and lines made code. Line breaks are not unique, so they are not looked at.
 *
 * NIBLOFT_UNDO_SEED runs one seed and prints its steps, NIBLOFT_UNDO_SEED_FROM and NIBLOFT_UNDO_SEEDS a range;
 * NIBLOFT_UNDO_SHOW=1 prints how many steps ran, were refused and were dropped.
 */

const { paragraph, node } = content;
const one = process.env.NIBLOFT_UNDO_SEED;
const FROM = Number(one ?? process.env.NIBLOFT_UNDO_SEED_FROM ?? 1);
const SEEDS = one ? 1 : process.env.NIBLOFT_UNDO_SEEDS;
const STEPS = 40;

function random(seed: number) {
  let a = Math.imul(seed, 0x9e3779b1);
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/** The iPad's characters are Chinese, the other person's Korean. */
const OWN = 0x4e00;
const OTHERS = 0xac00;
const byOthers = (character: string) => character.charCodeAt(0) >= OTHERS;

type TextBlock = Extract<Block, { kind: "text-block" }>;
const textBlocks = (blocks: readonly Block[]): TextBlock[] =>
  blocks.flatMap((block) => (block.kind === "text-block" ? [block] : block.kind === "block" ? textBlocks(block.children) : []));

const totals = { steps: 0, applied: 0, nothing: 0, diverged: 0, dropped: 0 };

function walk(seed: number, blocks: boolean, code: boolean) {
  const r = random(seed + (blocks ? 1_000_003 : 0));
  const log: string[] = [];
  let typed = 0;
  const characters = (from: number, count = 1 + r(3)) => Array.from({ length: count }, () => String.fromCharCode(from + typed++)).join("");
  const p = (count: number) => paragraph(null, characters(OTHERS, count));
  const inCode = (count: number) => node("codeBlock", {}, content.text(`${characters(OTHERS, count)}\n${characters(OTHERS, count)}`));
  // A paragraph of the walk in one can be empty: its first characters come with the text that holds them.
  const empty = !blocks && r(4) === 0;
  const body: ContentNode[] = blocks
    ? [p(6), node("bulletList", {}, node("listItem", {}, p(5)), node("listItem", {}, p(4))), ...(code ? [inCode(3)] : []), p(5)]
    : [code ? (empty ? node("codeBlock") : inCode(4)) : empty ? paragraph(null) : p(8)];

  // The order of the two client IDs decides what stands first where both typed at once.
  const context = createEditingContext(contentDocument(body, 100).getXmlFragment(DOCUMENT_FIELD), { trailingParagraph: false });
  const other = loadDocument(Y.encodeStateAsUpdate(context.doc), r(2) ? 50 : 200);
  const binding = bindDocument(other.getXmlFragment(DOCUMENT_FIELD), { user: { id: "u2", name: "Ada" }, now: () => 1_700_000_000_000 + log.length * 60_000 });
  const toOther: Uint8Array[] = [];
  const toIpad: Uint8Array[] = [];
  context.onUpdate((update, origin) => origin !== "remote" && toOther.push(update));
  other.on("update", (update: Uint8Array, origin: unknown) => origin !== "remote" && toIpad.push(update));

  const read = (side: { project(): { blocks: readonly Block[] } }) =>
    textBlocks(side.project().blocks).flatMap((block) => block.inline.flatMap((part) => (part.kind === "text" ? [...part.text.replaceAll("\n", "")] : [])));
  const shown = () => read(context.binding);
  /** The other person's characters the iPad took away, and those they deleted themselves. */
  const taken = new Set<string>();
  const deleted = new Set<string>();
  const removed = new Set<string>();
  const ipadDid = (before: readonly string[], after: readonly string[]) => {
    // Two that split one paragraph at once leave its text twice: one of the two can go.
    const count = (characters: readonly string[], character: string) => characters.filter((other) => other === character).length;
    for (const character of new Set(before)) if (count(after, character) < count(before, character)) removed.add(character);
    for (const character of before) if (byOthers(character) && !after.includes(character)) taken.add(character);
    for (const character of after) taken.delete(character);
  };

  const receive = () => {
    const { undoStack, redoStack } = context.undoManager;
    const steps = undoStack.length + redoStack.length;
    const held = textBlocks(context.binding.project().blocks).every((block) => block.inline.length);
    for (const update of toIpad.splice(0)) Y.applyUpdate(context.doc, update, "remote");
    const left = context.undoManager.undoStack.length + context.undoManager.redoStack.length;
    totals.dropped += steps - left;
    if (!blocks && !empty && held) expect(left, "steps kept").toBe(steps);
  };
  const send = () => {
    for (const update of toOther.splice(0)) Y.applyUpdate(other, update, "remote");
  };

  /** An edit of either side at a random place. */
  const edit = (side: ReturnType<typeof bindDocument>, from: number): EditIntent | undefined => {
    const all = textBlocks(side.project().blocks);
    // Two deletions over several blocks, or one and a list made of them, can cross and leave no line: here nothing puts
    // moved text back, as the page's session does.
    if (!all.length) return undefined;
    const at = all[r(all.length)]!;
    const [a, b] = [r(at.length + 1), r(at.length + 1)].sort((x, y) => x - y) as [number, number];
    const kind = r(blocks ? 18 : code ? 12 : 10);
    if (!blocks && kind >= 10) return { type: "replaceText", range: range(at.ref, a), text: "\n" };
    if (kind === 9 && a < b) return { type: "toggleMark", range: range(at.ref, a, b), mark: r(2) ? "bold" : "italic" };
    if (kind >= 7 && kind < 9 && a < b) return { type: "replaceText", range: range(at.ref, a, Math.min(b, a + 3)), text: r(3) ? "" : characters(from) };
    if (kind === 10 || kind === 11) return { type: "splitBlock", block: at.ref, offset: a };
    if (kind === 12 || kind === 13) return { type: "backspaceAtBlockStart", block: at.ref };
    if (kind === 14 && code && r(2)) return { type: "setBlockType", block: at.ref, blockType: "codeBlock" };
    if (kind === 14)
      return at.name === "heading"
        ? { type: "setBlockType", block: at.ref, blockType: "paragraph" }
        : { type: "setBlockType", block: at.ref, blockType: "heading", level: 2 };
    if (kind >= 16) {
      const first = r(all.length);
      const last = Math.min(all.length - 1, first + 1 + r(2));
      const place = (block: TextBlock) => ({ block: block.ref, offset: r(block.length + 1) });
      if (last > first) return { type: "replaceAcrossBlocks", from: place(all[first]!), to: place(all[last]!), text: r(2) ? "" : characters(from) };
    }
    if (kind === 15 && all.length > 1 && r(2)) {
      const first = r(all.length - 1);
      const [from, to] = [all[first]!, all[Math.min(all.length - 1, first + 1 + r(3))]!];
      const format = (["paragraph", "bulletList", "taskList", "blockquote", "callout", "indent"] as const)[r(6)]!;
      return { type: "formatBlocks", range: { from: { block: from.ref, offset: 0 }, to: { block: to.ref, offset: to.length } }, format };
    }
    if (kind === 15) return { type: "convertToList", block: at.ref, listType: "bulletList" };
    return { type: "replaceText", range: range(at.ref, a), text: characters(from) };
  };

  const ordered = (before: readonly string[], after: readonly string[]) => {
    const [was, is] = [new Set(before), new Set(after)];
    expect(after.filter((character) => was.has(character))).toEqual(before.filter((character) => is.has(character)));
  };

  const step = (direction: "undo" | "redo") => {
    const before = shown();
    const result: StepResult["status"] = context.step(direction).status;
    const after = shown();
    log.push(`iPad ${direction}: ${result} ${before.join("")} > ${after.join("")}`);
    totals.steps++;
    if (result === "applied") totals.applied++;
    else if (result === "diverged") totals.diverged++;
    else totals.nothing++;
    if (result !== "applied") return expect(after).toEqual(before);
    const is = new Set(after);
    const was = new Set(before);
    const lost = before.filter((character) => byOthers(character) && !is.has(character));
    expect(direction === "undo" ? lost : lost.filter((character) => !removed.has(character)), "characters of the other person's that went").toEqual([]);
    expect(
      after.filter((character) => !was.has(character) && !removed.has(character)),
      "characters nobody took away that came",
    ).toEqual([]);
    if (!blocks) ordered(before, after);
    ipadDid(before, after);
  };

  const converge = () => {
    receive();
    send();
    receive();
    const ends = shown();
    expect(read(binding)).toEqual(ends);
    if (blocks) return;
    expect(new Set(ends).size, "each character once").toBe(ends.length);
    const all = Array.from({ length: typed }, (_, index) => String.fromCharCode(OTHERS + index)).filter((character) => wrote.has(character));
    expect(
      all.filter((character) => !taken.has(character) && !deleted.has(character) && !ends.includes(character)),
      "typed by the other person and gone",
    ).toEqual([]);
  };

  const wrote = new Set(shown());
  try {
    for (let index = 0; index < STEPS; index++) {
      const kind = r(12);
      if (kind < 4) {
        const before = shown();
        const intent = edit(context.binding, OWN);
        if (!intent) continue;
        const { ok } = context.binding.apply(intent, context.binding.project().revision);
        if (ok) ipadDid(before, shown());
        log.push(`iPad ${ok ? "" : "refused "}${JSON.stringify({ ...intent, range: undefined })} ${before.join("")} > ${shown().join("")}`);
        if (r(3)) context.undoManager.stopCapturing();
      } else if (kind < 7) {
        const before = read(binding);
        const intent = edit(binding, OTHERS);
        if (!intent) continue;
        binding.apply(intent, binding.project().revision);
        const after = read(binding);
        for (const character of after) wrote.add(character);
        for (const character of before) if (!after.includes(character)) deleted.add(character);
        log.push(`other ${JSON.stringify({ ...intent, range: undefined })} ${before.join("")} > ${after.join("")}`);
      } else if (kind < 9) step("undo");
      else if (kind === 9) step("redo");
      else if (kind === 10) {
        receive();
        log.push(`iPad reads ${shown().join("")}`);
      } else {
        send();
        log.push(`other reads ${read(binding).join("")}`);
      }
      if (r(12) === 0) converge();
    }
    converge();
    while (context.canUndo()) step("undo");
    converge();
    while (context.canRedo()) step("redo");
    converge();
  } catch (error) {
    throw new Error(`Seed ${seed}\n${log.join("\n")}\n${(error as Error).message}`, { cause: error });
  } finally {
    if (one) process.stdout.write(`${log.join("\n")}\n`);
    const { doc } = context;
    context.destroy();
    binding.destroy();
    doc.destroy();
    other.destroy();
  }
}

it.each([
  ["one paragraph", false, false, 2_000],
  ["several blocks", true, false, 1_000],
  ["one code block", false, true, 500],
  ["code among blocks", true, true, 500],
] as const)(
  "undo and redo on the iPad take away none of what someone else types: %s",
  (name, blocks, code, seeds) => {
    Object.assign(totals, { steps: 0, applied: 0, nothing: 0, diverged: 0, dropped: 0 });
    const failed: string[] = [];
    for (let seed = FROM; seed < FROM + Number(SEEDS ?? seeds); seed++) {
      try {
        walk(seed, blocks, code);
      } catch (error) {
        failed.push((error as Error).message);
      }
    }
    if (process.env.NIBLOFT_UNDO_SHOW)
      process.stdout.write(`${name}: ${JSON.stringify(totals)}\nfailed: ${failed.map((message) => message.split("\n", 1)[0]).join(", ")}\n`);
    expect(failed[0]).toBe(undefined);
    // A step refused because it would lose text, or show otherwise elsewhere: with typing alone there is none.
    if (blocks) expect(totals.diverged).toBeLessThan(totals.steps / 1_000 + 2);
    else expect(totals.diverged).toBe(0);
  },
  120_000,
);
