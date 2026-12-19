import * as Y from "yjs";
import { afterEach, expect, test } from "vitest";
import { bindDocument, DOCUMENT_FIELD, type Block as ModelBlock, type DocumentBinding } from "../../../src/reuse/document";
import {
  blockText,
  hardBreak,
  scalarBoundary,
  type Acknowledgment,
  type Block,
  type Edit,
  type Mark,
  type TextBlockType,
} from "../../../src/document/input/protocol";
import { remember } from "../../runtime/documentFixtures";
import { bytes, editing, editorFamilies, loadDocument, point, range } from "./helpers";

/**
 * Seeded edit scripts against the real model, interleaved with a second peer whose updates arrive late and out of step,
 * as a collaborator's would. `EDITOR_FUZZ_SEEDS` and `EDITOR_FUZZ_STEPS` widen the run.
 */
const SEEDS = Number(process.env.EDITOR_FUZZ_SEEDS ?? 16);
const STEPS = Number(process.env.EDITOR_FUZZ_STEPS ?? 80);
const FIRST = Number(process.env.EDITOR_FUZZ_FIRST_SEED ?? 1);

/** Content the input does not edit: what the run must leave byte for byte as it found it. */
const known = new Set([
  "paragraph",
  "heading",
  "bulletList",
  "orderedList",
  "listItem",
  "taskList",
  "taskItem",
  "blockquote",
  "horizontalRule",
  "hardBreak",
  "linkChip",
  "mathInline",
  "pageLink",
  "dateMention",
  "userMention",
]);

function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max: number) => Math.floor(next() * max);
  const pick = <T>(values: readonly T[]): T => values[int(values.length)];
  return { next, int, pick, chance: (p: number) => next() < p };
}

type Random = ReturnType<typeof random>;

const pieces = ["a", "b", "é", "😀", "雨", " ", "xyz", "👩🏽‍🚀", "e\u0301"];
const marks: Mark[] = [
  { type: "bold" },
  { type: "italic" },
  { type: "underline" },
  { type: "strike" },
  { type: "code" },
  { type: "color", color: "red" },
  { type: "highlight", color: "yellow" },
  { type: "highlight", color: "green" },
];
const blockTypes: TextBlockType[] = ["paragraph", "heading1", "heading2", "heading3", "bullet", "ordered", "task"];

function offsetIn(rnd: Random, text: string) {
  let offset = rnd.int(text.length + 1);
  if (!scalarBoundary(text, offset)) offset--;
  return offset;
}

function typed(rnd: Random) {
  return Array.from({ length: 1 + rnd.int(3) }, () => rnd.pick(pieces)).join("");
}

/** What the view would send: edits computed from the display it holds, as UIKit would compute them. */
function localEdits(rnd: Random, blocks: readonly Block[]): Edit[] {
  const block = rnd.pick(blocks);
  const text = blockText(block);
  const at = offsetIn(rnd, text);
  const span = () => {
    const a = offsetIn(rnd, text);
    const b = offsetIn(rnd, text);
    return range(block.ref, Math.min(a, b), Math.max(a, b));
  };
  const roll = rnd.next();
  if (roll < 0.22) {
    // A burst of typing at the landing point, sometimes ending with Enter.
    const edits: Edit[] = [];
    let offset = at;
    for (let count = 1 + rnd.int(9); count > 0; count--) {
      const value = rnd.chance(0.08) ? hardBreak : typed(rnd);
      edits.push({ type: "insert", at: point(block.ref, offset), text: value });
      offset += value.length;
    }
    if (rnd.chance(0.15)) edits.push({ type: "split", at: point(block.ref, offset) });
    return edits;
  }
  if (roll < 0.32) {
    // Backspaces, one scalar each.
    const edits: Edit[] = [];
    let offset = at;
    for (let count = 1 + rnd.int(4); count > 0 && offset > 0; count--) {
      const from = scalarBoundary(text, offset - 1) ? offset - 1 : offset - 2;
      edits.push({ type: "delete", range: range(block.ref, from, offset) });
      offset = from;
    }
    return edits.length ? edits : [{ type: "joinBackward", at: point(block.ref, 0) }];
  }
  if (roll < 0.38) return [{ type: "replace", range: span(), text: rnd.chance(0.1) ? "" : typed(rnd) }];
  if (roll < 0.43) return [{ type: "split", at: point(block.ref, at) }];
  if (roll < 0.48) return [{ type: "joinBackward", at: point(block.ref, rnd.chance(0.85) ? 0 : at) }];
  if (roll < 0.52) return [{ type: "joinForward", at: point(block.ref, rnd.chance(0.85) ? text.length : at) }];
  if (roll < 0.58) return [{ type: "toggleMark", range: span(), mark: rnd.pick(marks) }];
  if (roll < 0.61) return [{ type: "setLink", range: span(), href: rnd.pick(["example.com", "https://example.org/x", "javascript:alert(1)", null]) }];
  if (roll < 0.66) return [{ type: rnd.pick(["indent", "outdent", "toggleTask"] as const), at: point(block.ref, at) }];
  if (roll < 0.71) return [{ type: "setBlockType", at: point(block.ref, at), blockType: rnd.pick(blockTypes) }];
  if (roll < 0.77) {
    const lines = Array.from({ length: 1 + rnd.int(4) }, () => (rnd.chance(0.2) ? "" : typed(rnd)));
    return [{ type: "paste", range: rnd.chance(0.7) ? range(block.ref, at) : span(), text: lines.join(rnd.pick(["\n", "\r\n"])) }];
  }
  if (roll < 0.8) return [{ type: "insertBlock", at: point(block.ref, at), blockType: rnd.pick(["divider", "quote"] as const) }];
  if (roll < 0.83) return [{ type: "deleteBlock", block: rnd.pick(blocks.filter((item) => item.kind === "divider").concat(block)).ref }];
  if (roll < 0.92) return [{ type: rnd.chance(0.6) ? "undo" : "redo" }];
  // Across blocks: the model refuses, and nothing may change.
  const other = rnd.pick(blocks);
  return [{ type: "delete", range: { from: point(block.ref, at), to: point(other.ref, offsetIn(rnd, blockText(other))) } }];
}

