import * as Y from "yjs";
import { bindDocument, type Block, type EditIntent } from "../../src/reuse/document";
import {
  body,
  check,
  close,
  element,
  equalBytes,
  fixture,
  flatten,
  fresh,
  load,
  paragraph,
  range,
  readOnly,
  ref,
  remember,
  run,
  snapshot,
  text,
  visible,
  xml,
} from "./documentFixtures";
import { defineCorpus } from "./suite";

const names = ["linkChip", "mathInline", "pageLink", "dateMention", "userMention"] as const;
const operations = ["before", "after", "delete", "replace", "split before", "split after", "join left", "join right", "bold", "unbold", "break"] as const;
const scenarios = [
  "surrounding",
  "whole mark",
  "partial mark",
  "block attribute",
  "item attribute",
  "list attribute",
  "quote attribute",
  "opaque atom",
] as const;
type Name = (typeof names)[number];
type Operation = (typeof operations)[number];
type Scenario = (typeof scenarios)[number];

function retrieveAtom(name: Name) {
  const doc = load(fixture("knownInline"), 17);
  try {
    const atom = element(element(body(doc), 0), 2 * names.indexOf(name) + 1);
    check(atom.nodeName === name, "The web fixture is missing the requested inline atom");
    return atom.clone();
  } finally {
    close(doc);
  }
}

function protectedMark(partial: boolean) {
  const protectedRun = run("marked");
  protectedRun.format(partial ? 1 : 0, partial ? 2 : 6, { futureMark: { value: "kept" } });
  return protectedRun;
}

function setup(name: Name, operation: Operation, scenario: Scenario) {
  const doc = fresh(17);
  const atom = retrieveAtom(name);
  const left = run("ab");
  const right = run("cd");
  if (operation === "unbold") {
    for (const part of [left, right]) part.format(0, 2, { bold: {} });
  }
  const opaque = xml("futureBlock", paragraph("opaque child"));
  const whole = protectedMark(false);
  const partial = protectedMark(true);
  const outside = paragraph("outside");
  outside.setAttribute("futureAttribute", "preserve 🖋");
  const markedLeft = scenario === "whole mark" ? whole : left;
  const markedRight = scenario === "partial mark" ? partial : right;
  const target = xml("paragraph", markedLeft, atom, markedRight);
  const peerTarget = paragraph("beside the opaque block");
  const lead = paragraph("lead");
  const trail = paragraph("tail");
  const siblings = operation === "join right" ? [lead, target] : [target, trail];
  let quote: Y.XmlElement;
  let attributed: Y.XmlElement | undefined;
  if (scenario === "item attribute" || scenario === "list attribute" || scenario === "quote attribute") {
    const item = xml("listItem", ...siblings);
    const list = xml("bulletList", item);
    quote = xml("blockquote", list);
    attributed = scenario === "item attribute" ? item : scenario === "list attribute" ? list : quote;
  } else {
    quote = xml("blockquote", ...siblings);
    if (scenario === "block attribute") attributed = target;
    if (scenario === "opaque atom") attributed = atom;
  }
  const otherProtectedText = xml("paragraph");
  if (markedLeft !== whole) otherProtectedText.insert(0, [whole]);
  if (markedRight !== partial) otherProtectedText.insert(0, [partial]);
  if (attributed) attributed.setAttribute("futureAttribute", "keep e\u0301");
  body(doc).insert(0, [peerTarget, opaque, quote, otherProtectedText, outside]);
  const verify = [opaque, whole, partial, outside, ...(attributed ? [attributed] : [])].map(remember);
  return { doc, atom, target, lead, trail, verify, peerTarget, beforeAtom: markedLeft.length, afterAtom: markedLeft.length + 1 };
}

function makeIntent(operation: Operation, { target, lead, trail, beforeAtom, afterAtom }: ReturnType<typeof setup>): EditIntent {
  const block = ref(target);
  switch (operation) {
    case "before":
    case "after":
      return { type: "replaceText", range: range(block, operation === "before" ? beforeAtom : afterAtom), text: "!" };
    case "delete":
    case "replace":
      return { type: "replaceText", range: range(block, beforeAtom, afterAtom), text: operation === "replace" ? "!" : "" };
    case "split before":
    case "split after":
      return { type: "splitBlock", block, offset: operation === "split before" ? beforeAtom : afterAtom };
    case "join left":
      return { type: "joinBlocks", block, next: ref(trail) };
    case "join right":
      return { type: "joinBlocks", block: ref(lead), next: block };
    case "bold":
    case "unbold":
      return { type: "toggleMark", range: range(block, 0, afterAtom + (target.get(2) as Y.XmlText).length), mark: "bold" };
    case "break":
      return { type: "insertHardBreak", block, offset: beforeAtom };
  }
}

