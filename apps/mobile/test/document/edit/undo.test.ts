import * as Y from "yjs";
import { afterEach, describe, expect, test } from "vitest";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { content } from "../../../src/document/input/prototypeDocument";
import type { ContentNode } from "../../../src/document/input/prototypeDocument";
import type { Edit, Run } from "../../../src/document/input/protocol";
import type { StepResult } from "../../../src/document/edit/context";
import { canonicalState, contentDocument, editing, point, range, releasedPeer } from "./helpers";

const { paragraph, node } = content;
const p = (value: string) => paragraph(null, value);
const item = (...children: ContentNode[]) => node("listItem", {}, ...children);

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const release of cleanup.splice(0)) release();
});

/** A session whose released updates feed a peer, and whose undo steps are counted by outcome. */
function open(body: readonly ContentNode[]) {
  const session = editing(contentDocument(body), { trailingParagraph: true });
  const peer = releasedPeer(session.context);
  const steps: StepResult["status"][] = [];
  const step = session.context.step.bind(session.context);
  session.context.step = (direction) => {
    const result = step(direction);
    steps.push(result.status);
    return result;
  };
  cleanup.push(
    () => peer.destroy(),
    () => session.destroy(),
  );
  const find = (text: string) => session.replica.blocks.find((block) => block.runs.map((run) => run.text).join("") === text)?.ref ?? "missing";
  const run = (edit: Edit) => {
    const ack = session.edit(edit);
    session.verify();
    peer.check();
    return ack.status === "applied" ? "applied" : ack.reason;
  };
  return { session, peer, steps, find, run };
}

const numbered = () => [node("orderedList", {}, item(p("four")), item(p("five")), item(p("six"))), p("after")];

describe("undo results other replicas would decode differently (Yjs 13.6.33, upstream issue 864)", () => {
  test("are refused: the step's update never leaves, the document is as before the step and both stacks are cleared", () => {
    // Enter, undo, Enter, undo, then Backspace at the start of two list items (one undo step), then undo: Yjs restores
    // "e" with the same item as origin and right origin, so the device would show "five" and every other replica "fiev".
    const { session, peer, steps, find, run } = open(numbered());
    expect([
      run({ type: "split", at: point(find("five"), 2) }),
      run({ type: "undo" }),
      run({ type: "split", at: point(find("five"), 3) }),
      run({ type: "undo" }),
      run({ type: "joinBackward", at: point(find("four"), 0) }),
      run({ type: "joinBackward", at: point(find("five"), 0) }),
    ]).toEqual(["applied", "applied", "applied", "applied", "applied", "applied"]);
    const display = session.texts();
    const before = canonicalState(session.doc);
    const document = session.doc;
    const released = peer.updates;
    let replaced = 0;
    cleanup.push(session.context.onReplace((previous) => (replaced++, previous.destroy())));

    expect(run({ type: "undo" })).toBe("undo-unavailable");
    expect(steps.at(-1)).toBe("diverged");
    // Nothing left the device, the display never showed the step, and the document is the one from before it.
    expect(peer.updates).toBe(released);
    expect(session.texts()).toEqual(display);
    expect(replaced).toBe(1);
    expect(session.doc).not.toBe(document);
    expect(canonicalState(session.doc)).toEqual(before);
    expect(session.controller.state()).toEqual({ canUndo: false, canRedo: false });
    expect(session.deliveries.filter((delivery) => delivery.type === "state").at(-1)).toEqual({ type: "state", canUndo: false, canRedo: false });

    // Editing goes on in the rebuilt document, under the same refs, and every replica follows.
    expect(run({ type: "insert", at: point(find("five"), 4), text: "!" })).toBe("applied");
    expect(session.texts()).toContain("five!");
    expect(run({ type: "undo" })).toBe("applied");
    expect(session.texts()).toEqual(display);
  });

  test("every shortened or separated form of the sequence keeps the replicas equal", () => {
    type Step = [string, (find: (text: string) => string) => Edit];
    const all: Step[] = [
      ["type x", (find) => ({ type: "insert", at: point(find("five"), 4), text: "x" })],
      ["undo", () => ({ type: "undo" })],
      ["split five@2", (find) => ({ type: "split", at: point(find("five"), 2) })],
      ["delete four[2,3]", (find) => ({ type: "delete", range: range(find("four"), 2, 3) })],
      ["split five@3", (find) => ({ type: "split", at: point(find("five"), 3) })],
      ["lift four", (find) => ({ type: "joinBackward", at: point(find("four"), 0) })],
      ["redo", () => ({ type: "redo" })],
      ["lift five", (find) => ({ type: "joinBackward", at: point(find("five"), 0) })],
      ["outdent six", (find) => ({ type: "outdent", at: point(find("six"), 3) })],
    ];
    const pick = (...names: string[]) => names.map((name) => all.find(([label]) => label === name)!);
    const variants: Record<string, Step[]> = {
      shortest: pick("split five@2", "undo", "split five@3", "undo", "lift four", "lift five", "undo"),
      separateSteps: pick("split five@2", "undo", "split five@3", "undo", "lift four", "redo", "lift five", "undo", "undo"),
      separateStepsOneUndo: pick("split five@2", "undo", "split five@3", "undo", "lift four", "redo", "lift five", "undo"),
      oneSplitOnly: pick("split five@3", "undo", "lift four", "lift five", "undo"),
      noLiftFour: pick("split five@2", "undo", "split five@3", "undo", "lift five", "undo"),
      original: pick(
        "type x",
        "undo",
        "split five@2",
        "undo",
        "delete four[2,3]",
        "split five@3",
        "undo",
        "lift four",
        "redo",
        "lift five",
        "redo",
        "outdent six",
        "undo",
        "undo",
      ),
    };
    const diverged: string[] = [];
    for (const [name, steps] of Object.entries(variants)) {
      const opened = open([node("orderedList", { start: 4, type: "I" }, item(p("four")), item(p("five")), item(p("six"))), p("after")]);
      // Each step checks that the live document, its encoded state and the peer agree.
      for (const [, make] of steps) opened.run(make(opened.find));
      if (opened.steps.includes("diverged")) diverged.push(name);
      for (const release of cleanup.splice(0)) release();
    }
    // The guard is what keeps them equal: without it these variants diverge.
    expect(diverged).toEqual(["shortest", "separateSteps", "separateStepsOneUndo", "original"]);
  });
});

