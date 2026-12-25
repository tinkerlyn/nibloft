import * as Y from "yjs";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { bindDocument, DOCUMENT_FIELD, MoveTracker, type Block as ModelBlock, type DocumentBinding } from "../../../src/reuse/document";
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
  type BlockFormat,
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
  "callout",
  "details",
  "detailsSummary",
  "detailsContent",
  "codeBlock",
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
const formats: BlockFormat[] = ["paragraph", "heading1", "heading3", "bullet", "ordered", "task", "quote", "callout", "indent", "outdent"];
const blockTypes: TextBlockType[] = ["paragraph", "heading1", "heading2", "heading3", "bullet", "ordered", "task", "codeBlock"];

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
  if (roll > 0.93) return Array.from({ length: 50 + rnd.int(100) }, () => typed(rnd)).join(hardBreak);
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
  // Tab, Shift-Tab and Shift-Return in a code block; anywhere else they are refused.
  if (rnd.chance(block.kind === "codeBlock" ? 0.25 : 0.01)) {
    const type = rnd.pick(["indentCode", "indentCode", "outdentCode", "exitCode"] as const);
    return type === "exitCode" ? { type, at: point(block.ref, at) } : { type, range: rnd.chance(0.5) ? range(block.ref, at) : span() };
  }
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
  if (roll < 0.86) return { type: rnd.chance(0.6) ? "undo" : "redo" };
  if (roll < 0.87) return { type: "toggleCallout", at: point(block.ref, at) };
  if (roll < 0.88) return { type: "toggleDetails", at: point(block.ref, at) };
  if (roll < 0.9) return { type: "insert", at: point(block.ref, at), text: typed(rnd) };
  // From one block to another, mostly a near one and in the order of the page: deleted, typed or pasted over, or formatted.
  const start = blocks.indexOf(block);
  const other = rnd.chance(0.7) ? blocks[Math.min(blocks.length - 1, start + 1 + rnd.int(3))] : rnd.pick(blocks);
  const across: Selection = { from: point(block.ref, at), to: point(other.ref, offsetIn(rnd, blockText(other))) };
  const how = rnd.next();
  if (how < 0.2) return { type: "formatBlocks", range: across, format: rnd.pick(formats) };
  if (how < 0.4) return { type: "delete", range: across };
  if (how < 0.55) return { type: "replace", range: across, text: typed(rnd) };
  if (how < 0.75) return { type: "paste", range: across, text: pasted(rnd) };
  return how < 0.92 ? { type: "toggleMark", range: across, mark: rnd.pick(marks) } : { type: "setLink", range: across, href: rnd.pick(["example.com", null]) };
}

