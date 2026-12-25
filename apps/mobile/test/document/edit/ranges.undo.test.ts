import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { UPDATE_LIMIT } from "../../../src/document/edit/context";
import { emptyRecord, recordOf, TypedHere } from "../../../src/document/edit/record";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { UNDO_LIMIT, writtenBy, type Written } from "../../../src/reuse/document";
import { canonicalState, contentDocument, editing } from "./helpers";

/**
 * A deletion across blocks that one undo could not bring back is refused (`UNDO_LIMIT` of the document model), so none
 * that was made is final. The model's estimate must never be below what the undo writes, or the undo would be refused
 * here with its history gone; and not far above it, or deletions would be refused that undo can bring back.
 * `RANGE_SIZES=1` says how much that is for each kind of page.
 */

const { paragraph, node, text } = content;
const p = (value: string) => paragraph(null, value);
const list = (...items: ContentNode[][]) => node("bulletList", {}, ...items.map((children) => node("listItem", {}, ...children)));

/** Pages of about as many bytes as one undo brings back, by how many lines they have: what weighs in each is something else. */
const PAGES: Record<string, (lines: number) => ContentNode[]> = {
  "short lines": (lines) => Array.from({ length: lines }, (_, line) => p(`l${line % 10}`)),
  "empty lines": (lines) => Array.from({ length: lines }, () => p("")),
  "long lines": (lines) => Array.from({ length: Math.ceil(lines / 10) }, () => p("lorem ipsum ".repeat(60))),
  "long lines in Greek": (lines) => Array.from({ length: Math.ceil(lines / 10) }, () => p("αβγδε ζηθικ ".repeat(30))),
  "headings with attributes": (lines) =>
    Array.from({ length: lines }, (_, line) =>
      node("heading", { level: 2, blockId: `block-${line}`, textAlign: "center", editedBy: "someone", editedAt: 1_700_000_000_000 }, text("head")),
    ),
  "nested lists": (lines) => Array.from({ length: Math.ceil(lines / 4) }, () => list([p("one"), list([p("two")], [p("three")])], [p("four")])),
  "marked text": (lines) =>
    Array.from({ length: lines }, () =>
      paragraph(
        null,
        text("plain "),
        text("bold", { type: "bold" }),
        text(" and "),
        text("link", { type: "link", attrs: { href: "https://example.com/some/where" } }),
        text(" end"),
      ),
    ),
  "nodes in text": (lines) =>
    Array.from({ length: lines }, () => paragraph(null, text("a"), node("mathInline", { latex: "x^2" }), text("b"), node("hardBreak"), text("c"))),
};

/** Deletes a page's lines from the middle of its first one to the middle of its last one, and undoes that. */
function run(lines: ContentNode[], prepare?: (session: ReturnType<typeof editing>) => void) {
  const session = editing(contentDocument([p("alpha"), ...lines, p("omega"), p("after")]), { trailingParagraph: true });
  try {
    prepare?.(session);
    const { context } = session;
    context.undoManager.stopCapturing();
    const before = canonicalState(context.doc);
    const { blocks, revision } = context.binding.project();
    const [first, last] = [blocks[0]!.ref, blocks.at(-2)!.ref];
    let written: Written | undefined;
    context.doc.once("afterTransaction", (transaction: Y.Transaction) => (written = writtenBy(context.fragment, transaction)));
    const result = context.binding.apply(
      { type: "replaceAcrossBlocks", from: { block: first, offset: 2 }, to: { block: last, offset: 2 }, text: "" },
      revision,
    );
    if (!result.ok) {
      expect(canonicalState(context.doc)).toEqual(before);
      return { result };
    }
    const record = recordOf(context.doc, [written], "", "edit", new TypedHere());
    let bytes = 0;
    const stop = context.onUpdate((update) => (bytes += update.length));
    const deleted = context.binding.project().blocks.length;
    const undone = context.step("undo");
    stop();
    expect(deleted).toBe(2);
    return { result, undone: undone.status, bytes, restored: context.binding.project().blocks.length === blocks.length, record };
  } finally {
    session.destroy();
  }
}

it("the model's limit is the one an undo step has here", () => expect(UNDO_LIMIT).toBe(UPDATE_LIMIT));

describe("the largest deletion that is made can be undone, and the next larger one is refused", () => {
  it.each(Object.entries(PAGES))("%s", (name, make) => {
    let [made, refused] = [1, 1];
    while (run(make(refused)).result.ok) [made, refused] = [refused, refused * 2];
    while (refused - made > Math.max(1, Math.floor(made / 100))) {
      const middle = Math.floor((made + refused) / 2);
      if (run(make(middle)).result.ok) made = middle;
      else refused = middle;
    }
    expect(run(make(refused)).result).toEqual({ ok: false, reason: "unsupported-structure", tooLarge: true });
    const most = run(make(made));
    expect(most).toMatchObject({ undone: "applied", restored: true });
    expect(most.bytes).toBeLessThanOrEqual(UPDATE_LIMIT);
    expect(most.bytes).toBeGreaterThan(UPDATE_LIMIT * 0.45);
    if (process.env.RANGE_SIZES) process.stdout.write(`${name}: ${made} lines, undo ${most.bytes} of ${UPDATE_LIMIT}\n`);
  });
});

it("the row of such a deletion has a complete record: nothing typed, and the rest of the last line a copy", () => {
  const { record } = run([p("middle")]);
  expect(record).toMatchObject({ ...emptyRecord(), complete: true, typed: [], copies: [{ len: 3 }] });
});