describe("an undo or redo step whose update the server would refuse", () => {
  // Three UTF-8 bytes per unit, as pasted Japanese or Chinese text would be: deleting is cheap, bringing it back is not.
  const cjk = (count: number) => "文".repeat(count);

  test("undoing a large deletion is refused as too large: nothing leaves, the document is as before and both stacks are cleared", () => {
    const { session, peer, steps, run } = open([p(cjk(60_000)), p("after")]);
    expect(run({ type: "delete", range: range(session.ref(0), 0, 60_000) })).toBe("applied");
    const display = session.texts();
    const before = canonicalState(session.doc);
    const released = peer.updates;
    expect(session.controller.state()).toEqual({ canUndo: true, canRedo: false });

    expect(run({ type: "undo" })).toBe("too-large");
    expect(steps.at(-1)).toBe("too-large");
    expect(peer.updates).toBe(released);
    expect(session.texts()).toEqual(display);
    expect(canonicalState(session.doc)).toEqual(before);
    expect(session.controller.state()).toEqual({ canUndo: false, canRedo: false });
    expect(session.deliveries.filter((delivery) => delivery.type === "state").at(-1)).toEqual({ type: "state", canUndo: false, canRedo: false });

    // Editing goes on in the rebuilt document.
    expect(run({ type: "insert", at: point(session.ref(0), 0), text: "a" })).toBe("applied");
    expect(run({ type: "undo" })).toBe("applied");
    expect(session.texts()).toEqual(display);
  });

  test("redoing a large insertion is refused the same way, and clears the undo stack too", () => {
    const { session, peer, steps, run } = open([p("start"), p("after")]);
    const manager = session.context.undoManager;
    expect(run({ type: "insert", at: point(session.ref(0), 5), text: "!" })).toBe("applied");
    manager.stopCapturing();
    // Two insertions in one step: each fits in one update, together they do not.
    const timeout = manager.captureTimeout;
    manager.captureTimeout = Number.POSITIVE_INFINITY;
    expect(run({ type: "insert", at: point(session.ref(0), 6), text: cjk(20_000) })).toBe("applied");
    expect(run({ type: "insert", at: point(session.ref(0), 20_006), text: cjk(20_000) })).toBe("applied");
    manager.captureTimeout = timeout;
    expect(run({ type: "undo" })).toBe("applied");
    expect(session.text(0)).toBe("start!");
    expect(session.controller.state()).toEqual({ canUndo: true, canRedo: true });
    const before = canonicalState(session.doc);
    const released = peer.updates;

    expect(run({ type: "redo" })).toBe("too-large");
    expect(steps.at(-1)).toBe("too-large");
    expect(peer.updates).toBe(released);
    expect(session.text(0)).toBe("start!");
    expect(canonicalState(session.doc)).toEqual(before);
    expect(session.controller.state()).toEqual({ canUndo: false, canRedo: false });
  });
});

