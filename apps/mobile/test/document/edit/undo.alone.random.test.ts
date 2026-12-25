import { expect, it } from "vitest";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import type { Edit } from "../../../src/document/input/protocol";
import { contentDocument, editing, point } from "./helpers";

/**
 * A random walk of one person who types, deletes, pastes lines, presses Enter and Backspace, changes block types, edits
 * over several blocks, undoes and redoes, in steps of one edit or of several. Every character is unique. Each undo has to
 * bring back exactly the page from before its step, and each redo the one from after it: every line with its type, its
 * text once and in its order. A step that changed nothing in the end (Enter and Backspace) is passed over, as Yjs does.
 *
 * Text may never be missing or stand twice. In the wrong order it can still come back in a rare case, which
 * `undo.order.test.ts` pins ("FAULT: lines pasted into a word that an undo had brought back ..."): 20 of the 127,000
 * steps of 5,000 walks.
 *
 * NIBLOFT_UNDO_SEED runs one seed and prints its steps, NIBLOFT_UNDO_SEED_FROM and NIBLOFT_UNDO_SEEDS a range;
 * NIBLOFT_UNDO_SHOW=1 prints how many steps ran and were refused, and what failed.
 */

const { paragraph, node } = content;
const one = process.env.NIBLOFT_UNDO_SEED;
const FROM = Number(one ?? process.env.NIBLOFT_UNDO_SEED_FROM ?? 1);
const SEEDS = one ? 1 : Number(process.env.NIBLOFT_UNDO_SEEDS ?? 1_500);
const EDITS = 40;

