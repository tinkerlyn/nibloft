import * as Y from "yjs";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { bindDocument, DOCUMENT_FIELD, type Block as ModelBlock, type DocumentBinding } from "../../../src/reuse/document";
import { normalizeBlock } from "../../../src/document/edit/adapter";
import { createEditingContext, type EditingContext, type StepResult } from "../../../src/document/edit/context";
import { DocumentController } from "../../../src/document/edit/controller";
import { documentDescriber } from "../../../src/document/edit/describe";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import {
  blockText,
  hardBreak,
  isAtom,
  scalarBoundary,
  type Acknowledgment,
  type Block,
  type Edit,
  type Mark,
  type Selection,
  type TextBlockType,
} from "../../../src/document/input/protocol";
import { remember } from "../../runtime/documentFixtures";
import { bytes, canonicalState, contentDocument, decoded, describeOptions, editing, editorFamilies, freshDisplay, loadDocument, point, range } from "./helpers";
import { caretNow, expectedSpan, unitIds, ViewModel } from "./view";

/**
 * Seeded edit scripts against the real model and controller: two panes on one editing context, each with a stand-in
 * for the Swift view that rebases its caret and waiting requests through every patch as Swift does, interleaved with a
 * peer whose updates arrive late, out of step and sometimes out of order, as a collaborator's would. Odd seeds track
 * edits as a real Document does, and an observer on the device's document sometimes writes in the same cleanup as a
 * peer's update. The clock is injected, so undo steps group edits differently from run to run. `EDITOR_FUZZ_SEEDS`, `EDITOR_FUZZ_STEPS` and `EDITOR_FUZZ_FIRST_SEED` widen
 * the run; `EDITOR_UNDO_SEEDS`, `EDITOR_UNDO_STEPS` and `EDITOR_UNDO_FIRST_SEED` widen the local undo run.
 */
const SEEDS = Number(process.env.EDITOR_FUZZ_SEEDS ?? 24);
const STEPS = Number(process.env.EDITOR_FUZZ_STEPS ?? 120);
const FIRST = Number(process.env.EDITOR_FUZZ_FIRST_SEED ?? 1);
const UNDO_SEEDS = Number(process.env.EDITOR_UNDO_SEEDS ?? 300);
const UNDO_STEPS = Number(process.env.EDITOR_UNDO_STEPS ?? 60);
const UNDO_FIRST = Number(process.env.EDITOR_UNDO_FIRST_SEED ?? 1);
const REPORT = Boolean(process.env.EDITOR_FUZZ_SEEDS || process.env.EDITOR_UNDO_SEEDS);

/** The server refuses a single update larger than this. */
const SERVER_LIMIT = 128 * 1024;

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

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-08T12:00:00Z"));
});
afterAll(() => {
  vi.useRealTimers();
});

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

/** Time passes between actions: sometimes inside the undo manager's 500 ms capture window, sometimes not. */
function tick(rnd: Random) {
  vi.advanceTimersByTime(rnd.pick([0, 50, 200, 499, 501, 900, 2_000]));
}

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

/** A paste: a few lines, sometimes many, sometimes with hard breaks, sometimes one long line or one with many breaks. */
function pasted(rnd: Random) {
  const roll = rnd.next();
  if (roll < 0.15) return "w".repeat(200 + rnd.int(3_000));
  // Around the paste budget's limit for hard breaks in a short Document (about 90).
  if (roll > 0.96) return Array.from({ length: 50 + rnd.int(100) }, () => typed(rnd)).join(hardBreak);
  const count = roll < 0.6 ? 1 + rnd.int(4) : roll < 0.85 ? 5 + rnd.int(40) : 40 + rnd.int(100);
  const line = () => (rnd.chance(0.2) ? "" : rnd.chance(0.3) ? Array.from({ length: 1 + rnd.int(6) }, () => typed(rnd)).join(hardBreak) : typed(rnd));
  return Array.from({ length: count }, line).join(rnd.pick(["\n", "\r\n"]));
}