/** The text a run of text edits leaves in one block, as the view predicts it before the reply. */
function predict(text: string, edits: readonly Edit[]): string | undefined {
  let current = text;
  for (const edit of edits) {
    if (edit.type === "insert") current = current.slice(0, edit.at.offset) + edit.text + current.slice(edit.at.offset);
    else if (edit.type === "delete" || edit.type === "replace") {
      if (edit.range.from.block !== edit.range.to.block) return;
      current = current.slice(0, edit.range.from.offset) + (edit.type === "replace" ? edit.text : "") + current.slice(edit.range.to.offset);
    } else return;
  }
  return current;
}

function leaves(blocks: readonly ModelBlock[]): ModelBlock[] {
  return blocks.flatMap((block) => (block.kind === "block" && block.name !== "horizontalRule" ? leaves(block.children) : [block]));
}

/** Every element or text the input must not change. */
function unknownTypes(fragment: Y.XmlFragment) {
  const found: (Y.XmlElement | Y.XmlText)[] = [];
  const visit = (parent: Y.XmlFragment | Y.XmlElement) => {
    for (const child of parent.toArray()) {
      if (child instanceof Y.XmlElement) {
        if (!known.has(child.nodeName) || Object.keys(child.getAttributes()).some((key) => key.startsWith("future"))) found.push(child);
        else visit(child);
      } else if (child instanceof Y.XmlText) {
        const delta = child.toDelta() as { attributes?: Record<string, unknown> }[];
        if (delta.some((part) => Object.keys(part.attributes ?? {}).some((key) => key.startsWith("future")))) found.push(child);
      }
    }
  };
  visit(fragment);
  return found;
}

/** The same shared type in another replica of the document. */
function twin(type: Y.XmlElement | Y.XmlText, doc: Y.Doc) {
  const item = Y.getItem(doc.store, type._item!.id) as Y.Item;
  return (item.content as Y.ContentType).type as Y.XmlElement | Y.XmlText;
}

/**
 * Remembers a type's stored items in both replicas. Yjs splits items locally, so each replica is checked against its
 * own items: the bytes and identities each held when the content arrived.
 */
function rememberBoth(type: Y.XmlElement | Y.XmlText, doc: Y.Doc, peer: Y.Doc) {
  const inDoc = remember(twin(type, doc));
  const inPeer = remember(twin(type, peer));
  return () => {
    inDoc(doc);
    inPeer(peer);
  };
}

function texts(parent: Y.XmlFragment | Y.XmlElement, found: Y.XmlText[] = []): Y.XmlText[] {
  for (const child of parent.toArray()) {
    if (child instanceof Y.XmlText) {
      // Text that already holds an unknown mark is remembered: the peer leaves it alone.
      const delta = child.toDelta() as { attributes?: Record<string, unknown> }[];
      if (!delta.some((part) => Object.keys(part.attributes ?? {}).some((key) => key.startsWith("future")))) found.push(child);
    } else if (child instanceof Y.XmlElement && known.has(child.nodeName) && !Object.keys(child.getAttributes()).some((key) => key.startsWith("future")))
      texts(child, found);
  }
  return found;
}

