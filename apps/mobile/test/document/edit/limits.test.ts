import * as Y from "yjs";
import { describe, expect, test } from "vitest";
import type { EditResult } from "../../../src/reuse/document";
import { content } from "../../../src/document/input/prototypeDocument";
import type { ContentNode } from "../../../src/document/input/prototypeDocument";
import { hardBreak, type Acknowledgment, type Edit } from "../../../src/document/input/protocol";
import { COPY_ALLOWANCE, COPY_LIMIT, HARD_BREAK_WORK, pasteWorkLimit } from "../../../src/document/edit/controller";
import { longDocument } from "../../../src/document/input/longDocument";
import { canonicalState, contentDocument, editing, point, range } from "./helpers";

const { paragraph, node } = content;
const p = (value: string) => paragraph(null, value);
const item = (...children: ContentNode[]) => node("listItem", {}, ...children);

/** The server refuses a single update larger than this. */
const SERVER_LIMIT = 128 * 1024;
const tail = "t".repeat(10_000);
const lines = (count: number, line = "l") => Array.from({ length: count }, () => line).join("\n");
const breaks = (count: number, piece = "l") => Array.from({ length: count + 1 }, () => piece).join(hardBreak);
/** The most hard breaks one line pasted into a Document of `blocks` blocks may hold. */
const breakLimit = (blocks: number) => Math.floor((pasteWorkLimit(blocks) - 1) / HARD_BREAK_WORK);

type Session = ReturnType<typeof editing>;

/**
 * One edit, with the update it released merged as the journal would store it. A refusal must release nothing and leave
 * the document and the display as they were.
 */
function measure(body: readonly ContentNode[], edit: (session: Session) => Edit, prepare?: (session: Session) => void) {
  const session = editing(contentDocument(body), { trailingParagraph: true });
  try {
    prepare?.(session);
    const updates: Uint8Array[] = [];
    const stop = session.context.onUpdate((update) => updates.push(update));
    const before = canonicalState(session.doc);
    const display = session.texts();
    const start = performance.now();
    const ack: Acknowledgment = session.edit(edit(session));
    const ms = performance.now() - start;
    stop();
    session.verify();
    if (ack.status === "refused") {
      expect(updates).toEqual([]);
      expect(canonicalState(session.doc)).toEqual(before);
      expect(session.texts()).toEqual(display);
    }
    const bytes = updates.length ? Y.mergeUpdates(updates).length : 0;
    if (process.env.EDITOR_COSTS)
      console.log(expect.getState().currentTestName, JSON.stringify({ status: ack.status === "applied" ? "applied" : ack.reason, bytes, ms }));
    return { ack, status: ack.status === "applied" ? "applied" : ack.reason, bytes, ms, state: session.controller.state(), texts: session.texts() };
  } finally {
    session.destroy();
  }
}

