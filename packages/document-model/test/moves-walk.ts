import * as Y from "yjs";
import type { DocumentBinding, EditIntent, MoveTracker } from "../src/index";
import { base, field } from "./moves-fixture";
import { flat, isText, random, range, type Pick } from "./written-fixture";

/**
 * A walk of two editors that move each other's text: a device (the model, its undo history and a `MoveTracker` on a
 * document that keeps deleted content), a browser (direct Yjs writes as y-tiptap makes them) and the server (a document
 * that collects garbage). The device reads the server before a send that holds an unsettled move, repairs after each
 * read, and now and then opens again from the server's state with its unsent updates replayed. Several devices can walk
 * at once: each makes the same edits with the same client ID and receives the same updates, so what they write can be
 * compared byte for byte.
 */
export type Device = { doc: Y.Doc; model: DocumentBinding; tracker: MoveTracker; history: Y.UndoManager; close: () => void };
/** Opens a device on the server's state, as `client`; `wrote` hears every update it writes. */
export type Opening = (state: Uint8Array, client: number, wrote: (update: Uint8Array) => void) => Device;

const FILLERS = ["", "", "", " ", "ab", " the ", "aaaa"];

/** An edit of the device, by the place of its block, so that every device makes the same one. */
function deviceEdit({ model, history }: Device, r: Pick, text: string): void {
  const all = flat(model.project().blocks);
  const texts = all.filter(isText);
  const block = texts[r(texts.length || 1)];
  if (!block) return;
  const { ref, length } = block;
  const at = r(length + 1);
  const next = texts[texts.indexOf(block) + 1] ?? block;
  const kind = r(20);
  if (kind > 16) return void history[kind > 18 ? "redo" : "undo"]();
  const intent: EditIntent =
    kind < 4
      ? { type: "replaceText", range: range(ref, at), text }
      : kind < 7
        ? { type: "splitBlock", block: ref, offset: at }
        : kind < 10
          ? { type: "backspaceAtBlockStart", block: ref }
          : kind < 12
            ? { type: "joinBlocks", block: ref, next: next.ref }
            : kind === 12
              ? { type: "replaceText", range: range(ref, at, Math.min(length, at + 3)), text: r(2) ? text : "" }
              : kind === 13
                ? { type: "insertHardBreak", block: ref, offset: at }
                : kind === 14
                  ? { type: "convertToList", block: ref, listType: "bulletList" }
                  : kind === 15
                    ? { type: "setBlockType", block: ref, blockType: r(2) ? "heading" : "paragraph" }
                    : { type: "deleteBlock", block: ref };
  model.apply(intent, model.project().revision);
}

/** An edit of the browser: it writes a paragraph's text into its first text node, Enter keeps one half, Backspace appends. */
function browserEdit(doc: Y.Doc, r: Pick, text: string): void {
  const fragment = doc.getXmlFragment(field);
  const paragraphs = fragment.toArray().filter((node): node is Y.XmlElement => node instanceof Y.XmlElement && node.nodeName === "paragraph");
  if (!paragraphs.length) return;
  const index = r(paragraphs.length);
  const paragraph = paragraphs[index]!;
  const textsOf = (node: Y.XmlElement) => node.toArray().filter((child): child is Y.XmlText => child instanceof Y.XmlText);
  const plain = (node: Y.XmlElement) => textsOf(node).map(String).join("");
  const first = (node: Y.XmlElement) => {
    const found = textsOf(node)[0];
    if (found) return found;
    const made = new Y.XmlText();
    node.insert(0, [made]);
    return made;
  };
  const remove = (node: Y.XmlElement) => fragment.delete(fragment.toArray().indexOf(node), 1);
  doc.transact(() => {
    const target = first(paragraph);
    const at = r(target.length + 1);
    const kind = r(12);
    if (kind < 4) target.insert(at, text);
    else if (kind < 7 && index) {
      const into = first(paragraphs[index - 1]!);
      into.insert(into.length, plain(paragraph));
      remove(paragraph);
    } else if (kind < 9) {
      const moved = String(target).slice(at);
      target.delete(at, target.length - at);
      const made = new Y.XmlElement("paragraph");
      const copy = new Y.XmlText();
      made.insert(0, [copy]);
      fragment.insert(fragment.toArray().indexOf(paragraph) + 1, [made]);
      copy.insert(0, moved);
    } else if (kind === 9) target.delete(at, Math.min(3, target.length - at));
    else if (kind === 10) {
      // A hard break and a line after it, beside the text node.
      const after = new Y.XmlText();
      paragraph.insert(paragraph.toArray().indexOf(target) + 1, [new Y.XmlElement("hardBreak"), after]);
      after.insert(0, text);
    } else if (paragraphs.length > 2) remove(paragraph);
  });
}