function expectedRefusal(operation: Operation, scenario: Scenario) {
  if (scenario === "block attribute") return "protected-content";
  if (scenario.endsWith("attribute")) return "missing-block";
  if (scenario === "opaque atom" && !["before", "after"].includes(operation)) return "protected-content";
  if (scenario === "whole mark" && operation !== "after") return "protected-content";
  if (scenario === "partial mark" && operation !== "before") return "protected-content";
}

function checkEdit(operation: Operation, before: Block, after: readonly Block[], blockRef: string, beforeAtom: number) {
  const result = after.find((block) => block.ref === blockRef);
  const textBefore = visible(before);
  switch (operation) {
    case "before":
    case "after": {
      check(result?.kind === "text-block", "Typing lost the edited atom paragraph");
      const offset = operation === "before" ? beforeAtom : beforeAtom + 1;
      check(visible(result) === textBefore.slice(0, offset) + "!" + textBefore.slice(offset), "Typing landed on the wrong side of the atom");
      break;
    }
    case "delete":
    case "replace":
    case "break":
      check(result?.kind === "text-block", "Editing the atom lost the paragraph");
      check(
        visible(result) ===
          textBefore.slice(0, beforeAtom) + (operation === "replace" ? "!" : operation === "break" ? "\ufffc\ufffc" : "") + textBefore.slice(beforeAtom + 1),
        "The edit changed the content outside the selected atom",
      );
      break;
    case "bold":
    case "unbold":
      check(
        result?.kind === "text-block" &&
          result.inline.every((part) => part.kind !== "text" || part.marks.some((mark) => mark.type === "bold") === (operation === "bold")),
        "Toggling bold selected the wrong text around the atom",
      );
      break;
    case "split before":
    case "split after": {
      const offset = operation === "split before" ? beforeAtom : beforeAtom + 1;
      const visibleBlocks = after.flatMap((block) => (block.kind === "text-block" ? [visible(block)] : []));
      const left = visibleBlocks.indexOf(textBefore.slice(0, offset));
      check(left >= 0 && visibleBlocks[left + 1] === textBefore.slice(offset), "Splitting changed the text on either side of the atom");
      break;
    }
    case "join left":
    case "join right":
      check(
        after.some((block) => block.kind === "text-block" && visible(block) === (operation === "join left" ? textBefore + "tail" : "lead" + textBefore)),
        "Joining lost text or the inline atom",
      );
      break;
  }
}

function exercise(name: Name, operation: Operation, scenario: Scenario) {
  const prepared = setup(name, operation, scenario);
  const { doc, target, atom, beforeAtom, verify, peerTarget } = prepared;
  const initial = Y.encodeStateAsUpdate(doc);
  const vector = Y.encodeStateVector(doc);
  const peer = load(initial, 31);
  const tracking = scenario === "surrounding" && name === "userMention" && !operation.startsWith("join");
  const model = bindDocument(body(doc), tracking ? { user: { id: "editor", name: "Fixture editor" }, now: () => 123 } : undefined);
  try {
    const projection = model.project();
    const blockRef = ref(target);
    const before = flatten(projection.blocks).find((block) => block.ref === blockRef);
    const intent = makeIntent(operation, prepared);
    const verifyAtom = scenario === "surrounding" && operation !== "delete" && operation !== "replace" ? remember(atom) : undefined;
    let transactions = 0;
    doc.on("afterTransaction", () => transactions++);
    const result = model.apply(intent, projection.revision);
    const refusal = expectedRefusal(operation, scenario);
    if (refusal) {
      check(!result.ok && result.reason === refusal, `Expected ${refusal} for ${scenario} / ${operation}`);
      check(transactions === 0, "A protected atom edit opened a transaction");
      equalBytes(Y.encodeStateAsUpdate(doc), initial, "A protected atom edit wrote bytes");
    } else {
      check(result.ok && before?.kind === "text-block", `Refused an eligible ${operation} beside ${scenario}`);
      const blocks = flatten(model.project().blocks);
      checkEdit(operation, before, blocks, blockRef, beforeAtom);
      if (tracking) {
        check(
          blocks.some((block) => block.kind === "text-block" && block.attrs.editedBy === "editor"),
          "An atom edit was not tracked",
        );
      }
      if (operation === "before" || operation === "after") {
        const offset = beforeAtom + (operation === "before" ? 1 : 2);
        const selection = result.selection;
        const expected = range(blockRef, offset);
        check(selection && JSON.stringify(model.resolveSelection(selection)) === JSON.stringify(expected), "The caret landed on the wrong side of the atom");
      }
    }
    let protectedItems = verify.reduce((total, verifyItem) => total + verifyItem(doc), 0);
    let retainedAtomItems = verifyAtom?.(doc) ?? 0;
    const peerBlock = element(body(peer), 0);
    const peerText = text(peerBlock);
    peerText.insert(peerText.length, "!");
    const deltas = [Y.encodeStateAsUpdate(doc, vector), Y.encodeStateAsUpdate(peer, vector)];
    let merged: Uint8Array | undefined;
    for (const order of [deltas, deltas.slice().reverse()]) {
      const joined = load(initial, 42);
      try {
        for (const delta of order) Y.applyUpdate(joined, delta);
        protectedItems += verify.reduce((total, verifyItem) => total + verifyItem(joined), 0);
        retainedAtomItems += verifyAtom?.(joined) ?? 0;
        check(
          ref(element(body(joined), 0)) === ref(peerTarget) &&
            text(element(body(joined), 0))
              .toString()
              .endsWith("!"),
          "Typing beside the opaque block was lost",
        );
        const bytes = Y.encodeStateAsUpdate(joined);
        if (merged) equalBytes(bytes, merged, "Opposite merge orders around an atom diverged");
        else merged = bytes;
      } finally {
        close(joined);
      }
    }
    return { protectedItems, retainedAtomItems, result: result.ok ? "applied" : result.reason, ...snapshot(doc) };
  } finally {
    model.destroy();
    close(doc);
    close(peer);
  }
}