describe("edits that would copy text many times", () => {
  test("lines pasted before a 10,000-unit tail are refused as too large, after copying little more than the limit", () => {
    // Each Enter between the lines copies the rest of the paragraph: 150 lines made 1.5 MB before this was refused.
    expect(measure([p("head " + tail)], (session) => ({ type: "paste", range: range(session.ref(0), 5), text: lines(150) })).status).toBe("too-large");
    // Within the line budget, the update limit refuses it once the copies add up.
    const result = measure([p("head " + tail)], (session) => ({ type: "paste", range: range(session.ref(0), 5), text: lines(40) }));
    expect(result.status).toBe("too-large");
  });

  test("lines pasted into an item with a 10,000-unit nested list stay far under the server's limit", () => {
    const result = measure([node("bulletList", {}, item(p("head"), node("bulletList", {}, item(p(tail)))))], (session) => ({
      type: "paste",
      range: range(session.ref(0), 4),
      text: lines(pasteWorkLimit(2)),
    }));
    expect(result.status).toBe("applied");
    expect(result.bytes).toBeLessThan(SERVER_LIMIT / 8);
  });

  test("hard breaks copy the text after the caret once, not once per break", () => {
    // 300 breaks before a 10,000-unit tail made 3.0 MB; 1,000 made 10 MB in 3.5 s.
    for (const count of [300, 1_000]) {
      expect(measure([p("head " + tail)], (session) => ({ type: "paste", range: range(session.ref(0), 5), text: breaks(count) })).status).toBe("too-large");
    }
    const short = "s".repeat(2_000);
    const count = breakLimit(2);
    const result = measure([p("head " + short)], (session) => ({ type: "paste", range: range(session.ref(0), 5), text: breaks(count) }));
    expect(result.status).toBe("applied");
    expect(result.bytes).toBeLessThan(short.length + count * 40);
    expect(result.texts[0]).toBe("head " + breaks(count) + short);
  });

  test("text with hard breaks lands as typed, with the caret after it, also when it ends with a break", () => {
    for (const text of [`a${hardBreak}b${hardBreak}${hardBreak}c`, `a${hardBreak}`, `${hardBreak}${hardBreak}`, `${hardBreak}x`]) {
      const session = editing(contentDocument([p("headtail")]));
      const ack = session.edit({ type: "insert", at: point(session.ref(0), 4), text });
      session.verify();
      expect(session.text(0)).toBe("head" + text + "tail");
      expect(ack).toMatchObject({ status: "applied", selection: { from: { offset: 4 + text.length }, to: { offset: 4 + text.length } } });
      session.destroy();
    }
  });

  test("the largest pastes accepted in a short Document stay under the server's limit", () => {
    // The Document shows two blocks.
    const limit = pasteWorkLimit(2);
    const most = breakLimit(2);
    // Text and an allowance per line or break count against the copy limit, with the block the paste lands in.
    const line = "x".repeat(Math.floor((COPY_LIMIT - 200) / limit) - COPY_ALLOWANCE.block - 1);
    const piece = "x".repeat(Math.floor((COPY_LIMIT - 200) / (most + 1)) - COPY_ALLOWANCE.atom - 1);
    const many = measure([p("head"), p("end")], (session) => ({ type: "paste", range: range(session.ref(0), 4), text: lines(limit, line) }));
    expect(many.status).toBe("applied");
    expect(many.bytes).toBeLessThan(SERVER_LIMIT);
    const broken = measure([p("head"), p("end")], (session) => ({ type: "paste", range: range(session.ref(0), 4), text: breaks(most, piece) }));
    expect(broken.status).toBe("applied");
    expect(broken.bytes).toBeLessThan(SERVER_LIMIT);
    // One line or hard break more is refused before anything is applied.
    expect(measure([p("head"), p("end")], (session) => ({ type: "paste", range: range(session.ref(0), 4), text: lines(limit + 1) })).status).toBe("too-large");
    expect(measure([p("head"), p("end")], (session) => ({ type: "paste", range: range(session.ref(0), 4), text: breaks(most + 1) })).status).toBe("too-large");
  });

  test("the paste budget shrinks as the Document grows, since every intent costs more model time", () => {
    for (const [items, blocks] of [
      [416, 502],
      [5_000, 6_015],
    ] as const) {
      const body = longDocument(items);
      const target = (session: Session) =>
        range(
          session.replica.blocks.find((block) =>
            block.runs
              .map((run) => run.text)
              .join("")
              .startsWith("Reading 7:"),
          )!.ref,
          3,
        );
      // Two lines, or one line with one hard break, always fit.
      const limit = Math.max(2, pasteWorkLimit(blocks));
      expect(limit).toBe(items === 416 ? 11 : 2);
      expect(Math.max(1, breakLimit(blocks))).toBe(items === 416 ? 3 : 1);
      const accepted = measure(body, (session) => ({ type: "paste", range: target(session), text: lines(limit, "line") }));
      expect(accepted.status).toBe("applied");
      expect(accepted.texts.length).toBe(blocks + limit - 1);
      expect(measure(body, (session) => ({ type: "paste", range: target(session), text: lines(limit + 1, "line") })).status).toBe("too-large");
      const most = Math.max(1, breakLimit(blocks));
      expect(measure(body, (session) => ({ type: "paste", range: target(session), text: breaks(most, "piece") })).status).toBe("applied");
      expect(measure(body, (session) => ({ type: "paste", range: target(session), text: breaks(most + 1, "piece") })).status).toBe("too-large");
    }
  }, 60_000);
});

describe("a paste refused midway", () => {
  test("past the update limit: nothing leaves, the document is as before and the undo history goes with the rebuilt document", () => {
    // Within the paste budget and under the estimate checked first (one copy of the block), over the limit once every
    // line copies the tail: 60 copies of 2,000 units.
    expect(pasteWorkLimit(2)).toBeGreaterThanOrEqual(60);
    const result = measure(
      [p("head " + "m".repeat(2_000)), p("end")],
      (session) => ({ type: "paste", range: range(session.ref(0), 5), text: lines(60, "line") }),
      (session) => {
        session.edit({ type: "insert", at: point(session.ref(1), 3), text: "!" });
        expect(session.controller.state().canUndo).toBe(true);
      },
    );
    expect(result.status).toBe("too-large");
    expect(result.state).toEqual({ canUndo: false, canRedo: false });
  });

  test("by the model: nothing leaves and the document is as before", () => {
    const result = measure(
      [p("head"), p("end")],
      (session) => ({ type: "paste", range: range(session.ref(0), 2), text: lines(4, "line") }),
      (session) => {
        // The model refuses the fourth intent, after three have been written.
        const binding = session.context.binding;
        const apply = binding.apply.bind(binding);
        let calls = 0;
        binding.apply = (...args: Parameters<typeof apply>): EditResult => (++calls === 4 ? { ok: false, reason: "unsupported-structure" } : apply(...args));
      },
    );
    expect(result.status).toBe("unsupported");
  });
});