/** A peer's change, delivered to the device as a collaborator's update. */
function fromPeer(doc: Y.Doc, change: (fragment: Y.XmlFragment) => void) {
  const peer = new Y.Doc();
  peer.getXmlFragment(DOCUMENT_FIELD);
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  peer.transact(() => change(peer.getXmlFragment(DOCUMENT_FIELD)));
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)), "remote");
  peer.destroy();
}

const at = (fragment: Y.XmlFragment, path: readonly number[]) => {
  let element = fragment.get(path[0]) as Y.XmlElement;
  for (const index of path.slice(1)) element = element.get(index) as Y.XmlElement;
  return element;
};

/** The inline items with attributes of their own, which an edit that copies one writes again. */
const INLINE: Record<string, ContentNode> = {
  person: node("userMention", { id: "m1", userId: "u1", name: "Ada", by: "u2" }),
  group: node("userMention", { id: "m2", groupId: "g1", name: "Field team", by: "u2" }),
  "page link": node("pageLink", { pageId: "p1", title: "Page" }),
  "link chip": node("linkChip", { href: "https://example.com/page", title: "Chip", icon: "🔗" }),
  date: node("dateMention", { id: "d1", date: "2026-03-08" }),
  formula: node("mathInline", { latex: "x^2" }),
};

