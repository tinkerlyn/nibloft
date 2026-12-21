import * as Y from "yjs";
import { describe, expect, test } from "vitest";
import type { EditResult } from "../../../src/reuse/document";
import { content } from "../../../src/document/input/prototypeDocument";
import type { ContentNode } from "../../../src/document/input/prototypeDocument";
import { hardBreak, type Acknowledgment, type Edit } from "../../../src/document/input/protocol";
import { COPY_ALLOWANCE, COPY_LIMIT, PASTE_LINE_LIMIT, pasteEstimate, PASTE_TIME_LIMIT } from "../../../src/document/edit/controller";
import { longDocument } from "../../../src/document/input/longDocument";
import { canonicalState, contentDocument, editing, mostBreaks, mostLines, pasteSize, point, range } from "./helpers";

const { paragraph, node, text } = content;
const p = (value: string) => paragraph(null, value);
const item = (...children: ContentNode[]) => node("listItem", {}, ...children);

/** The server refuses a single update larger than this. */
const SERVER_LIMIT = 128 * 1024;
const tail = "t".repeat(10_000);
/**
 * 160 one-letter runs, every other one a link with a 4,000-character address: under the copy estimate, which counts a
 * run and not its marks, but Enter in the middle copies 40 addresses (160 KB), so lines pasted there pass the update
 * limit midway. Enter keeps the longer half in place, so plain text no longer can.
 */
const linkedRuns = () =>
  Array.from({ length: 160 }, (_, i) => (i % 2 ? text("b") : text("a", { type: "link", attrs: { href: `https://example.test/${i}/${"x".repeat(4_000)}` } })));
const linkedMiddle = 80;
const lines = (count: number, line = "l") => Array.from({ length: count }, () => line).join("\n");
const breaks = (count: number, piece = "l") => Array.from({ length: count + 1 }, () => piece).join(hardBreak);
/** The size of a Document for the paste budget, for a paste into the block `target` names (the first one by default). */
const sizeOf = (body: readonly ContentNode[], target = (session: Session) => session.ref(0)) => {
  const session = editing(contentDocument(body), { trailingParagraph: true });
  try {
    return pasteSize(session.context, target(session));
  } finally {
    session.destroy();
  }
};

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
  test("lines pasted before a 10,000-unit tail stay far under the server's limit: Enter leaves the longer tail in place", () => {
    // While each Enter between the lines copied the rest of the paragraph, 150 lines made 1.5 MB and were refused.
    for (const count of [40, 150]) {
      const result = measure([p("head " + tail)], (session) => ({ type: "paste", range: range(session.ref(0), 5), text: lines(count) }));
      expect(result.status).toBe("applied");
      expect(result.bytes).toBeLessThan(SERVER_LIMIT / 8);
      expect(result.texts[0]).toBe("head l");
      expect(result.texts.filter((value) => value.includes(tail))).toEqual(["l" + tail]);
    }
  });

  test("lines pasted where Enter copies more than the update limit (long link addresses) are refused as too large", () => {
    const result = measure([paragraph(null, ...linkedRuns())], (session) => ({ type: "paste", range: range(session.ref(0), linkedMiddle), text: lines(40) }));
    expect(result.status).toBe("too-large");
  });

  test("lines pasted into an item with a 10,000-unit nested list stay far under the server's limit", () => {
    const body = [node("bulletList", {}, item(p("head"), node("bulletList", {}, item(p(tail)))))];
    const result = measure(body, (session) => ({
      type: "paste",
      range: range(session.ref(0), 4),
      text: lines(mostLines(sizeOf(body))),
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
    const count = mostBreaks(sizeOf([p("head " + short)]));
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
    const size = sizeOf([p("head"), p("end")]);
    const limit = mostLines(size);
    const most = mostBreaks(size);
    // In a short Document the line limit binds before the time estimate; hard breaks cost more with each one.
    expect(limit).toBe(PASTE_LINE_LIMIT);
    expect(most).toBeGreaterThanOrEqual(90);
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
    for (const [items, display, lineLimit, breakLimit] of [
      [42, 53, 181, 88],
      [416, 502, 63, 50],
      [5_000, 6_015, 9, 8],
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
      const size = sizeOf(body, (session) => target(session).from.block);
      expect([mostLines(size), mostBreaks(size)]).toEqual([lineLimit, breakLimit]);
      expect(pasteEstimate(size, new Array<number>(lineLimit).fill(0), 1)).toBeLessThanOrEqual(PASTE_TIME_LIMIT);
      const accepted = measure(body, (session) => ({ type: "paste", range: target(session), text: lines(lineLimit, "line") }));
      expect(accepted.status).toBe("applied");
      expect(accepted.texts.length).toBe(display + lineLimit - 1);
      expect(measure(body, (session) => ({ type: "paste", range: target(session), text: lines(lineLimit + 1, "line") })).status).toBe("too-large");
      expect(measure(body, (session) => ({ type: "paste", range: target(session), text: breaks(breakLimit, "piece") })).status).toBe("applied");
      expect(measure(body, (session) => ({ type: "paste", range: target(session), text: breaks(breakLimit + 1, "piece") })).status).toBe("too-large");
    }
  }, 60_000);

  test("a hard break costs more in a block that already holds many inline parts", () => {
    // Fifty links, one text run each, with plain text between them: 100 parts before the paste.
    const marked = Array.from({ length: 50 }, (_, index) => [
      text(`link ${index}`, { type: "link", attrs: { href: `https://example.com/${index}` } }),
      text(" and "),
    ]).flat();
    const body = [paragraph(null, ...marked), p("end")];
    const size = sizeOf(body);
    const most = mostBreaks(size, 100);
    expect(most).toBeLessThan(mostBreaks(size));
    expect(measure(body, (session) => ({ type: "paste", range: range(session.ref(0), 2), text: breaks(most) })).status).toBe("applied");
    expect(measure(body, (session) => ({ type: "paste", range: range(session.ref(0), 2), text: breaks(most + 1) })).status).toBe("too-large");
  });

  test("text with many hard breaks typed into an empty Document's placeholder is refused as too large", () => {
    const session = editing(contentDocument([]));
    try {
      const placeholder = session.replica.blocks[0]!.ref;
      expect(session.edit({ type: "insert", at: point(placeholder, 0), text: breaks(300) })).toMatchObject({ status: "refused", reason: "too-large" });
      expect(session.edit({ type: "paste", range: range(placeholder, 0), text: breaks(300) })).toMatchObject({ status: "refused", reason: "too-large" });
      expect(session.edit({ type: "insert", at: point(placeholder, 0), text: breaks(3) }).status).toBe("applied");
    } finally {
      session.destroy();
    }
  });
});

describe("a paste refused midway", () => {
  test("past the update limit: nothing leaves, the document is as before and the undo history goes with the rebuilt document", () => {
    // Within the paste budget and under the estimate checked first (one copy of the block), over the limit once the first
    // Enter copies the addresses of the shorter half.
    expect(mostLines(sizeOf([paragraph(null, ...linkedRuns()), p("end")]))).toBeGreaterThanOrEqual(60);
    const result = measure(
      [paragraph(null, ...linkedRuns()), p("end")],
      (session) => ({ type: "paste", range: range(session.ref(0), linkedMiddle), text: lines(60, "line") }),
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