/** What the view would send for a single request: an edit computed from the display it holds, as UIKit would. */
function singleEdit(rnd: Random, blocks: readonly Block[]): Edit {
  const block = rnd.pick(blocks);
  const text = blockText(block);
  const at = offsetIn(rnd, text);
  const span = () => {
    const a = offsetIn(rnd, text);
    const b = offsetIn(rnd, text);
    return range(block.ref, Math.min(a, b), Math.max(a, b));
  };
  const roll = rnd.next();
  if (roll < 0.08) return { type: "replace", range: span(), text: rnd.chance(0.1) ? "" : typed(rnd) };
  if (roll < 0.14) return { type: "split", at: point(block.ref, at) };
  if (roll < 0.2) return { type: "joinBackward", at: point(block.ref, rnd.chance(0.85) ? 0 : at) };
  if (roll < 0.24) return { type: "joinForward", at: point(block.ref, rnd.chance(0.85) ? text.length : at) };
  if (roll < 0.32) return { type: "toggleMark", range: span(), mark: rnd.pick(marks) };
  if (roll < 0.35) return { type: "setLink", range: span(), href: rnd.pick(["example.com", "https://example.org/x", "javascript:alert(1)", null]) };
  if (roll < 0.42) return { type: rnd.pick(["indent", "outdent", "toggleTask"] as const), at: point(block.ref, at) };
  if (roll < 0.48) return { type: "setBlockType", at: point(block.ref, at), blockType: rnd.pick(blockTypes) };
  if (roll < 0.6) return { type: "paste", range: rnd.chance(0.7) ? range(block.ref, at) : span(), text: pasted(rnd) };
  if (roll < 0.64) return { type: "insertBlock", at: point(block.ref, at), blockType: rnd.pick(["divider", "quote"] as const) };
  if (roll < 0.67) return { type: "deleteBlock", block: rnd.pick(blocks.filter((item) => item.kind === "divider").concat(block)).ref };
  if (roll < 0.88) return { type: rnd.chance(0.6) ? "undo" : "redo" };
  if (roll < 0.94) return { type: "insert", at: point(block.ref, at), text: typed(rnd) };
  // Across blocks: the model refuses, and nothing may change.
  const other = rnd.pick(blocks);
  return { type: "delete", range: { from: point(block.ref, at), to: point(other.ref, offsetIn(rnd, blockText(other))) } };
}

