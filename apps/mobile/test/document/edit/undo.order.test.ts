import { afterEach, describe, expect, test } from "vitest";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import type { Edit } from "../../../src/document/input/protocol";
import { contentDocument, editing, point, range } from "./helpers";

/**
 * Undo and redo of one person's own edits bring back every line as it was: all of its text, once and in its order
 * (README, Undo: "Text back in its place"). `undo.alone.random.test.ts` walks at random through what is tried here.
 */

const { paragraph } = content;
const p = (value: string): ContentNode => paragraph(null, value);

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const release of cleanup.splice(0)) release();
});

function open(...lines: string[]) {
  const session = editing(contentDocument(lines.map(p)), { trailingParagraph: false });
  cleanup.push(() => session.destroy());
  const apply = (edit: Edit) => {
    expect(session.edit(edit)).toMatchObject({ status: "applied" });
    session.verify();
  };
  return {
    session,
    texts: () => session.texts(),
    /** An edit within half a second of the one before it, however slow the machine: it joins its undo step. */
    joined(edit: Edit) {
      const manager = session.context.undoManager;
      const { captureTimeout } = manager;
      manager.captureTimeout = Number.POSITIVE_INFINITY;
      apply(edit);
      manager.captureTimeout = captureTimeout;
    },
    /** An edit as an undo step of its own. */
    does(edit: Edit) {
      session.context.undoManager.stopCapturing();
      apply(edit);
    },
    undo: () => apply({ type: "undo" }),
    redo: () => apply({ type: "redo" }),
  };
}

describe("two lines pasted in front of a line, then Return and Backspace", () => {
  test.each([
    ["within half a second: one undo for both keys", false],
    ["with pauses: an undo for each", true],
  ])("%s, and the line stays when the paste is undone", (_, pauses) => {
    const w = open("Zeta", "end");
    w.does({ type: "paste", range: range(w.session.ref(0), 0), text: "P\nQ" });
    expect(w.texts()).toEqual(["P", "QZeta", "end"]);
    w.does({ type: "split", at: point(w.session.ref(1), 1) });
    expect(w.texts()).toEqual(["P", "Q", "Zeta", "end"]);
    (pauses ? w.does : w.joined)({ type: "joinBackward", at: point(w.session.ref(2), 0) });
    expect(w.texts()).toEqual(["P", "QZeta", "end"]);
    if (pauses) {
      w.undo();
      expect(w.texts()).toEqual(["P", "Q", "Zeta", "end"]);
    }
    w.undo();
    expect(w.texts()).toEqual(["P", "QZeta", "end"]);
    w.undo();
    // The undo before wrote "Q" and "Zeta" again as one piece, and only "Q" is the paste's.
    expect(w.texts()).toEqual(["Zeta", "end"]);
    expect(w.session.controller.state().canUndo).toBe(false);
    w.redo();
    expect(w.texts()).toEqual(["P", "QZeta", "end"]);
    w.redo();
    if (pauses) w.redo();
    expect(w.texts()).toEqual(["P", "QZeta", "end"]);
  });
});

describe("a line that an undo had brought back, edited and joined to the line above", () => {
  test("typed in: what it held comes back in its order", () => {
    const w = open("above", "three");
    w.does({ type: "insert", at: point(w.session.ref(1), 0), text: "XY" });
    w.does({ type: "delete", range: range(w.session.ref(1), 0, 7) });
    w.undo();
    // Inside the copy the undo wrote of "XY", which Yjs finds by its first character alone.
    w.does({ type: "insert", at: point(w.session.ref(1), 1), text: "-" });
    w.does({ type: "joinBackward", at: point(w.session.ref(1), 0) });
    expect(w.texts()).toEqual(["aboveX-Ythree"]);
    w.undo();
    expect(w.texts()).toEqual(["above", "X-Ythree"]);
    w.undo();
    w.undo();
    expect(w.texts()).toEqual(["above", "three"]);
    for (let step = 0; step < 3; step++) w.redo();
    expect(w.texts()).toEqual(["aboveX-Ythree"]);
  });

  test("a word of it deleted and brought back before: the words keep their places", () => {
    const w = open("above", "one two", "three four");
    w.does({ type: "delete", range: range(w.session.ref(1), 0, 4) });
    w.undo();
    w.does({ type: "delete", range: { from: point(w.session.ref(1), 1), to: point(w.session.ref(2), 6) } });
    expect(w.texts()).toEqual(["above", "ofour"]);
    w.does({ type: "setBlockType", at: point(w.session.ref(1), 0), blockType: "bullet" });
    w.undo();
    w.undo();
    expect(w.texts()).toEqual(["above", "one two", "three four"]);
  });

  test("a letter of it deleted before, then the line deleted along with the one above: the letter goes back between the two it stood between", () => {
    const w = open("above", "milk");
    w.does({ type: "delete", range: range(w.session.ref(1), 1, 2) });
    w.does({ type: "joinBackward", at: point(w.session.ref(1), 0) });
    w.undo();
    // From a place in the line above to one in this line, which stays: the undo writes "ml" again as one piece.
    w.does({ type: "delete", range: { from: point(w.session.ref(0), 0), to: point(w.session.ref(1), 2) } });
    expect(w.texts()).toEqual(["k"]);
    w.undo();
    expect(w.texts()).toEqual(["above", "mlk"]);
    w.undo();
    expect(w.texts()).toEqual(["above", "milk"]);
  });

  test("deleted and brought back twice before: a copy of a copy", () => {
    const w = open("above", "three");
    w.does({ type: "insert", at: point(w.session.ref(1), 0), text: "XY" });
    for (let time = 0; time < 2; time++) {
      w.does({ type: "delete", range: range(w.session.ref(1), 0, 7) });
      w.undo();
    }
    w.does({ type: "insert", at: point(w.session.ref(1), 1), text: "-" });
    w.does({ type: "joinBackward", at: point(w.session.ref(1), 0) });
    w.undo();
    expect(w.texts()).toEqual(["above", "X-Ythree"]);
    w.undo();
    w.undo();
    expect(w.texts()).toEqual(["above", "three"]);
  });
});

describe("what remains", () => {
  // Yjs looks for the place of "K" by the "b" before it. That "b" was deleted and brought back, and its copy deleted for
  // good by the paste's second line. Yjs then goes on from the first "b" and not from the copy: it passes over "J".
  test.fails("FAULT: lines pasted into a word that an undo had brought back, joined, and the line made a paragraph: undo puts them back in their order", () => {
    const w = open("ab", "end");
    w.does({ type: "setBlockType", at: point(w.session.ref(0), 0), blockType: "heading2" });
    w.does({ type: "delete", range: range(w.session.ref(0), 0, 2) });
    w.undo();
    w.does({ type: "paste", range: range(w.session.ref(0), 1), text: "J\nK\nL" });
    w.does({ type: "joinBackward", at: point(w.session.ref(1), 0) });
    expect(w.texts()).toEqual(["aJK", "Lb", "end"]);
    w.does({ type: "setBlockType", at: point(w.session.ref(0), 0), blockType: "paragraph" });
    w.undo();
    expect(w.texts()).toEqual(["aJK", "Lb", "end"]);
  });
});