function random(seed: number) {
  let a = Math.imul(seed, 0x9e3779b1);
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

const FIRST = 0x4e00;
const charactersOf = (page: string) => [...page].filter((character) => character.charCodeAt(0) >= FIRST).sort();
type Fault = "missing" | "twice" | "misplaced";
const totals = { steps: 0, applied: 0, refused: 0 };

/** What a step brought back wrongly first, if any. */
function walk(seed: number): { fault: Fault; log: string } | undefined {
  const r = random(seed);
  const log: string[] = [];
  let typed = 0;
  const characters = () => Array.from({ length: 1 + r(3) }, () => String.fromCharCode(FIRST + typed++)).join("");
  const p = (): ContentNode => paragraph(null, characters() + characters());
  const session = editing(contentDocument([p(), node("bulletList", {}, node("listItem", {}, p()), node("listItem", {}, p())), p()]), {
    trailingParagraph: true,
  });
  const { controller, context } = session;
  const page = () => session.replica.blocks.map(({ kind }, index) => `${kind}:${session.text(index)}`).join(" | ");
  /** The pages before and after each step of the two stacks. */
  const pages: Record<"undo" | "redo", { before: string; after: string }[]> = { undo: [], redo: [] };
  const depth = (stack: "undo" | "redo") => context.undoManager[`${stack}Stack`].length;

  const edit = (): Edit => {
    const { blocks } = session.replica;
    const index = r(blocks.length);
    const at = (block: number) => point(blocks[block].ref, r(session.text(block).length + 1));
    const [from, to] = [at(index), at(index)].sort((a, b) => a.offset - b.offset);
    const later = Math.min(blocks.length - 1, index + 1 + r(2));
    switch (r(10)) {
      case 0:
        return { type: "delete", range: { from, to } };
      case 1:
      case 2:
        return { type: "split", at: from };
      case 3:
      case 4:
        return { type: "joinBackward", at: point(from.block, 0) };
      case 5:
        return { type: "paste", range: { from, to: r(2) ? from : to }, text: Array.from({ length: 1 + r(3) }, characters).join("\n") };
      case 6:
        return { type: "setBlockType", at: point(from.block, 0), blockType: (["paragraph", "heading2", "bullet"] as const)[r(3)] };
      case 7:
        if (later > index) return { type: "replace", range: { from, to: at(later) }, text: r(2) ? "" : characters() };
      // falls through
      default:
        return { type: "insert", at: from, text: characters() };
    }
  };

  /** Undoes or redoes, and says what came back wrongly. */
  const step = (direction: "undo" | "redo"): Fault | undefined => {
    const [from, to] = direction === "undo" ? [pages.undo, pages.redo] : [pages.redo, pages.undo];
    if (!from.length) return undefined;
    const before = page();
    const { status } = session.edit({ type: direction });
    session.verify();
    totals.steps++;
    log.push(`${direction}: ${status} > ${page()}`);
    if (status !== "applied") {
      expect(page()).toBe(before);
      // Nothing was left to undo: steps that had changed nothing in the end.
      if (controller.state().canUndo || controller.state().canRedo) {
        expect(from.filter((passed) => passed.before !== passed.after)).toEqual([]);
        from.length = 0;
        return undefined;
      }
      totals.refused++;
      pages.undo = [];
      pages.redo = [];
      return undefined;
    }
    totals.applied++;
    while (from.length > depth(direction) + 1) {
      const passed = from.pop()!;
      expect(passed.before).toBe(passed.after);
    }
    const done = from.pop()!;
    to.push(done);
    const wanted = direction === "undo" ? done.before : done.after;
    if (page() === wanted) return undefined;
    log.push(`wanted: ${wanted}`);
    const [is, was] = [charactersOf(page()), charactersOf(wanted)];
    return was.some((character) => !is.includes(character)) ? "missing" : is.length > was.length ? "twice" : "misplaced";
  };

  try {
    for (let index = 0; index < EDITS; index++) {
      const kind = r(7);
      if (kind < 2) {
        const fault = step(kind ? "redo" : "undo") ?? (kind ? undefined : r(2) ? step("undo") : undefined);
        if (fault) return { fault, log: log.join("\n") };
        continue;
      }
      const [before, steps, asked] = [page(), depth("undo"), edit()];
      const { status } = session.edit(asked);
      session.verify();
      log.push(`${JSON.stringify(asked)}: ${status} > ${page()}`);
      if (status !== "applied" || (page() === before && depth("undo") === steps)) continue;
      if (depth("undo") > steps) pages.undo.push({ before, after: page() });
      else pages.undo.at(-1)!.after = page();
      pages.redo = [];
      expect(depth("undo")).toBe(pages.undo.length);
      if (r(3) === 0) context.undoManager.stopCapturing();
    }
    for (const direction of ["undo", "redo"] as const) {
      while (pages[direction].length && depth(direction)) {
        const fault = step(direction);
        if (fault) return { fault, log: log.join("\n") };
      }
    }
  } catch (error) {
    throw new Error(`Seed ${seed}\n${log.join("\n")}\n${(error as Error).message}`, { cause: error });
  } finally {
    if (one) process.stdout.write(`${log.join("\n")}\n`);
    session.destroy();
  }
}

it("each undo brings back the page from before its step, and each redo the one from after it", () => {
  const found: Record<Fault, string[]> = { missing: [], twice: [], misplaced: [] };
  for (let seed = FROM; seed < FROM + SEEDS; seed++) {
    const wrong = walk(seed);
    if (wrong) found[wrong.fault].push(`Seed ${seed}\n${wrong.log}`);
  }
  if (process.env.NIBLOFT_UNDO_SHOW) {
    const seeds = Object.entries(found).map(([fault, logs]) => `${fault}: ${logs.map((log) => log.split("\n", 1)[0]).join(", ") || "none"}`);
    process.stdout.write(`${JSON.stringify(totals)}\n${seeds.join("\n")}\n`);
  }
  expect(found.missing[0]).toBe(undefined);
  expect(found.twice[0]).toBe(undefined);
  if (found.misplaced.length > SEEDS / 100) expect(found.misplaced[0]).toBe(undefined);
  expect(totals.refused).toBeLessThan(totals.steps / 200 + 2);
}, 120_000);