/** Move up or Move down, of the caret's line or of a few lines. */
function moveEdit(rnd: Random, blocks: readonly Block[]): Edit {
  const start = rnd.int(blocks.length);
  const end = rnd.chance(0.7) ? start : Math.min(blocks.length - 1, start + 1 + rnd.int(3));
  const place = (index: number) => point(blocks[index].ref, offsetIn(rnd, blockText(blocks[index])));
  const from = place(start);
  return { type: "moveBlock", range: { from, to: end === start ? from : place(end) }, direction: rnd.pick(["up", "down"] as const) };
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

/** The text a run of text edits leaves in one block, as the view predicts it before the reply. A title has a space for a line break. */
function predict(block: Block, edits: readonly Edit[]): string | undefined {
  let current = blockText(block);
  const put = (text: string) => (block.toggle ? text.replaceAll(hardBreak, " ") : text);
  for (const edit of edits) {
    if (edit.type === "insert") current = current.slice(0, edit.at.offset) + put(edit.text) + current.slice(edit.at.offset);
    else if (edit.type === "delete" || edit.type === "replace") {
      if (edit.range.from.block !== edit.range.to.block) return;
      current = current.slice(0, edit.range.from.offset) + (edit.type === "replace" ? put(edit.text) : "") + current.slice(edit.range.to.offset);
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
  let due: (() => void) | undefined;
  /** The toggles open in this pane. */
  const open = new Set<string>();
  const controller = new DocumentController(context, {
    openToggles: open,
    describe: documentDescriber(() => context.doc, describeOptions),
    schedule(run) {
      due = run;
      return () => (due = undefined);
    },
    send(delivery) {
      if (delivery.type === "remote") totals.remote++;
      views[0]?.receive(delivery);
    },
  });
  const view = new ViewModel(controller.snapshot());
  views.push(view);
  /** Runs the cards' refresh that is due, as a second without another would: a contents card follows the headings. */
  const refreshCards = () => {
    const run = due;
    due = undefined;
    run?.();
  };
  /** Taps the arrow of a toggle on display. */
  const disclose = (rnd: Random) => {
    const titles = view.blocks.filter((block) => block.toggle);
    if (!titles.length) return;
    const { ref, toggle } = rnd.pick(titles);
    controller.receive({ type: "disclose", block: ref, open: toggle === "closed" });
  };
  return { controller, view, refreshCards, disclose, open };
}

function run(seed: number, moves = false) {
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
    for (const { controller, view, refreshCards, open } of panes) {
      refreshCards();
      expect(view.revision).toBe(controller.revision);
      expect(view.blocks.map(normalizeBlock)).toEqual(freshDisplay(device(), context.binding, open).map(normalizeBlock));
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
      const across = "range" in edit && edit.range.from.block !== edit.range.to.block ? " over blocks" : "";
      const key = `${edit.type}${across} ${ack.status === "applied" ? "applied" : ack.reason}`;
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
      // An unknown attribute on a paragraph, code block, list, list item, quote or callout.
      const names = ["paragraph", "codeBlock", "bulletList", "orderedList", "taskList", "listItem", "taskItem", "blockquote", "callout"];
      const candidates = elements(fragment, new Set(names));
      if (!candidates.length) return;
      const element = rnd.pick(candidates);
      peer.transact(() => element.setAttribute("futureData", "peer"));
      keep(element);
    } else {
      // An unknown child in a list, list item, quote or callout.
      const candidates = elements(fragment, new Set(["bulletList", "orderedList", "taskList", "listItem", "taskItem", "blockquote", "callout"]));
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
    if (rnd.chance(0.15)) target.disclose(rnd);
    const blocks = target.view.blocks;
    const edits = moves && rnd.chance(0.3) ? [moveEdit(rnd, blocks)] : rnd.chance(0.3) ? burst(rnd, blocks) : [singleEdit(rnd, blocks)];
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
    const expected = predict(original, textual);
    if (expected === undefined) return;
    const now = target.view.blocks;
    if (enter === undefined || acks.at(-1)?.status !== "applied") {
      const block = now.find((item) => item.ref === ref);
      if (block) expect(blockText(block)).toBe(expected);
      return;
    }
    // Enter after the text: the two halves sit at the block's place, whichever kept its ref. In code they stay in one
    // block, a line below the other, unless Enter ended the code at its second empty line.
    const at = now.findIndex((block) => block.ref === ref);
    if (at >= 0 && now[at].kind === "codeBlock" && original.kind === "codeBlock") {
      const ended = enter === expected.length && /(?:^|\u2028)\u2028$/u.test(expected) && blockText(now[at]) === expected.slice(0, -2);
      if (!ended) expect(blockText(now[at])).toBe(`${expected.slice(0, enter)}\u2028${expected.slice(enter)}`);
      return;
    }
    // A title stays whole: Enter makes an empty line, the first in an open toggle or the one below a closed one.
    if (original.toggle) {
      expect([blockText(now[at]), blockText(now[at + 1])]).toEqual([expected, ""]);
      return;
    }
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
  // Edits over several blocks are made, and refused for a card or protected text in the range.
  if (seeds.length >= 10) {
    for (const type of ["delete", "replace", "paste", "toggleMark", "setLink", "formatBlocks"])
      expect(byOutcome.get(`${type} over blocks applied`)).toBeGreaterThan(0);
    for (const type of ["delete", "toggleMark", "formatBlocks"]) expect(byOutcome.get(`${type} over blocks protected`)).toBeGreaterThan(0);
    // A toggle is made and taken away, and a closed one in the range is in the way.
    expect(byOutcome.get("toggleDetails applied")).toBeGreaterThan(0);
    for (const type of ["delete", "replace", "toggleMark", "formatBlocks"]) expect(byOutcome.get(`${type} over blocks closed`)).toBeGreaterThan(0);
  }
}, 600_000);

test(`the same with Move up and Move down among the edits (${Math.ceil(SEEDS / 3)} seeds × ${STEPS} steps)`, () => {
  byOutcome.clear();
  for (const seed of seeds.slice(0, Math.ceil(SEEDS / 3))) {
    try {
      run(seed, true);
    } catch (error) {
      throw new Error(`Seed ${seed}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    } finally {
      for (const release of cleanup.splice(0)) release();
    }
  }
  const moved = [...byOutcome].filter(([key]) => key.startsWith("moveBlock"));
  if (REPORT) console.log(moved.map(([key, count]) => `${key}: ${count}`).join("\n"));
  if (SEEDS >= 20)
    expect(Object.fromEntries(moved)).toMatchObject({ "moveBlock applied": expect.any(Number), "moveBlock over blocks applied": expect.any(Number) });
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

const MOVE_SEEDS = Number(process.env.EDITOR_MOVES_SEEDS ?? 40);
const MOVE_STEPS = Number(process.env.EDITOR_MOVES_STEPS ?? 80);
const MOVE_FIRST = Number(process.env.EDITOR_MOVES_FIRST_SEED ?? 1);
const MOVE_REPORT = Boolean(process.env.EDITOR_MOVES_SEEDS);
/**
 * For comparison: `EDITOR_MOVES_TRACKER=0` runs the walk with no repair and no read before a send (what main loses),
 * `EDITOR_MOVES_TRACKER=reads` with the reads before a send but no repair (what the repairs change on the same path).
 */
const MOVE_TRACKED = process.env.EDITOR_MOVES_TRACKER !== "0";
const MOVE_REPAIRED = MOVE_TRACKED && process.env.EDITOR_MOVES_TRACKER !== "reads";
const SERVER = Symbol("server");

/**
 * A browser's structural edits, written as y-prosemirror writes them: a paragraph's text in its first text node (typing
 * into a paragraph with two writes the second into the first and deletes it), Backspace at a paragraph's start appends
 * its text to the paragraph before and deletes it, Enter keeps one half in place and writes the other into a new
 * paragraph, and drawing a paragraph with two text nodes merges them.
 */
function webWriter(doc: Y.Doc) {
  const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
  const paragraphs = () => fragment.toArray().filter((node): node is Y.XmlElement => node instanceof Y.XmlElement && node.nodeName === "paragraph");
  const textsOf = (element: Y.XmlElement) => element.toArray().filter((child): child is Y.XmlText => child instanceof Y.XmlText);
  const plain = (element: Y.XmlElement) =>
    textsOf(element)
      .map((text) => text.toString())
      .join("");
  /** The paragraph's text in its first text node, as y-prosemirror's rewrite leaves it. */
  const collapse = (element: Y.XmlElement): Y.XmlText => {
    const [first, ...rest] = textsOf(element);
    if (!first) {
      const text = new Y.XmlText();
      element.insert(element.length, [text]);
      return text;
    }
    for (const other of rest) first.insert(first.length, other.toString());
    for (const other of rest.reverse()) element.delete(element.toArray().indexOf(other), 1);
    return first;
  };
  return {
    paragraphs,
    plain,
    textsOf,
    type(element: Y.XmlElement, offset: number, token: string) {
      doc.transact(() => collapse(element).insert(offset, token));
    },
    join(index: number) {
      const list = paragraphs();
      const [before, after] = [list[index - 1], list[index]];
      doc.transact(() => {
        const text = collapse(before);
        text.insert(text.length, plain(after));
        fragment.delete(fragment.toArray().indexOf(after), 1);
      });
    },
    split(element: Y.XmlElement, offset: number, keepLeft: boolean) {
      doc.transact(() => {
        const text = collapse(element);
        const value = text.toString();
        const moved = keepLeft ? value.slice(offset) : value.slice(0, offset);
        if (keepLeft) text.delete(offset, value.length - offset);
        else text.delete(0, offset);
        const paragraph = new Y.XmlElement("paragraph");
        const copy = new Y.XmlText();
        paragraph.insert(0, [copy]);
        fragment.insert(fragment.toArray().indexOf(element) + (keepLeft ? 1 : 0), [paragraph]);
        copy.insert(0, moved);
      });
    },
    /** Deletes a whole paragraph. */
    remove(element: Y.XmlElement) {
      fragment.delete(fragment.toArray().indexOf(element), 1);
    },
    /** Deletes a stretch of a paragraph's text. */
    cut(element: Y.XmlElement, from: number, to: number) {
      doc.transact(() => collapse(element).delete(from, to - from));
    },
    /** Merges every paragraph's text nodes; returns whether any had two. */
    merge() {
      const doubled = paragraphs().filter((element) => textsOf(element).length > 1);
      if (doubled.length) doc.transact(() => doubled.forEach(collapse));
      return doubled.length > 0;
    },
  };
}

type MoveTotals = Record<
  | "ipadTyped"
  | "ipadEnter"
  | "ipadJoin"
  | "ipadUndo"
  | "ipadAttempts"
  | "webTyped"
  | "webJoin"
  | "webSplit"
  | "webMerge"
  | "twoNodeTyping"
  | "reads"
  | "readsBeforeSend"
  | "repairs"
  | "rebuilds"
  | "lost"
  | "duplicated"
  | "undoneOthers"
  | "emptyJoinedUnread"
  | "droppedOnArrival"
  | "collectedUnread"
  | "movedByBoth"
  | "repairDoubled"
  | "deleteWins"
  | "inRemovedParagraph"
  | "wentWithParagraph"
  | "webDeletes"
  | "restores"
  | "removedKept"
  | "keptUnseen"
  | "keptTwice"
  | "keptBack"
  | "hiddenCopies"
  | "ipadRemoved"
  | "restoredOverUnsent"
  | "restoredAndCopied"
  | "otherDoubled"
  | "otherLost"
  | "pageLost",
  number
>;
const moveZero = (): MoveTotals => ({
  ipadTyped: 0,
  ipadEnter: 0,
  ipadJoin: 0,
  ipadUndo: 0,
  ipadAttempts: 0,
  webTyped: 0,
  webJoin: 0,
  webSplit: 0,
  webMerge: 0,
  twoNodeTyping: 0,
  reads: 0,
  readsBeforeSend: 0,
  repairs: 0,
  rebuilds: 0,
  lost: 0,
  duplicated: 0,
  undoneOthers: 0,
  emptyJoinedUnread: 0,
  droppedOnArrival: 0,
  collectedUnread: 0,
  movedByBoth: 0,
  repairDoubled: 0,
  deleteWins: 0,
  inRemovedParagraph: 0,
  wentWithParagraph: 0,
  webDeletes: 0,
  restores: 0,
  removedKept: 0,
  keptUnseen: 0,
  keptTwice: 0,
  keptBack: 0,
  hiddenCopies: 0,
  ipadRemoved: 0,
  restoredOverUnsent: 0,
  restoredAndCopied: 0,
  otherDoubled: 0,
  otherLost: 0,
  pageLost: 0,
});

/** Text typed after a token in extended walks: stretches tokens share, repeated characters and spaces. */
const FILLERS = ["", "", " ", "  ", "abcd", "abcdabcd", "aaaa", " the ", "ab cd"];

/**
 * A history restore as the server writes it (`setProsemirrorJSON`): one transaction that deletes every top-level node
 * and writes the version's paragraphs as new ones.
 */
function restoreVersion(doc: Y.Doc, version: readonly string[]) {
  const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
  doc.transact(() => {
    fragment.delete(0, fragment.length);
    const texts = version.map(() => new Y.XmlText());
    fragment.insert(
      0,
      texts.map((text) => {
        const paragraph = new Y.XmlElement("paragraph");
        paragraph.insert(0, [text]);
        return paragraph;
      }),
    );
    texts.forEach((text, index) => version[index] && text.insert(0, version[index]));
  });
}

/**
 * One walk: an iPad edits through the real controller on an editing document that keeps deleted content, with its move
 * tracker, and reads the server before a send that holds an unsettled move, as the sender does; a browser types, joins,
 * splits and merges paragraphs; a server collects deleted content as the real one does and acknowledges each row it
 * stores, which the tracker hears as the session tells it. Every character typed is a token of its own. With `fresh`,
 * the browser reads the server before each edit and saves right after it, as a browser on a quick connection does: then
 * each token is on the server exactly once after every step and at the end, but for the losses `main` has too, each
 * counted under its name. Without it the browser edits on what it last read and saves later, so it edits concurrently
 * with the iPad's sent moves too, and Yjs loses or doubles text between two editors that move it (the README, "What
 * remains"): those runs check that every replica converges and count what was lost or doubled.
 *
 * With `extended`, the browser also deletes paragraphs and stretches of text, preferring those that hold the iPad's
 * text, the server restores an earlier version as a history restore does, and each token is typed with text that
 * tokens share (`FILLERS`): stretches of four characters and more, repeated characters and spaces. A token the browser
 * deleted or a restore removed never comes back through a repair, but for the iPad's own text the server had not
 * stored then.
 *
 * At the end, every token and all other text count. A token is lost (0) or doubled (2 or more); when no token is left
 * on the server at all, the seed fails as the whole page gone, with how many tokens went. A send of the iPad's rows
 * after which the server holds no token, having held some, is the whole page gone too: it is counted (`pageLost`) and
 * named in the seed's failure, and fails nothing by itself, since what went with it is counted token by token. Text
 * other than tokens (the fillers) has no identity, so it is checked against what its tokens allow: no character shows
 * more often than the fillers of the tokens typed hold it, each counted as often as its token shows, or once if its
 * token went (an Enter or a cut can leave a filler without its token). More is text doubled, which fails a fresh seed
 * like a doubled token (`otherDoubled`). Less than the fillers of the tokens shown hold, after what the browser and
 * restores deleted on purpose, is counted (`otherLost`) and fails nothing: an Enter can carry a filler away from its
 * token into a paragraph that then goes in one of `main`'s losses, which the walk names per token only.
 *
 * `removedKept` counts tokens the browser deleted or a restore removed that are on the server at the end, a restore
 * that brought them back aside. It fails no seed: the iPad's rows the server did not have when it deleted them (its own
 * typing, or a copy an Enter or a join made, which a settle the tracker is unsure of leaves) write them again, as on
 * `main`, where every such row does. That a repair never writes such a token again is checked after every read.
 *
 * A copy the tracker reports it left, since its text may be shown nowhere else (`MoveTracker.leftUnseen`), may show a
 * token once more than once, or bring one back: as many times more as it reported copies of it, and nowhere else. The
 * walk counts those copies (`keptUnseen`), the tokens doubled so at the end (`keptTwice`) and those of `removedKept`
 * (`keptBack`). What they are left for is checked too: a token the browser moved into a paragraph that was gone on the
 * server, which collected it there and shows it nowhere (`hiddenCopies`), is never deleted on the iPad by a repair.
 * With `removing`, the iPad also empties paragraphs and removes them, so that the browser meets such a paragraph often.
 */
function moveRun(seed: number, steps: number, fresh: boolean, extended = false, removing = false): MoveTotals {
  const rnd = random(seed);
  const totals = moveZero();
  let next = 0;
  const writers = new Map<string, "ipad" | "web" | "base">();
  const undone = new Set<string>();
  // The losses `main` has too, which the README names under "What remains":
  // - typing into a paragraph that was empty on the iPad, which the browser typed into and joined away before the iPad
  //   read either;
  const typedInto = new Map<string, string>();
  const emptyOnIpad = new Set<string>();
  const webTypedIntoEmpty = new Map<string, number>();
  const joinedUnread = new Set<string>();
  // - acknowledged typing dropped on arrival: the iPad's text the server dropped as it stored it, because it arrived
  //   inside a node another device had moved away. The tracker holds what the server acknowledged and never follows it;
  const droppedOnArrival = new Set<string>();
  // - text the browser moved with text the iPad never read in its first place (browser typing, or a browser copy moved
  //   again) before the iPad read: the server collected that text, so most of the browser's copy is text the iPad never
  //   had and it takes it for new text. What the paragraph held on the iPad, its own unsent typing too, goes with it;
  const webUnread = new Set<string>();
  const webCopied = new Set<string>();
  const movedUnread = new Set<string>();
  const movedUnreadFrom = new Set<string>();
  const collectedUnread = new Set<string>();
  // - text both moved before either saw the other's move: the iPad's copy lands in a node the browser removed and the
  //   browser's in one the iPad removed, or the browser moved it again. Nothing tells the iPad the browser's text is a
  //   copy, so it is lost at the read as on `main`. A repair removing it is no such loss.
  const ipadMovedUnsent = new Set<string>();
  const movedByBoth = new Set<string>();
  const lostToRepair = new Set<string>();
  // And what is no window but the rule that delete wins: the browser's typing in a paragraph the iPad removed while it
  // showed it empty (undoing Enter, for one).
  const removedEmpty = new Set<string>();
  // Tokens the browser deleted or a restore removed on the server, and those of them the iPad held in a row the server
  // did not have then (its own text it had not sent, or a copy it made since): those may come back, the others never.
  // The iPad's text in a paragraph the browser or a restore removed, gone at the read that brings the removal: delete
  // wins, as on `main`.
  const removedParagraphs = new Set<string>();
  const inRemovedParagraph = new Set<string>();
  // Browser typing the iPad never showed, in a paragraph whose every token the iPad showed is gone too: the iPad moved
  // that text into a paragraph the browser removed, so nothing is left to carry the typing. The tokens it showed there
  // last count: an Enter or a join moved others elsewhere before.
  const shownOnIpad = new Set<string>();
  const seenIn = new Map<string, Set<string>>();
  const removed = new Set<string>();
  const removedUnsent = new Set<string>();
  const removedEver = new Set<string>();
  const webRemovedUnsaved = new Set<string>();
  // Around a restore: the iPad's text the server did not have then, which a restore takes away as `main` does, and the
  // tokens it also held in a copy the server did not have, which come back twice as on `main`.
  const unsentAtRestore = new Set<string>();
  const copiedAtRestore = new Set<string>();
  const versions: string[][] = [];
  // Own copies the tracker left as their text may be shown nowhere else, by the character they show.
  const leftUnseen = new Map<string, Set<string>>();
  const mayShow = (char: string) => 1 + (leftUnseen.get(char)?.size ?? 0);
  // Tokens the browser wrote into nodes gone on the server, which it has shown nowhere since.
  const hiddenOnServer = new Set<string>();
  const token = (writer: "ipad" | "web" | "base") => {
    const char = String.fromCodePoint(0x4e00 + next++);
    writers.set(char, writer);
    return char;
  };
  // The filler typed after each token, and the other text deleted on purpose (the browser's deletions and restores).
  const fillers = new Map<string, string>();
  const deletedOther = new Map<string, number>();
  const typed = (char: string) => {
    const filler = extended ? rnd.pick(FILLERS) : "";
    fillers.set(char, filler);
    return char + filler;
  };
  const otherIn = (text: string) => [...text].filter((char) => !writers.has(char));
  const deletingOther = (text: string) => {
    for (const char of otherIn(text)) deletedOther.set(char, (deletedOther.get(char) ?? 0) + 1);
  };
  const tokensIn = (text: string) => [...text].filter((char) => writers.has(char));

  const server = new Y.Doc();
  server.clientID = 3_000_000 + seed;
  const serverFragment = server.getXmlFragment(DOCUMENT_FIELD);
  server.transact(() => {
    for (let index = 0; index < 3 + rnd.int(3); index++) {
      const paragraph = new Y.XmlElement("paragraph");
      const nodes = rnd.chance(0.25) ? 2 : 1;
      for (let node = 0; node < nodes; node++) {
        const text = new Y.XmlText();
        paragraph.insert(node, [text]);
        text.insert(0, Array.from({ length: 2 + rnd.int(4) }, () => typed(token("base"))).join(""));
      }
      serverFragment.insert(serverFragment.length, [paragraph]);
    }
  });

  const initial = new Y.Doc({ gc: false });
  initial.clientID = 1_000_000 + seed;
  initial.getXmlFragment(DOCUMENT_FIELD);
  Y.applyUpdate(initial, Y.encodeStateAsUpdate(server), SERVER);
  const tracker = new MoveTracker(initial);
  const context = createEditingContext(initial.getXmlFragment(DOCUMENT_FIELD), { trailingParagraph: true });
  const device = () => context.doc;
  const ipadPane = pane(context, zero());
  const replaced: Y.Doc[] = [];
  const stopReplace = context.onReplace((previous) => {
    replaced.push(previous);
    totals.rebuilds++;
    tracker.attach(context.doc);
  });
  // What the context wrote as it opened (a trailing paragraph) leaves with the first send.
  const unsent: Uint8Array[] = [Y.encodeStateAsUpdate(device(), Y.encodeStateVector(server))];
  const stopReleased = context.onUpdate((update, origin) => {
    if (origin !== SERVER) unsent.push(update);
  });
  let known = Y.snapshot(server);
  server.on("afterTransaction", () => {
    if (!hiddenOnServer.size) return;
    const stored = textOf(server);
    for (const char of hiddenOnServer) if (occurrences(stored, char)) hiddenOnServer.delete(char);
  });

  const browser = new Y.Doc();
  browser.clientID = 2_000_000 + seed;
  browser.getXmlFragment(DOCUMENT_FIELD);
  Y.applyUpdate(browser, Y.encodeStateAsUpdate(server), SERVER);
  const browserUnsent: Uint8Array[] = [];
  browser.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== SERVER) browserUnsent.push(update);
  });
  const web = webWriter(browser);

  cleanup.push(
    () => stopReleased(),
    () => stopReplace(),
    () => ipadPane.controller.destroy(),
    () => tracker.destroy(),
    () => {
      const current = context.doc;
      context.destroy();
      current.destroy();
      for (const doc of replaced) doc.destroy();
      browser.destroy();
      server.destroy();
    },
  );

  const textOf = (doc: Y.Doc) => doc.getXmlFragment(DOCUMENT_FIELD).toJSON();
  /** The paragraph that holds a character in a document, by its item's ID. */
  const paragraphOf = (doc: Y.Doc, char: string) => {
    for (const element of doc.getXmlFragment(DOCUMENT_FIELD).toArray()) {
      if (element instanceof Y.XmlElement && element.toString().includes(char) && element._item) return `${element._item.id.client}:${element._item.id.clock}`;
    }
    return undefined;
  };
  const occurrences = (text: string, char: string) => text.split(char).length - 1;
  /** Whether the iPad shows a token in a row the server does not have: its own unsent text, or a copy it made since. */
  const unsentOnIpad = (char: string) => {
    const sv = Y.encodeStateVector(server);
    const stored = Y.decodeStateVector(sv);
    for (const element of device().getXmlFragment(DOCUMENT_FIELD).toArray()) {
      if (!(element instanceof Y.XmlElement)) continue;
      for (const text of element.toArray()) {
        if (!(text instanceof Y.XmlText)) continue;
        for (let item = text._start; item; item = item.right) {
          if (item.deleted || !(item.content instanceof Y.ContentString)) continue;
          const at = item.content.str.indexOf(char);
          if (at >= 0 && item.id.clock + at >= (stored.get(item.id.client) ?? 0)) return true;
        }
      }
    }
    return false;
  };
  /** The ID of the live unit that shows each token in a document. */
  const holders = (doc: Y.Doc) => {
    const ids = new Map<string, string>();
    for (const element of doc.getXmlFragment(DOCUMENT_FIELD).toArray()) {
      if (!(element instanceof Y.XmlElement)) continue;
      for (const text of element.toArray()) {
        if (!(text instanceof Y.XmlText)) continue;
        for (let item = text._start; item; item = item.right) {
          if (item.deleted || !(item.content instanceof Y.ContentString)) continue;
          const { client, clock } = item.id;
          [...item.content.str].forEach((char, offset) => writers.has(char) && ids.set(char, `${client}:${clock + offset}`));
        }
      }
    }
    return ids;
  };
  /** Records what each paragraph of the iPad holds, before a read or an edit changes it. */
  const noteShown = (paragraphOfEach: ReadonlyMap<string, string | undefined>) => {
    const showing = new Map<string, Set<string>>();
    for (const [char, key] of paragraphOfEach) {
      if (!key) continue;
      shownOnIpad.add(char);
      if (!showing.has(key)) showing.set(key, new Set());
      showing.get(key)!.add(char);
    }
    for (const [key, chars] of showing) seenIn.set(key, chars);
  };
  /** Records the tokens an iPad edit copied elsewhere, and those the browser had moved too since the iPad's last read. */
  const ipadMoves = (edit: () => void) => {
    noteShown(new Map([...writers.keys()].map((char) => [char, paragraphOf(device(), char)])));
    const before = holders(device());
    try {
      edit();
    } finally {
      for (const [char, id] of holders(device())) {
        if (!before.has(char) || before.get(char) === id) continue;
        ipadMovedUnsent.add(char);
        if (webCopied.has(char)) movedByBoth.add(char);
      }
    }
  };
  /**
   * Records the copies the tracker reports it left, by what they show: `fillers` as the text other than tokens.
   * Returns those not reported before.
   */
  const noteLeftUnseen = () => {
    const added: Y.ID[] = [];
    for (const [client, structs] of device().store.clients)
      for (const item of structs) {
        if (!(item instanceof Y.Item) || !(item.content instanceof Y.ContentString)) continue;
        [...item.content.str].forEach((char, offset) => {
          const id = Y.createID(client, item.id.clock + offset);
          if (!tracker.leftUnseen(id)) return;
          if (!leftUnseen.has(char)) leftUnseen.set(char, new Set());
          const copies = leftUnseen.get(char)!;
          if (!copies.has(`${id.client}:${id.clock}`)) added.push(id);
          copies.add(`${id.client}:${id.clock}`);
        });
      }
    return added;
  };
  /** What a unit was copied from, and that from, as the tracker knows it. */
  const sourcesOf = (id: Y.ID) => {
    const sources: Y.ID[] = [];
    for (let source = tracker.copiedFrom(id); source && sources.length < 64; source = tracker.copiedFrom(source)) sources.push(source);
    return sources;
  };
  /** The live copies of a token on the iPad that the tracker left, or that own moves made of one it left. */
  const leftOrOfLeft = (char: string) => {
    let found = 0;
    for (const [client, structs] of device().store.clients)
      for (const item of structs) {
        if (!(item instanceof Y.Item) || item.deleted || !(item.content instanceof Y.ContentString)) continue;
        for (let offset = item.content.str.indexOf(char); offset >= 0; offset = item.content.str.indexOf(char, offset + 1)) {
          const id = Y.createID(client, item.id.clock + offset);
          if ([id, ...sourcesOf(id)].some((copy) => tracker.leftUnseen(copy))) found++;
        }
      }
    return found;
  };
  const everTwice = new Set<string>();
  /** The first time a token shows more than once, copies the tracker left account for each time but one. */
  const noteTwice = (char: string, count: number, where: string) => {
    if (count < 2 || everTwice.has(char)) return;
    everTwice.add(char);
    if (fresh && !copiedAtRestore.has(char))
      expect(count, `${char} (${writers.get(char)}) shown more than once ${where} with no copy left that accounts for it`).toBeLessThanOrEqual(
        1 + leftOrOfLeft(char),
      );
  };
  /** Whether a read since `vector` brought a unit that arrived collected. */
  const broughtCollected = (vector: Map<number, number>) =>
    [...device().store.clients].some(([client, structs]) =>
      structs.some((struct) => struct instanceof Y.GC && struct.id.clock + struct.length > (vector.get(client) ?? 0)),
    );
  /** Each paragraph's text on the server, as a version the history keeps. */
  const versionOf = (doc: Y.Doc) =>
    doc
      .getXmlFragment(DOCUMENT_FIELD)
      .toArray()
      .flatMap((element) => (element instanceof Y.XmlElement && element.nodeName === "paragraph" ? [web.plain(element)] : []));
  const verifyPane = () => {
    const { controller, view } = ipadPane;
    expect(view.revision).toBe(controller.revision);
    expect(view.blocks.map(normalizeBlock)).toEqual(freshDisplay(device(), context.binding).map(normalizeBlock));
    expect(controller.unplacedTextChanges).toBe(0);
  };

  /** The iPad reads the server, stores what it knows the server holds and repairs against it, as the session does. */
  const ipadRead = () => {
    totals.reads++;
    const shownBeforeRead = textOf(device());
    const knownBefore = known;
    const heldBeforeRead = Y.decodeStateVector(Y.encodeStateVector(device()));
    const paragraphBefore = new Map([...writers.keys()].map((char) => [char, paragraphOf(device(), char)]));
    noteShown(paragraphBefore);
    const removedHeld = [...removed].filter((char) => !removedUnsent.has(char) && !unsentOnIpad(char));
    // What the server holds, as the session notes it before applying a read; the repair notes its deletions after.
    tracker.serverHolds(Y.snapshot(server).sv);
    Y.applyUpdate(device(), Y.encodeStateAsUpdate(server, Y.encodeStateVector(device())), SERVER);
    known = Y.snapshot(server);
    const shownBefore = textOf(device());
    const before = unsent.length;
    if (MOVE_REPAIRED) tracker.repair(known);
    if (unsent.length > before) totals.repairs++;
    const shownAfter = textOf(device());
    for (const char of writers.keys()) if (occurrences(shownBefore, char) && !occurrences(shownAfter, char)) lostToRepair.add(char);
    for (const char of writers.keys()) if (occurrences(shownAfter, char)) lostToRepair.delete(char);
    // The browser's copy is hidden on the server: the iPad's stays.
    for (const char of hiddenOnServer) {
      if (!occurrences(shownBefore, char)) continue;
      totals.hiddenCopies++;
      if (MOVE_REPAIRED)
        expect(
          occurrences(shownAfter, char),
          `${char} (${writers.get(char)}), which the browser moved where the server shows nothing, after a repair`,
        ).toBeGreaterThan(0);
    }
    const newlyLeft = noteLeftUnseen();
    // Where nothing arrived collected, no text the read says moved is hidden, and no copy of it is left.
    if (!broughtCollected(heldBeforeRead)) {
      const left = newlyLeft.filter((id) => !sourcesOf(id).some((source) => Y.isDeleted(knownBefore.ds, source)));
      expect(left.length, "copies left at a read that brought nothing collected").toBe(0);
    }
    for (const char of writers.keys()) noteTwice(char, occurrences(shownAfter, char), "after a repair");
    // A repair never shows a token twice that the read showed once or not at all, but beside a copy the tracker left.
    for (const char of writers.keys()) {
      if (occurrences(shownAfter, char) < 2 || occurrences(shownAfter, char) <= occurrences(shownBefore, char)) continue;
      totals.repairDoubled++;
      if (fresh)
        expect(occurrences(shownAfter, char), `${char} (${writers.get(char)}) shown twice after a repair`).toBeLessThanOrEqual(
          Math.max(occurrences(shownBefore, char), mayShow(char)),
        );
    }
    // What another device deleted stays deleted: a repair writes none of it again.
    for (const char of removedHeld)
      expect(
        occurrences(shownAfter, char) > occurrences(shownBefore, char),
        `${char} (${writers.get(char)}), removed on the server, written again by a repair`,
      ).toBe(false);
    for (const char of writers.keys()) {
      if (!occurrences(shownBeforeRead, char) || occurrences(shownAfter, char) || lostToRepair.has(char)) continue;
      if (movedUnread.has(char) || movedUnreadFrom.has(paragraphBefore.get(char) ?? "")) collectedUnread.add(char);
      if (removedParagraphs.has(paragraphBefore.get(char) ?? "")) inRemovedParagraph.add(char);
    }
    webUnread.clear();
    webCopied.clear();
    movedUnread.clear();
    movedUnreadFrom.clear();
    removed.clear();
    removedUnsent.clear();
    verifyPane();
  };
  /** The sender: a read first when an own move is not known to be on the server, then every row. */
  const ipadSend = () => {
    if (MOVE_TRACKED && tracker.unsettled(known)) {
      totals.readsBeforeSend++;
      ipadRead();
    }
    const shown = textOf(device());
    // The server acknowledges each row as it stores it, and the session tells the tracker (`readAcknowledged`).
    for (const update of unsent.splice(0)) {
      Y.applyUpdate(server, update);
      tracker.acknowledged(update);
    }
    ipadMovedUnsent.clear();
    const stored = textOf(server);
    for (const char of writers.keys()) if (occurrences(shown, char) && !occurrences(stored, char)) droppedOnArrival.add(char);
  };
  /** Records tokens deleted on the server: a repair must not write them again, but for the iPad's unsent ones. */
  const removedOnServer = (chars: Iterable<string>) => {
    for (const char of chars) {
      removed.add(char);
      removedEver.add(char);
      if (unsentOnIpad(char)) removedUnsent.add(char);
    }
  };
  const browserSave = () => {
    const updates = browserUnsent.splice(0);
    for (const update of updates) Y.applyUpdate(server, update);
    const stored = textOf(server);
    // What the browser wrote and shows, while the server collected those very units with the node they were written in.
    for (const update of updates)
      for (const struct of Y.decodeUpdate(update).structs) {
        if (!(struct instanceof Y.Item) || !(struct.content instanceof Y.ContentString)) continue;
        [...struct.content.str].forEach((char, offset) => {
          if (!writers.has(char) || occurrences(stored, char)) return;
          const id = Y.createID(struct.id.client, struct.id.clock + offset);
          const drawn = Y.getItem(browser.store, id);
          if (drawn instanceof Y.Item && !drawn.deleted && Y.getItem(server.store, id) instanceof Y.GC) hiddenOnServer.add(char);
        });
      }
    removedOnServer([...webRemovedUnsaved].filter((char) => !occurrences(stored, char)));
    webRemovedUnsaved.clear();
  };
  /** Browser text moved before the iPad read it, or moved again: the server collects the first copy. */
  const moving = (text: string, from: Y.XmlElement) => {
    const chars = tokensIn(text);
    if (chars.some((char) => webUnread.has(char) || webCopied.has(char))) {
      for (const char of chars) movedUnread.add(char);
      if (from._item) movedUnreadFrom.add(`${from._item.id.client}:${from._item.id.clock}`);
    }
    for (const char of chars) {
      webCopied.add(char);
      if (ipadMovedUnsent.has(char)) movedByBoth.add(char);
    }
  };
  // A browser that reads before each edit saves what drawing merged at once, as one on a quick connection does.
  const browserPull = (merge: boolean) => {
    Y.applyUpdate(browser, Y.encodeStateAsUpdate(server, Y.encodeStateVector(browser)), SERVER);
    if (merge) for (const element of web.paragraphs()) for (const text of web.textsOf(element).slice(1)) moving(text.toString(), element);
    if (merge && web.merge()) totals.webMerge++;
    if (fresh) browserSave();
  };

  let sequence = 0;
  const send = (edits: readonly Edit[]) =>
    ipadPane.controller.applyBatch({ revision: ipadPane.view.revision, edits: edits.map((edit) => ({ sequence: ++sequence, edit })) });
  const ipadBlocks = () => ipadPane.view.blocks.filter((block) => !isAtom(block));

  /** Live paragraphs of the iPad's document that hold no text, by item ID. */
  const emptyParagraphs = () =>
    new Set(
      device()
        .getXmlFragment(DOCUMENT_FIELD)
        .toArray()
        .flatMap((element) =>
          element instanceof Y.XmlElement && element._item && !element.toString().replace(/<[^>]*>/g, "").length
            ? [`${element._item.id.client}:${element._item.id.clock}`]
            : [],
        ),
    );
  const live = (key: string) => {
    const [client, clock] = key.split(":").map(Number);
    const structs = device().store.clients.get(client) ?? [];
    const item = structs.find((struct) => struct.id.clock <= clock && clock < struct.id.clock + struct.length);
    return item instanceof Y.Item && !item.deleted;
  };
  const ipadAction = () => {
    const empty = emptyParagraphs();
    try {
      ipadMoves(ipadEdit);
    } finally {
      for (const key of empty) if (!live(key)) removedEmpty.add(key);
    }
  };
  const ipadEdit = () => {
    const blocks = ipadBlocks();
    if (!blocks.length) return;
    if (removing && blocks.length > 2 && rnd.chance(0.15)) {
      // Select a paragraph's text, delete it, and Backspace: what went is missing at the end on purpose.
      const block = blocks[1 + rnd.int(blocks.length - 1)];
      const before = textOf(device());
      const text = blockText(block);
      const { length } = text;
      if (length) send([{ type: "delete", range: { from: point(block.ref, 0), to: point(block.ref, length) } }]);
      const [ack] = send([{ type: "joinBackward", at: point(block.ref, 0) }]);
      if (ack.status === "applied") totals.ipadRemoved++;
      const after = textOf(device());
      for (const char of writers.keys()) if (occurrences(before, char) && !occurrences(after, char)) undone.add(char);
      deletingOther(text);
      verifyPane();
      return;
    }
    const roll = rnd.next();
    if (roll < 0.5) {
      const block = rnd.pick(blocks);
      const char = token("ipad");
      const [ack] = send([{ type: "insert", at: point(block.ref, rnd.int(blockText(block).length + 1)), text: typed(char) }]);
      if (ack.status === "applied") totals.ipadTyped++;
      const paragraph = paragraphOf(device(), char);
      if (ack.status === "applied" && paragraph) {
        typedInto.set(char, paragraph);
        if (!blockText(block).length) emptyOnIpad.add(paragraph);
      }
    } else if (roll < 0.7) {
      const block = rnd.pick(blocks);
      const [ack] = send([{ type: "split", at: point(block.ref, rnd.int(blockText(block).length + 1)) }]);
      if (ack.status === "applied") totals.ipadEnter++;
    } else if (roll < 0.88) {
      // Backspace at the start of a paragraph after another, both holding text: a join, not the deletion of an empty one.
      const pairs = blocks.flatMap((block, index) => (index > 0 && blockText(block).length && blockText(blocks[index - 1]).length ? [block] : []));
      if (!pairs.length) return;
      const [ack] = send([{ type: "joinBackward", at: point(rnd.pick(pairs).ref, 0) }]);
      if (ack.status === "applied") totals.ipadJoin++;
    } else if (roll < 0.95) {
      // Undo and redo take text away and bring it back on purpose: what they take away may be missing at the end.
      const before = textOf(device());
      const [ack] = send([{ type: rnd.chance(0.7) ? "undo" : "redo" }]);
      if (ack.status === "applied") totals.ipadUndo++;
      const after = textOf(device());
      for (const [char, writer] of writers) {
        const [was, is] = [occurrences(before, char) > 0, occurrences(after, char) > 0];
        if (was && !is) {
          undone.add(char);
          if (writer !== "ipad") totals.undoneOthers++;
        } else if (!was && is) undone.delete(char);
      }
    } else {
      // An edit the controller refuses after the model applied it: the editing document is rebuilt without it.
      const projection = context.binding.project();
      const textLeaves = leaves(projection.blocks).filter((block) => block.kind === "text-block");
      if (!textLeaves.length) return;
      const leaf = rnd.pick(textLeaves);
      if (leaf.kind !== "text-block") return;
      const offset = rnd.int(leaf.length + 1);
      totals.ipadAttempts++;
      const { kept } = context.attempt(
        () =>
          context.history.group(() => {
            context.binding.apply({ type: "replaceText", range: range(leaf.ref, offset), text: "\u00b6" }, projection.revision);
            return context.binding.apply({ type: "splitBlock", block: leaf.ref, offset }, context.binding.project().revision);
          }),
        () => false,
      );
      expect(kept).toBe(false);
    }
    verifyPane();
  };

  /** Paragraphs that hold the iPad's text, or any when none does. */
  const preferIpad = (paragraphs: Y.XmlElement[]) => {
    const own = paragraphs.filter((element) => tokensIn(web.plain(element)).some((char) => writers.get(char) === "ipad"));
    return own.length && rnd.chance(0.7) ? own : paragraphs;
  };
  const webExtended = (paragraphs: Y.XmlElement[]) => {
    const roll = rnd.next();
    if (roll < 0.4) {
      const candidates = preferIpad(paragraphs.filter((element) => web.plain(element).length));
      if (!candidates.length || paragraphs.length < 2) return;
      const element = rnd.pick(candidates);
      for (const char of tokensIn(web.plain(element))) webRemovedUnsaved.add(char);
      if (element._item) removedParagraphs.add(`${element._item.id.client}:${element._item.id.clock}`);
      deletingOther(web.plain(element));
      web.remove(element);
      totals.webDeletes++;
    } else if (roll < 0.8) {
      const candidates = preferIpad(paragraphs.filter((element) => web.plain(element).length > 1));
      if (!candidates.length) return;
      const element = rnd.pick(candidates);
      const value = web.plain(element);
      const from = rnd.int(value.length - 1);
      const to = from + 1 + rnd.int(value.length - from);
      for (const char of tokensIn(value.slice(from, to))) webRemovedUnsaved.add(char);
      deletingOther(value.slice(from, to));
      web.cut(element, from, to);
      totals.webDeletes++;
    } else {
      // A history restore, written by the server: every top-level node goes, the version's paragraphs come back new.
      if (versions.length < 2) return;
      const version = versions[rnd.int(versions.length - 1)];
      const restoredText = version.join("");
      const before = textOf(server);
      for (const char of writers.keys()) {
        if (!unsentOnIpad(char)) continue;
        unsentAtRestore.add(char);
        if (occurrences(restoredText, char)) copiedAtRestore.add(char);
      }
      for (const element of server.getXmlFragment(DOCUMENT_FIELD).toArray())
        if (element instanceof Y.XmlElement && element._item) removedParagraphs.add(`${element._item.id.client}:${element._item.id.clock}`);
      deletingOther(versionOf(server).join(""));
      restoreVersion(server, version);
      const after = textOf(server);
      removedOnServer([...writers.keys()].filter((char) => occurrences(before, char) && !occurrences(after, char)));
      // What the restore brings back is the server's again: the iPad may show and keep it.
      for (const char of writers.keys()) {
        if (occurrences(before, char) || !occurrences(after, char)) continue;
        removed.delete(char);
        removedEver.delete(char);
      }
      totals.restores++;
    }
  };

  const webAction = () => {
    if (fresh) browserPull(rnd.chance(0.5));
    const paragraphs = web.paragraphs();
    if (extended && rnd.chance(0.25)) {
      webExtended(paragraphs);
      if (fresh) browserSave();
      return;
    }
    const roll = rnd.next();
    if (roll < 0.5 && paragraphs.length) {
      const element = rnd.pick(paragraphs);
      if (web.textsOf(element).length > 1) totals.twoNodeTyping++;
      const key = element._item ? `${element._item.id.client}:${element._item.id.clock}` : "";
      if (!web.plain(element).length) webTypedIntoEmpty.set(key, totals.reads);
      const char = token("web");
      typedInto.set(char, key);
      web.type(element, rnd.int(web.plain(element).length + 1), typed(char));
      webUnread.add(char);
      totals.webTyped++;
    } else if (roll < 0.75) {
      const joinable = paragraphs.flatMap((element, index) =>
        index > 0 && web.plain(element).length && web.plain(paragraphs[index - 1]).length ? [index] : [],
      );
      if (!joinable.length) return;
      const index = rnd.pick(joinable);
      const joined = paragraphs[index]._item;
      const key = joined ? `${joined.id.client}:${joined.id.clock}` : "";
      if (webTypedIntoEmpty.get(key) === totals.reads) joinedUnread.add(key);
      moving(web.plain(paragraphs[index]), paragraphs[index]);
      web.join(index);
      totals.webJoin++;
    } else {
      const splittable = paragraphs.filter((element) => web.plain(element).length > 1);
      if (!splittable.length) return;
      const element = rnd.pick(splittable);
      const [at, keepLeft] = [1 + rnd.int(web.plain(element).length - 1), rnd.chance(0.5)];
      moving(keepLeft ? web.plain(element).slice(at) : web.plain(element).slice(0, at), element);
      web.split(element, at, keepLeft);
      totals.webSplit++;
    }
    if (fresh) browserSave();
  };

  // Sends of the iPad's rows after which the server held no token, having held some before: the whole page went. (The
  // browser deleting the last of the text on purpose is no such loss.)
  const pageGone: string[] = [];
  const anyToken = (doc: Y.Doc) => {
    const text = textOf(doc);
    return [...writers.keys()].some((char) => occurrences(text, char) > 0);
  };
  for (let index = 0; index < steps; index++) {
    tick(rnd);
    const roll = rnd.next();
    const action = roll < 0.35 ? "ipad" : roll < 0.6 ? "web" : roll < 0.75 ? "ipad send" : roll < 0.85 ? "ipad read" : roll < 0.93 ? "web pull" : "web save";
    const heldTokens = action === "ipad send" && anyToken(server);
    try {
      if (action === "ipad") ipadAction();
      else if (action === "web") webAction();
      else if (action === "ipad send") ipadSend();
      else if (action === "ipad read") ipadRead();
      else if (action === "web pull") browserPull(rnd.chance(0.5));
      else if (!fresh) browserSave();
      if (fresh) {
        const text = textOf(server);
        for (const char of writers.keys()) noteTwice(char, occurrences(text, char), "on the server");
        for (const char of writers.keys())
          if (!copiedAtRestore.has(char)) expect(occurrences(text, char), `${char} (${writers.get(char)}) on the server`).toBeLessThanOrEqual(mayShow(char));
      }
      if (extended) versions.splice(0, Math.max(0, versions.length - 7), versionOf(server));
      if (heldTokens && !anyToken(server)) {
        pageGone.push(`step ${index} (${action})`);
        totals.pageLost++;
      }
    } catch (error) {
      throw new Error(`step ${index} (${action}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  // Everything settles: the iPad sends with its reads, the browser draws and saves what it merged, until nothing moves.
  for (let round = 0; round < 12; round++) {
    ipadSend();
    browserPull(true);
    browserSave();
    ipadRead();
    ipadSend();
    browserPull(true);
    const settled = !unsent.length && !browserUnsent.length;
    if (settled && Y.equalSnapshots(Y.snapshot(server), Y.snapshot(browser)) && textOf(device()) === textOf(server)) break;
  }
  verifyPane();
  const serverText = textOf(server);
  expect(textOf(device())).toBe(serverText);
  expect(textOf(browser)).toBe(serverText);
  // Every failure at the end, named together after the walk counted them all.
  const failures: string[] = [];
  let [tokensLost, tokensDoubled] = [0, 0];
  for (const [char, writer] of writers) {
    const count = occurrences(serverText, char);
    if (count === 0 && undone.has(char)) continue;
    if (count === 0 && removedEver.has(char)) continue;
    if (count > 0 && removedEver.has(char)) {
      totals.removedKept++;
      if (leftUnseen.has(char)) totals.keptBack++;
    }
    if (count === 0 && unsentAtRestore.has(char)) {
      totals.restoredOverUnsent++;
      continue;
    }
    if (count > 1 && copiedAtRestore.has(char)) {
      totals.restoredAndCopied++;
      continue;
    }
    if (count > 1 && count <= mayShow(char)) {
      totals.keptTwice++;
      continue;
    }
    const paragraph = typedInto.get(char) ?? "";
    if (count === 0 && emptyOnIpad.has(paragraph) && joinedUnread.has(paragraph)) {
      totals.emptyJoinedUnread++;
      continue;
    }
    if (count === 0 && writer === "web" && removedEmpty.has(paragraph)) {
      totals.deleteWins++;
      continue;
    }
    if (count === 0 && droppedOnArrival.has(char)) {
      totals.droppedOnArrival++;
      continue;
    }
    if (count === 0 && collectedUnread.has(char)) {
      totals.collectedUnread++;
      continue;
    }
    if (count === 0 && inRemovedParagraph.has(char)) {
      totals.inRemovedParagraph++;
      continue;
    }
    const seen = seenIn.get(typedInto.get(char) ?? "");
    if (count === 0 && writer === "web" && !shownOnIpad.has(char) && seen?.size && [...seen].every((other) => !occurrences(serverText, other))) {
      totals.wentWithParagraph++;
      continue;
    }
    if (count === 0 && movedByBoth.has(char) && !lostToRepair.has(char)) {
      totals.movedByBoth++;
      continue;
    }
    if (count === 0) totals.lost++;
    if (count > 1) totals.duplicated++;
    if (count === 0) tokensLost++;
    if (count > 1) tokensDoubled++;
    if (count !== 1)
      failures.push(`${char} (${writer}) on the server at the end${lostToRepair.has(char) ? ", removed by a repair" : ""}: expected ${count} to be 1`);
  }
  // Text other than tokens, against what the tokens' fillers allow.
  const plainText = versionOf(server).join("");
  const tokensShown = new Map([...writers.keys()].map((char) => [char, occurrences(plainText, char)]));
  const [allowed, expected, shownOther] = [new Map<string, number>(), new Map<string, number>(), new Map<string, number>()];
  for (const [char, filler] of fillers) {
    const times = tokensShown.get(char) ?? 0;
    for (const other of filler) {
      allowed.set(other, (allowed.get(other) ?? 0) + Math.max(1, times));
      expected.set(other, (expected.get(other) ?? 0) + times);
    }
  }
  for (const [char, copies] of leftUnseen) {
    totals.keptUnseen += copies.size;
    if (allowed.has(char)) allowed.set(char, allowed.get(char)! + copies.size);
  }
  for (const other of otherIn(plainText)) shownOther.set(other, (shownOther.get(other) ?? 0) + 1);
  for (const [other, shown] of shownOther) {
    if (shown <= (allowed.get(other) ?? 0)) continue;
    totals.otherDoubled += shown - (allowed.get(other) ?? 0);
    failures.push(
      `${JSON.stringify(other)} (other text) on the server at the end ${shown} times, more than the ${allowed.get(other) ?? 0} its tokens' fillers allow`,
    );
  }
  for (const [other, times] of expected) totals.otherLost += Math.max(0, times - (deletedOther.get(other) ?? 0) - (shownOther.get(other) ?? 0));
  const wholePage = writers.size > 0 && [...tokensShown.values()].every((times) => times === 0) && tokensLost > 0;
  if (wholePage) totals.pageLost++;
  if (fresh && failures.length) {
    const summary = failures.length > 1 ? ` (${failures.length} failures: ${tokensLost} tokens lost, ${tokensDoubled} doubled)` : "";
    const gone = pageGone.length ? ` (the whole page went at ${pageGone.join(", ")})` : "";
    throw new Error(`${wholePage ? `the whole page went, ${tokensLost} tokens with it: ` : ""}${failures[0]}${summary}${gone}`);
  }
  return totals;
}

const moveSeeds = Array.from({ length: MOVE_SEEDS }, (_, index) => MOVE_FIRST + index);

test.each([
  ["a browser that reads before each edit", true, false, false],
  ["a browser that edits on what it last read", false, false, false],
  ["a browser that reads before each edit, deletes text, restores versions and types shared stretches", true, true, false],
  ["a browser that edits on what it last read, deletes text, restores versions and types shared stretches", false, true, false],
  ["a browser that edits on what it last read, the iPad removing paragraphs", false, false, true],
  ["a browser that edits on what it last read, deletes text, restores versions and types shared stretches, the iPad removing paragraphs", false, true, true],
] as const)(
  `structural edits from the iPad and %s: every replica converges and the iPad's repairs keep each token (${MOVE_SEEDS} seeds × ${MOVE_STEPS} steps)`,
  (_, fresh, extended, removing) => {
    const totals = moveZero();
    const failing: string[] = [];
    for (const seed of moveSeeds) {
      try {
        const counts = moveRun(seed, MOVE_STEPS, fresh, extended, removing);
        for (const key of Object.keys(totals) as (keyof MoveTotals)[]) totals[key] += counts[key];
      } catch (error) {
        failing.push(`Seed ${seed}: ${error instanceof Error ? error.message : String(error)}`);
        if (!MOVE_REPORT) break;
      } finally {
        for (const release of cleanup.splice(0)) release();
      }
    }
    const run = `Structural run (${fresh ? "fresh" : "stale"} browser${extended ? ", extended" : ""}${removing ? ", the iPad removing paragraphs" : ""}): ${moveSeeds.length} seeds × ${MOVE_STEPS} steps`;
    if (MOVE_REPORT) console.log(run, totals, failing);
    // What the bar lets through is always said: the copies the tracker left, and what shows twice or again by them.
    else
      console.log(
        `${run}: ${totals.keptUnseen} copies left unseen, ${totals.keptTwice} tokens twice and ${totals.keptBack} deleted ones back by them; ${totals.hiddenCopies} hidden copies met`,
      );
    expect(failing).toEqual([]);
    expect(totals.ipadJoin + totals.ipadEnter).toBeGreaterThan(0);
    expect(totals.webJoin + totals.webSplit).toBeGreaterThan(0);
    if (MOVE_TRACKED) expect(totals.readsBeforeSend).toBeGreaterThan(0);
    if (extended) expect(totals.webDeletes * totals.restores).toBeGreaterThan(0);
    if (fresh) expect(totals.lost + totals.duplicated + totals.otherDoubled).toBe(0);
    // A browser that reads before each edit never writes into a paragraph the server has not; the others do.
    if (fresh) expect(totals.hiddenCopies).toBe(0);
    if (removing && MOVE_FIRST === 1 && MOVE_SEEDS >= 40) expect(totals.hiddenCopies).toBeGreaterThan(0);
    // Copies left though their text shows, on these seeds: 13 tokens twice, and 59 if all were left once anything arrives collected.
    if (fresh && !extended && MOVE_FIRST === 1 && MOVE_SEEDS === 40) expect(totals.keptTwice).toBeLessThan(30);
  },
  600_000,
);

/**
 * Walk seeds that broke a rule the repair rests on, with a browser that reads before each edit, each named for the rule
 * that keeps it: each fails when its rule is taken out (the README, "Edits that move text").
 */
test.each([
  [1008, false, "another replica's copy of text an own move took counts that text toward the copy (moved already)"],
  [1081, false, "a copy found by clock order, with typing interleaved inside it, is a copy all the same"],
  [1171, false, "a match extends over text deleted here before that the other replica still had"],
  [1263, false, "another replica's copy in a paragraph an own Backspace removed has that paragraph made again"],
  [4230, false, "a node a repair copies carries what it shows, which is not rescued a second time"],
  [1039, false, "undoing an Enter moves its copy back: the text follows when the browser joins the paragraph it came back to"],
  [1376, false, "undoing a move moves its copy back: what the server's change took of that copy is settled, not followed"],
  [7351, false, "undoing a move moves its copy back: a repair does not write that text a second time"],
  [1107, true, "undoing a join moves its copy back: a browser join into the paragraph the undo brought back keeps its text"],
  [7390, true, "what an own redo wrote again of a settled copy is settled with it"],
  [5338, false, "pieces with one anchor are one rescue, in their order: the copy is known as a copy and settles later"],
] as const)("structural seed %i (extended: %s): %s", (seed, extended, _rule) => {
  try {
    moveRun(seed, MOVE_STEPS, true, extended);
  } finally {
    for (const release of cleanup.splice(0)) release();
  }
});

type Copies = readonly { copy: Y.ID }[];
/**
 * The walk's limit on keeping: a tracker that leaves the iPad's copies beside the browser's fails it, whether it says
 * nothing of them or reports each one as left.
 */
test.each([
  ["settles no copy", "planSettles", () => [], /with no copy left that accounts for it/],
  [
    "leaves every copy and says so",
    "keepUnseen",
    function (this: { unseenCopies: { add(client: number, clock: number, len: number): void } }, copies: Copies) {
      for (const { copy } of copies) this.unseenCopies.add(copy.client, copy.clock, 1);
    },
    /copies left at a read that brought nothing collected/,
  ],
] as const)("the structural walk fails with a tracker that %s", (_, method, instead, message) => {
  // Private methods of the tracker.
  const steps = MoveTracker.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const spy = vi.spyOn(steps, method).mockImplementation(instead as (...args: unknown[]) => unknown);
  const errors: string[] = [];
  try {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8])
      try {
        moveRun(seed, MOVE_STEPS, true);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      } finally {
        for (const release of cleanup.splice(0)) release();
      }
    expect(spy).toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
  expect(errors.some((error) => message.test(error))).toBe(true);
});