describe("undo of an edit that copied an inline item with attributes", () => {
  const holding = (inline: ContentNode, before = "with ") => paragraph(null, before, inline, " after");
  const bullets = (...items: ContentNode[]) => node("bulletList", {}, ...items);
  // A block is copied whole, with the lines and lists in it, when it moves under another one.
  const deep = (inline: ContentNode) =>
    bullets(item(p("one")), item(holding(inline), holding(inline, "second "), bullets(item(holding(inline, "nested ")))), item(p("last")));
  type Case = [string, (inline: ContentNode) => ContentNode[], (session: ReturnType<typeof open>["session"]) => Edit];
  const line = (inline: ContentNode) => [p("above"), holding(inline), p("end")];
  const cases: Case[] = [
    ["its line made a heading", line, ({ ref }) => ({ type: "setBlockType", at: point(ref(1), 0), blockType: "heading1" })],
    ["its line made a bullet", line, ({ ref }) => ({ type: "setBlockType", at: point(ref(1), 0), blockType: "bullet" })],
    ["its line joined to the one above", line, ({ ref }) => ({ type: "joinBackward", at: point(ref(1), 0) })],
    ["Enter in front of it", line, ({ ref }) => ({ type: "split", at: point(ref(1), 5) })],
    ["Enter in front of it in a list item with more in it", (inline) => [p("above"), deep(inline)], ({ ref }) => ({ type: "split", at: point(ref(2), 5) })],
    ["an item with it, a second line and a list indented", (inline) => [p("above"), deep(inline)], ({ ref }) => ({ type: "indent", at: point(ref(2), 0) })],
    ["the same outdented", (inline) => [p("above"), deep(inline)], ({ ref }) => ({ type: "outdent", at: point(ref(2), 0) })],
    ["the same joined to the item above", (inline) => [p("above"), deep(inline)], ({ ref }) => ({ type: "joinBackward", at: point(ref(2), 0) })],
    ["the same made plain text", (inline) => [p("above"), deep(inline)], ({ ref }) => ({ type: "setBlockType", at: point(ref(2), 0), blockType: "paragraph" })],
    [
      "the first line of a quote joined to the one above",
      (inline) => [p("above"), node("blockquote", {}, holding(inline), holding(inline, "second "))],
      ({ ref }) => ({ type: "joinBackward", at: point(ref(1), 0) }),
    ],
  ];
  test.each(cases)("%s: undone in one step, with every attribute, and what was done before stays undoable", (_, body, edit) => {
    for (const [name, inline] of Object.entries(INLINE)) {
      const { session, run } = open(body(inline));
      // Equal runs side by side read as one: an edit can leave them apart.
      const display = () =>
        session.replica.blocks.map(({ ref: _ref, runs, ...block }) => {
          const joined: Run[] = [];
          for (const run of runs) {
            const last = joined.at(-1);
            const same = last && !last.atom && !run.atom && JSON.stringify(last.marks) === JSON.stringify(run.marks);
            if (same) joined.splice(-1, 1, { ...run, text: last.text + run.text });
            else joined.push(run);
          }
          return JSON.parse(JSON.stringify({ ...block, runs: joined })) as unknown;
        });
      const start = display();
      expect(run({ type: "insert", at: point(session.ref(0), 5), text: "!" }), name).toBe("applied");
      session.context.undoManager.stopCapturing();
      const typed = display();
      expect(run(edit(session)), name).toBe("applied");
      const edited = display();
      expect(edited, name).not.toEqual(typed);
      expect(run({ type: "undo" }), name).toBe("applied");
      expect(display(), name).toEqual(typed);
      expect(run({ type: "undo" }), name).toBe("applied");
      expect(display(), name).toEqual(start);
      expect(run({ type: "redo" }), name).toBe("applied");
      expect(run({ type: "redo" }), name).toBe("applied");
      expect(display(), name).toEqual(edited);
      const copies = session.context.binding.project().blocks.flatMap(function inlines(block): unknown[] {
        return block.kind === "block" ? block.children.flatMap(inlines) : block.kind === "text-block" ? block.inline.filter(({ kind }) => kind !== "text") : [];
      });
      const attrs = Object.fromEntries(Object.entries(inline.attrs ?? {}));
      for (const copy of copies) expect(copy, name).toMatchObject({ kind: "inline-atom", attrs });
    }
  });

  test("is refused as before when a newer client gave the copied item an attribute this device does not know", () => {
    const { session, run } = open([p("above"), holding(INLINE.person!), p("end")]);
    expect(run({ type: "setBlockType", at: point(session.ref(1), 0), blockType: "heading1" })).toBe("applied");
    fromPeer(session.doc, (fragment) => at(fragment, [1, 1]).setAttribute("futureData", "peer"));
    const before = canonicalState(session.doc);
    expect(run({ type: "undo" })).toBe("undo-unavailable");
    expect(canonicalState(session.doc)).toEqual(before);
  });
});