/** Walks one seed. `after` is called after each step that touches the devices, with what the server held before it. */
export function movesWalk(
  seed: number,
  steps: number,
  open: readonly Opening[],
  after: (devices: readonly Device[], wrote: readonly (readonly Uint8Array[])[], step: string) => void,
) {
  const r = random(seed);
  const origin = base("Alpha line one", ["Beta ", "line two"], "the the the ab", "Delta");
  const server = new Y.Doc();
  const browser = new Y.Doc();
  for (const doc of [server, browser]) {
    doc.getXmlFragment(field);
    Y.applyUpdate(doc, origin);
  }
  browser.clientID = 2_000_000 + seed;
  const sync = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));

  let openings = 0;
  const unsent = open.map((): Uint8Array[] => []);
  let wrote = open.map((): Uint8Array[] => []);
  const start = () => {
    const state = Y.encodeStateAsUpdate(server);
    const client = 1_000_000 + seed * 100 + openings++;
    return open.map((make, index) =>
      make(state, client, (update) => {
        unsent[index]!.push(update);
        wrote[index]!.push(update);
      }),
    );
  };
  let devices = start();
  const known = () => Y.snapshot(server);
  const read = () => {
    const now = known();
    const states = devices.map(({ doc }) => Y.encodeStateAsUpdate(server, Y.encodeStateVector(doc)));
    devices.forEach(({ doc, tracker }, index) => {
      tracker.serverHolds(now.sv, now.ds);
      Y.applyUpdate(doc, states[index]!);
      tracker.repair(now);
    });
  };
  for (let step = 0; step < steps; step++) {
    const turn = r(2 ** 31);
    const text = String.fromCharCode(...Array.from({ length: 1 + r(3) }, (_, k) => 0x4e00 + step * 4 + k)) + FILLERS[r(FILLERS.length)]!;
    const kind = r(20);
    if (kind >= 10 && kind < 16) {
      if (kind < 13) browserEdit(browser, random(turn), text);
      else if (kind < 15) sync(browser, server);
      else sync(server, browser);
      continue;
    }
    wrote = open.map(() => []);
    if (kind < 10) for (const device of devices) deviceEdit(device, random(turn), text);
    else if (kind < 18) read();
    else if (kind === 18 || r(3)) {
      if (devices.some(({ tracker }) => tracker.unsettled(known()))) read();
      unsent.forEach((rows, index) =>
        rows.splice(0).forEach((row) => {
          if (!index) Y.applyUpdate(server, row);
          devices[index]!.tracker.acknowledged(row);
        }),
      );
    } else {
      // The device opens again: the server's state, then its unsent rows as its own.
      for (const device of devices) device.close();
      const rows = unsent.map((list) => [...list]);
      devices = start();
      const now = known();
      devices.forEach(({ doc, tracker }, index) => {
        tracker.serverHolds(now.sv, now.ds);
        for (const row of rows[index]!) tracker.replay(row, () => Y.applyUpdate(doc, row));
        tracker.repair(now);
      });
    }
    after(devices, wrote, kind < 10 ? "edit" : kind < 18 ? "read" : "send or open");
  }
  for (const device of devices) device.close();
  browser.destroy();
  server.destroy();
}