function backspaceBesideUnknown(inline: boolean) {
  const doc = fresh(17);
  const atom = xml(inline ? "futureInline" : "futureBlock");
  atom.setAttribute("payload", "keep");
  const before = inline ? xml("paragraph", run("before"), atom) : atom;
  const target = paragraph("after");
  body(doc).insert(0, [before, target]);
  const model = bindDocument(body(doc));
  try {
    const protect = remember(atom);
    const initial = Y.encodeStateAsUpdate(doc);
    let transactions = 0;
    doc.on("afterTransaction", () => transactions++);
    const result = model.apply({ type: "backspaceAtBlockStart", block: ref(target) }, model.project().revision);
    check(!result.ok && result.reason === "protected-content", "Backspace crossed a protected neighbor");
    check(transactions === 0, "Refused Backspace opened a transaction");
    equalBytes(Y.encodeStateAsUpdate(doc), initial, "Refused Backspace wrote bytes");
    return { protectedItems: protect(doc), ...snapshot(doc) };
  } finally {
    model.destroy();
    close(doc);
  }
}

export const documentAtomCases = defineCorpus("Document model", (test) => {
  test("web inline atom families each occupy one offset without rewriting their attrs", () => {
    const doc = load(fixture("knownInline"), 17);
    const model = bindDocument(body(doc));
    try {
      const block = readOnly(doc, () => model.project().blocks[0]);
      check(block.kind === "text-block" && block.length === 11, "Unexpected atom paragraph length");
      const atomViews = block.inline.filter((part) => part.kind === "inline-atom");
      check(atomViews.length === names.length, "The web fixture has unrecognized inline nodes");
      let protectedItems = 0;
      for (const [index, view] of atomViews.entries()) {
        const atom = element(element(body(doc), 0), index * 2 + 1);
        check(view.name === names[index] && view.from === index * 2 + 1 && view.to === view.from + 1, "The atom occupies the wrong offsets");
        protectedItems += remember(atom)(doc);
        const selection = model.createSelection(range(block.ref, view.from, view.to));
        check(
          selection && JSON.stringify(model.resolveSelection(selection)) === JSON.stringify(range(block.ref, view.from, view.to)),
          "Atom selection did not round trip",
        );
      }
      return { protectedItems, atoms: atomViews, ...snapshot(doc) };
    } finally {
      model.destroy();
      close(doc);
    }
  });
  for (const name of names) {
    for (const operation of operations) {
      test(`inline atoms / ${name} / ${operation} with opaque neighbors`, () => exercise(name, operation, "surrounding"));
    }
  }
  for (const scenario of scenarios) {
    if (scenario === "surrounding") continue;
    for (const operation of operations) {
      test(`inline atoms / ${scenario} / ${operation}`, () => exercise("pageLink", operation, scenario));
    }
  }
  test("Backspace after an unknown block refuses without writing", () => backspaceBesideUnknown(false));
  test("Backspace after prose containing an unknown atom refuses without writing", () => backspaceBesideUnknown(true));
});