/** A burst of typing at one place, sometimes ending with Enter: one batch, as Swift sends it. */
function burst(rnd: Random, blocks: readonly Block[]): Edit[] {
  const block = rnd.pick(blocks);
  const text = blockText(block);
  const at = offsetIn(rnd, text);
  if (rnd.chance(0.3)) {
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
  const edits: Edit[] = [];
  let offset = at;
  for (let count = 1 + rnd.int(9); count > 0; count--) {
    const value = rnd.chance(0.08) ? hardBreak : typed(rnd);
    edits.push({ type: "insert", at: point(block.ref, offset), text: value });
    offset += value.length;
  }
  if (rnd.chance(0.25)) edits.push({ type: "split", at: point(block.ref, offset) });
  return edits;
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

const future = (element: Y.XmlElement) => Object.keys(element.getAttributes()).some((key) => key.startsWith("future"));

/** Every element or text the input must not change. */
function unknownTypes(fragment: Y.XmlFragment) {
  const found: (Y.XmlElement | Y.XmlText)[] = [];
  const visit = (parent: Y.XmlFragment | Y.XmlElement) => {
    for (const child of parent.toArray()) {
      if (child instanceof Y.XmlElement) {
        if (!known.has(child.nodeName) || future(child)) found.push(child);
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
 * own items: the bytes and identities each held when the content arrived. The device's replica is read as it is at
 * each check, since a refused undo step or paste rebuilds it.
 */
function rememberBoth(type: Y.XmlElement | Y.XmlText, device: () => Y.Doc, peer: Y.Doc) {
  const inDevice = remember(twin(type, device()));
  const inPeer = remember(twin(type, peer));
  return () => {
    inDevice(device());
    inPeer(peer);
  };
}

function elements(parent: Y.XmlFragment | Y.XmlElement, names: ReadonlySet<string>, found: Y.XmlElement[] = []): Y.XmlElement[] {
  for (const child of parent.toArray()) {
    if (!(child instanceof Y.XmlElement) || !known.has(child.nodeName) || future(child)) continue;
    if (names.has(child.nodeName)) found.push(child);
    elements(child, names, found);
  }
  return found;
}

function texts(parent: Y.XmlFragment | Y.XmlElement, found: Y.XmlText[] = []): Y.XmlText[] {
  for (const child of parent.toArray()) {
    if (child instanceof Y.XmlText) {
      // Text that already holds an unknown mark is remembered: the peer leaves it alone.
      const delta = child.toDelta() as { attributes?: Record<string, unknown> }[];
      if (!delta.some((part) => Object.keys(part.attributes ?? {}).some((key) => key.startsWith("future")))) found.push(child);
    } else if (child instanceof Y.XmlElement && known.has(child.nodeName) && !future(child)) texts(child, found);
  }
  return found;
}

const cleanup: (() => void)[] = [];
const byOutcome = new Map<string, number>();
afterEach(() => {
  for (const release of cleanup.splice(0)) release();
});

type Totals = Record<
  | "applied"
  | "refused"
  | "peer"
  | "remote"
  | "retried"
  | "conflicts"
  | "diverged"
  | "caretChecks"
  | "bytesMax"
  | "outOfOrder"
  | "rebuilds"
  | "pendingRebuilds"
  | "observerWrites",
  number
>;
const zero = (): Totals => ({
  applied: 0,
  refused: 0,
  peer: 0,
  remote: 0,
  retried: 0,
  conflicts: 0,
  diverged: 0,
  caretChecks: 0,
  bytesMax: 0,
  outOfOrder: 0,
  rebuilds: 0,
  pendingRebuilds: 0,
  observerWrites: 0,
});

/** Edit tracking as a real Document has it, on the injected clock. */
const tracking = { user: { id: "ipad-user", name: "iPad" }, now: () => Date.now() };

/**
 * Two units of plain text written by one client, in one text: the newer first. Deleted in that order, they leave the
 * transaction's delete set unsorted until its own cleanup, which a binding reading it earlier must not trip over.
 */
function newerFirst(rnd: Random, candidates: readonly Y.XmlText[]) {
  for (let tries = 0; tries < 4 && candidates.length; tries++) {
    const text = rnd.pick(candidates);
    const units = new Map<number, { clock: number; index: number }[]>();
    let index = 0;
    for (let item = text._start; item; item = item.right) {
      if (item.deleted || !item.countable) continue;
      if (item.content instanceof Y.ContentString) {
        const value = item.content.str;
        for (let unit = 0; unit < value.length; unit++) {
          // Letters, digits and spaces with no combining mark after them: deleting one leaves valid text.
          if (/[A-Za-z0-9 ]/u.test(value[unit]) && (value.charCodeAt(unit + 1) || 0) < 0x300) {
            let list = units.get(item.id.client);
            if (!list) units.set(item.id.client, (list = []));
            list.push({ clock: item.id.clock + unit, index: index + unit });
          }
        }
      }
      index += item.length;
    }
    const lists = [...units.values()].filter((list) => list.length >= 2);
    if (!lists.length) continue;
    const list = rnd.pick(lists);
    const a = rnd.int(list.length);
    let b = rnd.int(list.length - 1);
    if (b >= a) b++;
    const [older, newer] = list[a].clock < list[b].clock ? [list[a], list[b]] : [list[b], list[a]];
    return { text, newer: newer.index, older: older.index > newer.index ? older.index - 1 : older.index };
  }
  return undefined;
}

/** A pane: a controller over the shared context and the Swift view stand-in it sends to. */
function pane(context: EditingContext, totals: Totals) {
  // The view exists only once the controller has a snapshot; nothing is sent before then.
  const views: ViewModel[] = [];
  const controller = new DocumentController(context, {
    describe: documentDescriber(() => context.doc, describeOptions),
    schedule: () => () => {},
    send(delivery) {
      if (delivery.type === "remote") totals.remote++;
      views[0]?.receive(delivery);
    },
  });
  const view = new ViewModel(controller.snapshot());
  views.push(view);
  return { controller, view };
}

function run(seed: number) {
  const rnd = random(seed);
  const totals = zero();
  const families = Object.values(editorFamilies);
  const initial = loadDocument(bytes(families[0]), 100_000 + seed);
  for (const update of families.slice(1)) Y.applyUpdate(initial, bytes(update));
  const peer = loadDocument(Y.encodeStateAsUpdate(initial), 200_000 + seed);
  const context = createEditingContext(initial.getXmlFragment(DOCUMENT_FIELD), { trailingParagraph: true, ...(seed % 2 ? { tracking } : {}) });
  const device = () => context.doc;
  const unknown = unknownTypes(device().getXmlFragment(DOCUMENT_FIELD)).map((type) => rememberBoth(type, device, peer));
  expect(unknown.length).toBeGreaterThan(5);
  const panes = [pane(context, totals), pane(context, totals)];
  const peerBinding: DocumentBinding = bindDocument(peer.getXmlFragment(DOCUMENT_FIELD));

  // Released updates only: what the journal and the server get. A stream replica takes them one by one at once.
  const toPeer: Uint8Array[] = [];
  const toDevice: Uint8Array[] = [];
  const stream = new Y.Doc();
  stream.getXmlFragment(DOCUMENT_FIELD);
  Y.applyUpdate(stream, context.encodeReleased());
  let released = 0;
  let stepUpdates: Uint8Array[] = [];
  const stopReleased = context.onUpdate((update, origin) => {
    released++;
    Y.applyUpdate(stream, update);
    if (origin !== "peer") {
      toPeer.push(update);
      stepUpdates.push(update);
    }
  });
  peer.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "device") toDevice.push(update);
  });
  // An observer that writes in the same cleanup as a peer's update, as another part of the app might: it deletes two
  // units of plain text, the newer first. Its writes leave the device like any other. It stays quiet while content the
  // peer has just made unknown arrives (`keep` below): a write made then, on an earlier update of the same delivery,
  // would be an edit concurrent with the peer's, which the check of unknown content rules out by design.
  let quiet = false;
  const observeWrites = (doc: Y.Doc) => {
    const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
    const observer = (_events: unknown, transaction: Y.Transaction) => {
      if (quiet || transaction.origin !== "peer" || !rnd.chance(0.35)) return;
      const pair = newerFirst(rnd, texts(fragment));
      if (!pair) return;
      totals.observerWrites++;
      doc.transact(() => {
        pair.text.delete(pair.newer, 1);
        pair.text.delete(pair.older, 1);
      }, "observer");
    };
    fragment.observeDeep(observer);
    return () => fragment.unobserveDeep(observer);
  };
  let stopObserver = observeWrites(device());
  const replaced: Y.Doc[] = [];
  const stopReplace = context.onReplace((previous) => {
    replaced.push(previous);
    totals.rebuilds++;
    if (previous.store.pendingStructs || previous.store.pendingDs) totals.pendingRebuilds++;
    stopObserver();
    stopObserver = observeWrites(device());
  });
  // Undo outcomes, to count the steps the guard refused. Some steps are made to diverge, so that the rebuild from the
  // document before the step runs among everything else here.
  const inner = context as unknown as { verify: (...args: unknown[]) => boolean };
  const verifyStep = inner.verify;
  const step = context.step.bind(context);
  let diverge = false;
  context.step = (direction): StepResult => {
    if (diverge || rnd.chance(0.2)) inner.verify = (...args) => (verifyStep.apply(context, args), false);
    diverge = false;
    try {
      const result = step(direction);
      if (result.status === "diverged") totals.diverged++;
      return result;
    } finally {
      inner.verify = verifyStep;
    }
  };
  // A refusal never writes, member by member: nothing released, the document's items as they were. The encoded state
  // holds every attribute item too, so a stamp that a refused edit wrote or lost shows here.
  for (const { controller } of panes) {
    const inner = controller as unknown as { execute(edit: Edit, sequence: number): Acknowledgment };
    const execute = inner.execute.bind(controller);
    inner.execute = (edit, sequence) => {
      const before = canonicalState(device());
      const count = released;
      const ack = execute(edit, sequence);
      if (ack.status === "refused") {
        expect(released).toBe(count);
        expect(canonicalState(device())).toEqual(before);
      }
      return ack;
    };
  }
  cleanup.push(
    () => stopReleased(),
    () => stopReplace(),
    () => stopObserver(),
    () => {
      for (const { controller } of panes) controller.destroy();
    },
    () => peerBinding.destroy(),
    () => {
      const current = context.doc;
      context.destroy();
      current.destroy();
      for (const doc of replaced) doc.destroy();
      stream.destroy();
      peer.destroy();
    },
  );

  /** Every pane shows the model; the live document equals its own encoded state, the stream and the released state. */
  const verify = () => {
    for (const { controller, view } of panes) {
      expect(view.revision).toBe(controller.revision);
      expect(view.blocks.map(normalizeBlock)).toEqual(freshDisplay(device(), context.binding).map(normalizeBlock));
      expect(controller.unplacedTextChanges).toBe(0);
    }
    const live = device().getXmlFragment(DOCUMENT_FIELD).toJSON();
    expect(decoded(Y.encodeStateAsUpdate(device()))).toBe(live);
    expect(stream.getXmlFragment(DOCUMENT_FIELD).toJSON()).toBe(live);
    expect(decoded(context.encodeReleased())).toBe(live);
  };

  // Carets follow their character: the oracle is the identity of the unit after the caret when it was placed, for as
  // long as that unit is there.
  const carets = new Map<ViewModel, { ids: string[]; offset: number }>();
  const placeCaret = (view: ViewModel, selection: Selection | undefined) => {
    view.caret = selection ?? null;
    view.caretTracked = false;
    carets.delete(view);
    if (!selection || selection.from.block !== selection.to.block || selection.from.offset !== selection.to.offset) return;
    const ids = unitIds(device(), selection.from.block);
    const block = view.blocks.find((item) => item.ref === selection.from.block);
    if (!ids || !block || isAtom(block) || ids.length !== blockText(block).length) return;
    carets.set(view, { ids, offset: selection.from.offset });
    view.caretTracked = true;
  };
  const checkCarets = () => {
    for (const { view } of panes) {
      const caret = view.caret;
      const placed = carets.get(view);
      if (!caret || !placed || !view.caretTracked) continue;
      const now = unitIds(device(), caret.from.block);
      if (!now) continue;
      const expected = caretNow(placed.ids, placed.offset, now);
      if (expected === undefined) {
        // The character after the caret is gone: from here on Swift's mapping alone decides where the caret goes.
        carets.delete(view);
        view.caretTracked = false;
        continue;
      }
      expect(caret.from.offset).toBe(expected);
      totals.caretChecks++;
    }
  };

  const applyToDevice = (update: Uint8Array) => {
    Y.applyUpdate(device(), update, "peer");
    verify();
    checkCarets();
  };
  const deliverToDevice = (count = toDevice.length) => {
    const all = count >= toDevice.length;
    // Sometimes the update after the next one arrives first. The device holds it as pending until the one it builds on
    // comes: later in this call, or steps later when only part of the queue arrives, with edits, refusals and rebuilds
    // in between.
    if (toDevice.length >= 2 && rnd.chance(0.4)) {
      totals.outOfOrder++;
      applyToDevice(toDevice.splice(1, 1)[0]);
      count--;
      // A rebuild while it waits must carry it over.
      if (device().store.pendingStructs && rnd.chance(0.3)) rebuildNow();
    }
    for (const update of toDevice.splice(0, all ? toDevice.length : count)) applyToDevice(update);
  };
  const deliverToPeer = (count = toPeer.length) => {
    for (const update of toPeer.splice(0, count)) Y.applyUpdate(peer, update, "device");
  };

  const tally = (edits: readonly Edit[], acks: readonly Acknowledgment[]) =>
    edits.forEach((edit, index) => {
      const ack = acks[index];
      const key = `${edit.type} ${ack.status === "applied" ? "applied" : ack.reason}`;
      byOutcome.set(key, (byOutcome.get(key) ?? 0) + 1);
    });

  let sequence = 0;
  type Pane = (typeof panes)[number];
  const send = (target: Pane, edits: readonly Edit[], revision = target.view.revision) =>
    target.controller.applyBatch({ revision, edits: edits.map((edit) => ({ sequence: ++sequence, edit })) });

  const peerAction = () => {
    totals.peer++;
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
    const keep = (type: Y.XmlElement | Y.XmlText) => {
      quiet = true;
      try {
        deliverToDevice();
      } finally {
        quiet = false;
      }
      unknown.push(rememberBoth(type, device, peer));
    };
    if (roll < 0.74) {
      const block = new Y.XmlElement("futureBlock");
      const inner = new Y.XmlElement("paragraph");
      const text = new Y.XmlText();
      inner.insert(0, [text]);
      block.insert(0, [inner]);
      peer.transact(() => {
        fragment.insert(rnd.int(fragment.length + 1), [block]);
        text.insert(0, `peer block ${seed}`);
      });
      keep(block);
    } else if (roll < 0.82) {
      const candidates = texts(fragment).filter((text) => text.length > 1);
      if (!candidates.length) return;
      const text = rnd.pick(candidates);
      const from = rnd.int(text.length - 1);
      peer.transact(() => text.format(from, 1 + rnd.int(text.length - from - 1), { futureMark: { tint: "peer" } }));
      keep(text);
    } else if (roll < 0.9) {
      // An unknown attribute on a paragraph, list, list item or quote.
      const candidates = elements(fragment, new Set(["paragraph", "bulletList", "orderedList", "taskList", "listItem", "taskItem", "blockquote"]));
      if (!candidates.length) return;
      const element = rnd.pick(candidates);
      peer.transact(() => element.setAttribute("futureData", "peer"));
      keep(element);
    } else {
      // An unknown child in a list, list item or quote.
      const candidates = elements(fragment, new Set(["bulletList", "orderedList", "taskList", "listItem", "taskItem", "blockquote"]));
      if (!candidates.length) return;
      const parent = rnd.pick(candidates);
      const child = new Y.XmlElement("futureNote");
      const text = new Y.XmlText();
      child.insert(0, [text]);
      peer.transact(() => {
        parent.insert(rnd.int(parent.length + 1), [child]);
        text.insert(0, "peer note");
      });
      keep(child);
    }
  };

  let lastEdits: Edit[] = [];

  /** One batch from a pane, checked: text lands where the view put it, also when Enter follows it. */
  const localAction = (target: Pane) => {
    const blocks = target.view.blocks;
    const edits = rnd.chance(0.3) ? burst(rnd, blocks) : [singleEdit(rnd, blocks)];
    lastEdits = edits;
    const before = canonicalState(device());
    const count = released;
    const stale = rnd.chance(0.04);
    const acks: Acknowledgment[] = send(target, edits, stale ? target.view.revision - 1 : target.view.revision);
    verify();
    expect(acks).toHaveLength(edits.length);
    tally(edits, acks);
    if (stale) expect(acks.every((ack) => ack.status === "refused" && ack.reason === "stale")).toBe(true);
    if (acks.every((ack) => ack.status === "refused")) {
      totals.refused++;
      expect(released).toBe(count);
      expect(canonicalState(device())).toEqual(before);
      return;
    }
    totals.applied++;
    const last = acks.at(-1)!;
    placeCaret(target.view, last.status === "applied" ? last.selection : undefined);
    const first = edits[0];
    const ref = first.type === "insert" ? first.at.block : "range" in first ? first.range.from.block : undefined;
    const original = blocks.find((block) => block.ref === ref);
    const final = edits.at(-1);
    const enter = final?.type === "split" ? final.at.offset : undefined;
    const textual = edits.filter((edit) => edit.type === "insert" || edit.type === "delete" || edit.type === "replace");
    if (!original || isAtom(original) || !textual.length || textual.length !== edits.length - (enter === undefined ? 0 : 1)) return;
    if (!acks.slice(0, textual.length).every((ack) => ack.status === "applied")) return;
    const expected = predict(blockText(original), textual);
    if (expected === undefined) return;
    const now = target.view.blocks;
    if (enter === undefined || acks.at(-1)?.status !== "applied") {
      const block = now.find((item) => item.ref === ref);
      if (block) expect(blockText(block)).toBe(expected);
      return;
    }
    // Enter after the text: the two halves sit at the block's place, whichever kept its ref.
    const at = now.findIndex((block) => block.ref === ref);
    const left = at >= 0 && blockText(now[at]) === expected.slice(0, enter) ? at : at - 1;
    expect(blockText(now[left])).toBe(expected.slice(0, enter));
    expect(blockText(now[left + 1])).toBe(expected.slice(enter));
  };

  type Captured = { request: { target: Selection; conflict: boolean }; ids: string[]; from: number; to: number; kind: string; text: string };

  /**
   * A request captured against the display, sometimes a second one queued behind it, and a collaborator's change
   * arriving before each is processed: the view rebases both through every patch and retries a stale one once, and the
   * target it sends must name the characters the person saw, compared by identity, as must the text it leaves.
   */
  const concurrentAction = (target: Pane) => {
    const { view } = target;
    const textBlocks = view.blocks.filter((block) => !isAtom(block) && !block.protected?.length);
    if (!textBlocks.length) return;
    const capture = (): Captured => {
      const block = rnd.pick(textBlocks);
      const text = blockText(block);
      const a = offsetIn(rnd, text);
      const b = rnd.chance(0.5) ? a : offsetIn(rnd, text);
      const kind = a === b ? rnd.pick(["insert", "insert", "split", "joinBackward"]) : rnd.pick(["replace", "delete"]);
      const [from, to] = kind === "joinBackward" ? [0, 0] : [Math.min(a, b), Math.max(a, b)];
      const ids = unitIds(device(), block.ref)!;
      expect(ids).toHaveLength(text.length);
      const request = { target: range(block.ref, from, to), conflict: false };
      view.waiting.push(request);
      return { request, ids, from, to, kind, text: typed(rnd) };
    };
    const editFor = ({ request: { target: selection }, kind, text }: Captured): Edit =>
      kind === "insert"
        ? { type: "insert", at: selection.from, text }
        : kind === "replace"
          ? { type: "replace", range: selection, text }
          : kind === "delete"
            ? { type: "delete", range: selection }
            : kind === "split"
              ? { type: "split", at: selection.from }
              : { type: "joinBackward", at: selection.from };
    const process = (captured: Captured, revision: number) => {
      const done = () => view.waiting.splice(view.waiting.indexOf(captured.request), 1);
      // A collaborator's change arrives before the batch is processed.
      if (rnd.chance(0.6)) {
        peerAction();
        deliverToDevice();
      }
      let attempt = revision;
      for (let round = 0; round < 2; round++) {
        if (captured.request.conflict) {
          totals.conflicts++;
          done();
          return;
        }
        const ref = captured.request.target.from.block;
        // Edit mode lets a target through only if its block survived with the same text, so the block is there.
        const now = unitIds(device(), ref)!;
        expect(now).toBeDefined();
        const expected = expectedSpan(captured.ids, captured.from, captured.to, now);
        // A range gets through only if its characters are all still there, in order, with nothing between them.
        expect(expected).not.toBeNull();
        expect({ from: captured.request.target.from.offset, to: captured.request.target.to.offset }).toEqual(expected);
        const shown = blockText(view.blocks.find((block) => block.ref === ref)!);
        const edit = editFor(captured);
        lastEdits = [edit];
        const acks = send(target, [edit], attempt);
        tally([edit], acks);
        const [ack] = acks;
        if (ack.status === "refused" && ack.reason === "stale" && round === 0 && attempt !== view.revision) {
          // The view saw the patch that made the batch stale; it retries once against the display.
          totals.retried++;
          attempt = view.revision;
          continue;
        }
        verify();
        done();
        if (ack.status !== "applied") return;
        placeCaret(view, ack.selection);
        if (edit.type === "insert" || edit.type === "replace" || edit.type === "delete") {
          // At the positions the characters' identity gave: the text before and after is as it was (the model may
          // write it again around an atom), and between them sits exactly the inserted text.
          const inserted = edit.type === "delete" ? "" : edit.text;
          const { from, to } = expected!;
          const result = blockText(view.blocks.find((item) => item.ref === ref)!);
          expect(result).toBe(shown.slice(0, from) + inserted + shown.slice(to));
        }
        return;
      }
    };
    const first = capture();
    const second = rnd.chance(0.5) ? capture() : undefined;
    process(first, view.revision);
    // The queued request goes out after the first one's reply, against the display that reply left.
    if (second) process(second, view.revision);
  };

  /**
   * An edit the controller would refuse after the model applied it, as a paste past the size limit is: the rebuild
   * from the released state runs among everything else here. Nothing leaves and every pane shows the Document as it was.
   */
  const refusedAttempt = () => {
    const projection = context.binding.project();
    const textLeaves = leaves(projection.blocks).filter(
      (block) => block.kind === "text-block" && !block.inline.some((part) => part.kind !== "text" || part.protected),
    );
    if (!textLeaves.length) return;
    const leaf = rnd.pick(textLeaves);
    if (leaf.kind !== "text-block") return;
    const before = canonicalState(device());
    const count = released;
    const offset = rnd.int(leaf.length + 1);
    const { kept } = context.attempt(
      () =>
        context.history.group(() => {
          context.binding.apply({ type: "replaceText", range: range(leaf.ref, offset), text: typed(rnd) }, projection.revision);
          return context.binding.apply({ type: "splitBlock", block: leaf.ref, offset }, context.binding.project().revision);
        }),
      () => false,
    );
    expect(kept).toBe(false);
    expect(released).toBe(count);
    expect(canonicalState(device())).toEqual(before);
    verify();
  };

  /** A rebuild now: from the released state, or from the document before an undo step made to diverge. */
  const rebuildNow = () => {
    if (rnd.chance(0.5)) return refusedAttempt();
    diverge = true;
    lastEdits = [{ type: "undo" }];
    send(rnd.chance(0.75) ? panes[0] : panes[1], lastEdits);
    diverge = false;
    verify();
  };

  for (let index = 0; index < STEPS; index++) {
    tick(rnd);
    const roll = rnd.next();
    const target = rnd.chance(0.75) ? panes[0] : panes[1];
    const action =
      roll < 0.45 ? "local" : roll < 0.58 ? "concurrent" : roll < 0.74 ? "peer" : roll < 0.86 ? "to device" : roll < 0.89 ? "refused attempt" : "to peer";
    stepUpdates = [];
    try {
      if (action === "local") localAction(target);
      else if (action === "concurrent") concurrentAction(target);
      else if (action === "peer") peerAction();
      else if (action === "to device") {
        deliverToDevice(1 + rnd.int(Math.max(1, toDevice.length)));
        // With a peer's update still pending, sometimes rebuild at once.
        if (device().store.pendingStructs && rnd.chance(0.6)) rebuildNow();
      } else if (action === "refused attempt") refusedAttempt();
      else deliverToPeer(1 + rnd.int(Math.max(1, toPeer.length)));
      // No step released more than the server takes in one update.
      const merged = stepUpdates.length ? Y.mergeUpdates(stepUpdates).length : 0;
      totals.bytesMax = Math.max(totals.bytesMax, merged);
      expect(merged).toBeLessThan(SERVER_LIMIT);
      checkCarets();
      // Unknown content stays as stored after every step, not only at the end.
      for (const verifyUnknown of unknown) verifyUnknown();
    } catch (error) {
      const shown = action === "local" || action === "concurrent" ? ` ${JSON.stringify(lastEdits)}` : "";
      throw new Error(`step ${index} (${action}${shown}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  deliverToPeer();
  deliverToDevice();
  deliverToPeer();
  verify();
  // Both peers hold the same Document, and every piece of content the input cannot edit is as it was stored.
  expect(device().getXmlFragment(DOCUMENT_FIELD).toJSON()).toBe(peer.getXmlFragment(DOCUMENT_FIELD).toJSON());
  for (const verifyUnknown of unknown) verifyUnknown();
  return totals;
}

function add(totals: Totals, counts: Totals) {
  for (const key of Object.keys(totals) as (keyof Totals)[]) totals[key] = key === "bytesMax" ? Math.max(totals[key], counts[key]) : totals[key] + counts[key];
}

const seeds = Array.from({ length: SEEDS }, (_, index) => FIRST + index);

test(`random edits from two panes against a concurrent peer keep every replica, the display and unknown content consistent (${SEEDS} seeds × ${STEPS} steps)`, () => {
  const totals = zero();
  for (const seed of seeds) {
    try {
      add(totals, run(seed));
    } catch (error) {
      throw new Error(`Seed ${seed}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    } finally {
      for (const release of cleanup.splice(0)) release();
    }
  }
  if (REPORT) {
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
  expect(totals.retried).toBeGreaterThan(0);
  expect(totals.caretChecks).toBeGreaterThan(0);
  // In any run of ten seeds or more: updates out of order, observer writes, and rebuilds, also while one is pending.
  if (seeds.length >= 10) {
    expect(totals.outOfOrder).toBeGreaterThan(0);
    expect(totals.observerWrites).toBeGreaterThan(0);
    expect(totals.rebuilds).toBeGreaterThan(0);
    expect(totals.pendingRebuilds).toBeGreaterThan(0);
  }
  // Pastes are refused as too large, over the budget or midway once their copies add up (in any run of ten seeds or more).
  if (seeds.length >= 10) expect(byOutcome.get("paste too-large")).toBeGreaterThan(0);
}, 600_000);

const { paragraph, node } = content;
const item = (...children: ContentNode[]) => node("listItem", {}, ...children);

/**
 * Local edits with undo and redo on a short numbered list, where Yjs's undo manager can restore items at different
 * places on different replicas (upstream issue 864): after every step the live document must equal its own encoded
 * state and a peer fed only what was released. The default run reaches steps the guard refuses: without the guard,
 * those steps are where it would fail.
 */
test(`local edits with undo and redo keep the live document equal to what it releases (${UNDO_SEEDS} seeds × ${UNDO_STEPS} steps)`, () => {
  let diverged = 0;
  let steps = 0;
  for (let seed = UNDO_FIRST; seed < UNDO_FIRST + UNDO_SEEDS; seed++) {
    const rnd = random(seed);
    const session = editing(
      contentDocument([
        node("orderedList", { start: 4, type: "I" }, item(paragraph(null, "four")), item(paragraph(null, "five")), item(paragraph(null, "six"))),
        paragraph(null, "after"),
      ]),
      { trailingParagraph: true, ...(seed % 2 ? { tracking } : {}) },
    );
    const peer = new Y.Doc();
    peer.getXmlFragment(DOCUMENT_FIELD);
    Y.applyUpdate(peer, session.context.encodeReleased());
    let released = 0;
    const stop = session.context.onUpdate((update) => {
      released++;
      Y.applyUpdate(peer, update);
    });
    const step = session.context.step.bind(session.context);
    session.context.step = (direction) => {
      const result = step(direction);
      if (result.status === "diverged") diverged++;
      return result;
    };
    const log: string[] = [];
    try {
      for (let index = 0; index < UNDO_STEPS; index++) {
        tick(rnd);
        const blocks = session.replica.blocks;
        const block = rnd.pick(blocks);
        const text = blockText(block);
        const at = offsetIn(rnd, text);
        const roll = rnd.next();
        const edit: Edit =
          roll < 0.15
            ? { type: "joinBackward", at: point(block.ref, 0) }
            : roll < 0.25
              ? { type: "split", at: point(block.ref, at) }
              : roll < 0.35
                ? { type: rnd.pick(["indent", "outdent"] as const), at: point(block.ref, at) }
                : roll < 0.45
                  ? { type: "insert", at: point(block.ref, at), text: rnd.pick(["x", "e", "iv"]) }
                  : roll < 0.52
                    ? { type: "delete", range: range(block.ref, Math.max(0, at - 1), at) }
                    : roll < 0.58
                      ? { type: "joinForward", at: point(block.ref, text.length) }
                      : roll < 0.62
                        ? { type: "setBlockType", at: point(block.ref, at), blockType: rnd.pick(["paragraph", "heading1", "bullet"] as const) }
                        : { type: rnd.next() < 0.6 ? "undo" : "redo" };
        const before = canonicalState(session.doc);
        const count = released;
        const ack = session.edit(edit);
        log.push(`${index}: ${JSON.stringify(edit)} -> ${ack.status === "applied" ? "applied" : ack.reason}`);
        if (ack.status === "refused") {
          // Nothing released and every item, attribute and deletion as it was, also after a rebuild.
          expect(released).toBe(count);
          expect(canonicalState(session.doc)).toEqual(before);
        }
        session.verify();
        const live = session.doc.getXmlFragment(DOCUMENT_FIELD).toJSON();
        expect(decoded(Y.encodeStateAsUpdate(session.doc))).toBe(live);
        expect(peer.getXmlFragment(DOCUMENT_FIELD).toJSON()).toBe(live);
        steps++;
      }
    } catch (error) {
      throw new Error(`Seed ${seed}\n${log.join("\n")}\n${error instanceof Error ? error.message : String(error)}`, { cause: error });
    } finally {
      stop();
      peer.destroy();
      session.destroy();
    }
  }
  if (REPORT) console.log(`Local undo run: ${UNDO_SEEDS} seeds × ${UNDO_STEPS} steps, ${steps} steps, ${diverged} undo steps refused as diverging`);
  if (UNDO_SEEDS >= 300) expect(diverged).toBeGreaterThan(0);
}, 600_000);