describe("undo inside content a peer has since made protected", () => {
  const cases: [string, ContentNode[], number[], (find: (text: string) => string) => Edit][] = [
    ["text in a list item", [node("bulletList", {}, item(p("one"))), p("end")], [0, 0], (find) => ({ type: "insert", at: point(find("one"), 3), text: "X" })],
    ["text in a list", [node("bulletList", {}, item(p("one"))), p("end")], [0], (find) => ({ type: "insert", at: point(find("one"), 3), text: "X" })],
    ["text in a quote", [node("blockquote", {}, p("one")), p("end")], [0], (find) => ({ type: "insert", at: point(find("one"), 3), text: "X" })],
    [
      "Enter in a list item inside a quote",
      [node("blockquote", {}, node("bulletList", {}, item(p("onetwo")))), p("end")],
      [0],
      (find) => ({ type: "split", at: point(find("onetwo"), 3) }),
    ],
    [
      "Enter before a mention in a list item inside a quote",
      [node("blockquote", {}, node("bulletList", {}, item(paragraph(null, "one", INLINE.person!, "two")))), p("end")],
      [0],
      (find) => ({ type: "split", at: point(find("one\uFFFCtwo"), 3) }),
    ],
  ];
  test.each(cases)("%s is refused as protected, changes nothing and clears both stacks", (_, body, path, edit) => {
    const { session, peer, find, run } = open(body);
    expect(run(edit(find))).toBe("applied");
    // A newer web client adds an attribute this device does not know to the enclosing block.
    fromPeer(session.doc, (fragment) => at(fragment, path).setAttribute("futureData", "peer"));
    session.verify();
    const before = canonicalState(session.doc);
    const released = peer.updates;
    expect(run({ type: "undo" })).toBe("protected");
    expect(canonicalState(session.doc)).toEqual(before);
    expect(peer.updates).toBe(released);
    expect(session.controller.state()).toEqual({ canUndo: false, canRedo: false });
    expect(session.deliveries.filter((delivery) => delivery.type === "state").at(-1)).toEqual({ type: "state", canUndo: false, canRedo: false });
  });

  test("a change to the block the step touched itself clears both stacks as it arrives", () => {
    for (const change of [
      (fragment: Y.XmlFragment) => (fragment.get(0) as Y.XmlElement).setAttribute("futureData", "peer"),
      (fragment: Y.XmlFragment) => ((fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText).format(0, 5, { futureMark: { tint: "peer" } }),
    ]) {
      const { session, find, run } = open([p("one two"), p("end")]);
      expect(run({ type: "insert", at: point(find("one two"), 3), text: "X" })).toBe("applied");
      fromPeer(session.doc, change);
      expect(session.controller.state()).toEqual({ canUndo: false, canRedo: false });
      const before = canonicalState(session.doc);
      expect(run({ type: "undo" })).toBe("undo-unavailable");
      expect(canonicalState(session.doc)).toEqual(before);
    }
  });

  test("an undo step elsewhere still applies", () => {
    const { session, find, run } = open([p("one"), p("two"), p("end")]);
    expect(run({ type: "insert", at: point(find("two"), 3), text: "X" })).toBe("applied");
    fromPeer(session.doc, (fragment) => (fragment.get(0) as Y.XmlElement).setAttribute("futureData", "peer"));
    expect(run({ type: "undo" })).toBe("applied");
    expect(session.texts().slice(1)).toEqual(["two", "end"]);
    expect(run({ type: "redo" })).toBe("applied");
    expect(session.texts()[1]).toBe("twoX");
  });
});

describe("how far the protection check reaches", () => {
  const { text } = content;

  test("protected content in a sibling item does not stop an undo step in another item", () => {
    const { session, find, run } = open([node("bulletList", {}, item(p("one")), item(p("two"))), p("end")]);
    expect(run({ type: "insert", at: point(find("two"), 3), text: "X" })).toBe("applied");
    // The first item becomes opaque to this device; the step changes only the second item's text.
    fromPeer(session.doc, (fragment) => at(fragment, [0, 0]).setAttribute("futureData", "peer"));
    expect(run({ type: "undo" })).toBe("applied");
    expect(session.texts().slice(1)).toEqual(["two", "end"]);
  });

  test("an opaque inline element separates text the step may change from it", () => {
    for (const [where, offset] of [
      ["before", 3],
      ["after", 4],
    ] as const) {
      const { session, run } = open([paragraph(null, "one", node("futureInline", {}), "two"), p("end")]);
      expect(run({ type: "insert", at: point(session.ref(0), offset), text: "X" }), where).toBe("applied");
      expect(run({ type: "undo" }), where).toBe("applied");
      expect(session.text(0), where).toBe("one\uFFFCtwo");
    }
  });

  test("protected text covers its whole run of text, as the model's own refusals do, and stops there", () => {
    const { session, run } = open([paragraph(null, "one ", text("kept", { type: "futureMark" }), " two", node("hardBreak"), "three"), p("end")]);
    // The model refuses typing anywhere in a run of text holding a mark it does not know.
    expect(run({ type: "insert", at: point(session.ref(0), 12), text: "X" })).toBe("protected");
    // After the hard break, the next run of text in the same block can be typed in and the step undone.
    expect(run({ type: "insert", at: point(session.ref(0), 18), text: "X" })).toBe("applied");
    expect(run({ type: "undo" })).toBe("applied");
    expect(session.text(0)).toBe("one kept two\u2028three");
  });
});