function paragraphs(parent: Y.XmlFragment | Y.XmlElement, found: Y.XmlElement[] = []): Y.XmlElement[] {
  for (const child of parent.toArray()) {
    if (!(child instanceof Y.XmlElement) || !known.has(child.nodeName) || Object.keys(child.getAttributes()).some((key) => key.startsWith("future"))) continue;
    if (child.nodeName === "paragraph") found.push(child);
    else paragraphs(child, found);
  }
  return found;
}

const cleanup: (() => void)[] = [];
const byOutcome = new Map<string, number>();
afterEach(() => {
  for (const release of cleanup.splice(0)) release();
});

function run(seed: number) {
  const rnd = random(seed);
  const families = Object.values(editorFamilies);
  const doc = loadDocument(bytes(families[0]), 100_000 + seed);
  for (const update of families.slice(1)) Y.applyUpdate(doc, bytes(update));
  const peer = loadDocument(Y.encodeStateAsUpdate(doc), 200_000 + seed);
  const unknown = unknownTypes(doc.getXmlFragment(DOCUMENT_FIELD)).map((type) => rememberBoth(type, doc, peer));
  expect(unknown.length).toBeGreaterThan(5);
  const session = editing(doc, { trailingParagraph: true });
  const peerBinding: DocumentBinding = bindDocument(peer.getXmlFragment(DOCUMENT_FIELD));
  cleanup.push(
    () => session.destroy(),
    () => peerBinding.destroy(),
  );
  const toPeer: Uint8Array[] = [];
  const toDoc: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "peer") toPeer.push(update);
  });
  peer.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "doc") toDoc.push(update);
  });
  const deliverToDoc = (count = toDoc.length) => {
    for (const update of toDoc.splice(0, count)) {
      Y.applyUpdate(doc, update, "peer");
      session.verify();
    }
  };
  const deliverToPeer = (count = toPeer.length) => {
    for (const update of toPeer.splice(0, count)) Y.applyUpdate(peer, update, "doc");
  };
  const counts = { applied: 0, refused: 0, peer: 0, remote: 0 };
  const tally = (edits: readonly Edit[], acks: readonly Acknowledgment[]) =>
    edits.forEach((edit, index) => {
      const ack = acks[index];
      const key = `${edit.type} ${ack.status === "applied" ? "applied" : ack.reason}`;
      byOutcome.set(key, (byOutcome.get(key) ?? 0) + 1);
    });

  const peerAction = () => {
    counts.peer++;
    const projection = peerBinding.project();
    const textLeaves = leaves(projection.blocks).filter((block) => block.kind === "text-block");
    const roll = rnd.next();
    if (roll < 0.5 && textLeaves.length) {
      const leaf = rnd.pick(textLeaves);
      if (leaf.kind !== "text-block") return;
      const visible = leaf.inline.map((part) => (part.kind === "text" ? part.text : "\uFFFC")).join("");
      const a = offsetIn(rnd, visible);
      const b = rnd.chance(0.5) ? a : offsetIn(rnd, visible);
      peerBinding.apply({ type: "replaceText", range: range(leaf.ref, Math.min(a, b), Math.max(a, b)), text: typed(rnd) }, projection.revision);
      return;
    }
    if (roll < 0.65 && textLeaves.length) {
      const leaf = rnd.pick(textLeaves);
      if (leaf.kind !== "text-block") return;
      peerBinding.apply(
        rnd.chance(0.5)
          ? { type: "splitBlock", block: leaf.ref, offset: rnd.chance(0.5) ? 0 : leaf.length }
          : { type: "backspaceAtBlockStart", block: leaf.ref },
        projection.revision,
      );
      return;
    }
    // Content from a newer web client: delivered at once so that nothing on this device edits it concurrently, then
    // remembered as content the run must keep.
    deliverToPeer();
    const fragment = peer.getXmlFragment(DOCUMENT_FIELD);
    if (roll < 0.8) {
      const block = new Y.XmlElement("futureBlock");
      const inner = new Y.XmlElement("paragraph");
      const text = new Y.XmlText();
      inner.insert(0, [text]);
      block.insert(0, [inner]);
      peer.transact(() => {
        fragment.insert(rnd.int(fragment.length + 1), [block]);
        text.insert(0, `peer block ${seed}`);
      });
      deliverToDoc();
      unknown.push(rememberBoth(block, doc, peer));
    } else if (roll < 0.9) {
      const candidates = texts(fragment).filter((text) => text.length > 1);
      if (!candidates.length) return;
      const text = rnd.pick(candidates);
      const from = rnd.int(text.length - 1);
      peer.transact(() => text.format(from, 1 + rnd.int(text.length - from - 1), { futureMark: { tint: "peer" } }));
      deliverToDoc();
      unknown.push(rememberBoth(text, doc, peer));
    } else {
      const candidates = paragraphs(fragment);
      if (!candidates.length) return;
      const paragraph = rnd.pick(candidates);
      peer.transact(() => paragraph.setAttribute("futureData", "peer"));
      deliverToDoc();
      unknown.push(rememberBoth(paragraph, doc, peer));
    }
  };

  let lastEdits: Edit[] = [];
  const localAction = () => {
    const blocks = session.replica.blocks;
    const edits = localEdits(rnd, blocks);
    lastEdits = edits;
    const before = Y.encodeStateAsUpdate(doc);
    const stale = rnd.chance(0.04);
    const acks: Acknowledgment[] = session.batch(edits, stale ? session.replica.revision - 1 : session.replica.revision);
    session.verify();
    expect(acks).toHaveLength(edits.length);
    tally(edits, acks);
    if (stale) expect(acks.every((ack) => ack.status === "refused" && ack.reason === "stale")).toBe(true);
    if (acks.every((ack) => ack.status === "refused")) {
      counts.refused++;
      // A refusal never writes.
      expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
      return;
    }
    counts.applied++;
    // Text lands exactly where the view put it.
    const target = edits[0].type === "insert" ? edits[0].at.block : "range" in edits[0] ? edits[0].range.from.block : undefined;
    const original = blocks.find((block) => block.ref === target);
    const textual = edits.filter((edit) => edit.type === "insert" || edit.type === "delete" || edit.type === "replace");
    const applied = acks.filter((ack) => ack.status === "applied").length;
    if (original && original.kind !== "card" && original.kind !== "divider" && applied === textual.length && textual.length) {
      const expected = predict(blockText(original), textual.slice(0, applied));
      const now = session.replica.blocks.find((block) => block.ref === target);
      if (expected !== undefined && now) expect(blockText(now)).toBe(expected);
    }
  };

  for (let step = 0; step < STEPS; step++) {
    const roll = rnd.next();
    const action = roll < 0.6 ? "local" : roll < 0.78 ? "peer" : roll < 0.9 ? "to device" : "to peer";
    try {
      if (action === "local") localAction();
      else if (action === "peer") peerAction();
      else if (action === "to device") deliverToDoc(1 + rnd.int(Math.max(1, toDoc.length)));
      else deliverToPeer(1 + rnd.int(Math.max(1, toPeer.length)));
      // Unknown content stays as stored after every step, not only at the end.
      for (const verify of unknown) verify();
    } catch (error) {
      throw new Error(
        `step ${step} (${action}${action === "local" ? ` ${JSON.stringify(lastEdits)}` : ""}): ${error instanceof Error ? error.message : String(error)}`,
        {
          cause: error,
        },
      );
    }
  }
  deliverToPeer();
  deliverToDoc();
  deliverToPeer();
  session.verify();
  counts.remote = session.deliveries.filter((delivery) => delivery.type === "remote").length;
  // Both peers hold the same Document, and every piece of content the input cannot edit is as it was stored.
  expect(doc.getXmlFragment(DOCUMENT_FIELD).toJSON()).toBe(peer.getXmlFragment(DOCUMENT_FIELD).toJSON());
  for (const verify of unknown) verify();
  return counts;
}

const seeds = Array.from({ length: SEEDS }, (_, index) => FIRST + index);

test(`random edits against a concurrent peer keep the display, the model and unknown content consistent (${SEEDS} seeds × ${STEPS} steps)`, () => {
  const totals = { applied: 0, refused: 0, peer: 0, remote: 0 };
  for (const seed of seeds) {
    try {
      const counts = run(seed);
      for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += counts[key];
    } catch (error) {
      throw new Error(`Seed ${seed}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    } finally {
      for (const release of cleanup.splice(0)) release();
    }
  }
  if (process.env.EDITOR_FUZZ_SEEDS) {
    console.log(`Random edit run: ${seeds.length} seeds × ${STEPS} steps`, totals);
    console.log(
      [...byOutcome]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, count]) => `${key}: ${count}`)
        .join("\n"),
    );
  }
  expect(totals.applied).toBeGreaterThan(0);
  expect(totals.refused).toBeGreaterThan(0);
}, 600_000);
