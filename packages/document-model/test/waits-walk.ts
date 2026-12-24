import * as Y from "yjs";
import { bindDocument, type MoveTracker } from "../src/index";
import { apply, base, blocks, field, ipad, replica, send } from "./moves-fixture";
import { flat, isText, random, range } from "./written-fixture";

export type Repair = "none" | "settle" | "keep";
const shownIn = (doc: Y.Doc) => blocks(doc).join("");
const times = (text: string, char: string) => text.split(char).length - 1;
const paragraphs = (doc: Y.Doc) =>
  doc
    .getXmlFragment(field)
    .toArray()
    .filter((node): node is Y.XmlElement => node instanceof Y.XmlElement && node.nodeName === "paragraph");
const textsOf = (paragraph: Y.XmlElement) => paragraph.toArray().filter((child): child is Y.XmlText => child instanceof Y.XmlText);
function lineIn(paragraph: Y.XmlElement): Y.XmlText {
  const [found] = textsOf(paragraph);
  if (found) return found;
  const made = new Y.XmlText();
  paragraph.insert(0, [made]);
  return made;
}

/** A row as the iPad stores it: its own (`own`), or what it read; `held`: the server has it. */
export type WalkRow = { bytes: Uint8Array; own: boolean; held: boolean };
/** Opens the page again from what it started as and the rows stored since. */
export type Again = (start: Uint8Array, rows: readonly WalkRow[]) => { doc: Y.Doc; tracker: MoveTracker; known: Y.Snapshot };

/**
 * One walk of a page the iPad edits, and then only reads, up to three times, while three browsers change it. Every
 * character is a different one, so that at the end each can be looked for. `waits`: the repair after those reads. `sends`:
 * some of the iPad's rows reach the server between them.
 *
 * `again`: the page is closed and opened again now and then, by this, also between a read and its repair. `stays`: it is
 * not, and only takes the client IDs that the page opened again would have, for they decide the order of what is written at
 * one place at once. `unheard`: with `sends`, now and then the server takes the rows and its reply is lost; the iPad sends
 * them again later.
 */
export type Walk = { waits: Repair; sends: boolean; again?: Again; stays?: boolean; unheard?: boolean };
export function walk(seed: number, { waits, sends, again, stays, unheard }: Walk) {
  const r = random(seed);
  let next = 0x4e00;
  const word = (length: number) => String.fromCharCode(...Array.from({ length }, () => next++));
  const start = base(...Array.from({ length: 5 }, () => word(3 + r(6))));
  const server = replica(start);
  // Fixed client IDs, in an order the seed decides: they decide the order of what is written at one place at once.
  const ids = [11, 12, 13, 14].sort((a, b) => ((a * 7919 + seed * 31) % 101) - ((b * 7919 + seed * 31) % 101));
  let device = ipad(start, [ids[0]!]);
  const stored: WalkRow[] = [];
  /** The rows the iPad writes from now on, under a client ID. */
  const writes = (client: number) => {
    device.doc.clientID = client;
    device.doc.on("update", (bytes: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
      if (transaction.local) stored.push({ bytes, own: true, held: false });
    });
  };
  device.tracker.serverHolds(Y.snapshot(server).sv, Y.snapshot(server).ds);
  writes(ids[0]!);
  // When it is opened again comes from numbers of its own, so that all else is the same without it.
  const pick = random(seed + 5_000_011);
  let builds = 0;
  /** The page was opened again and has read nothing since. */
  let unread = false;
  // The replies that are lost, too.
  const lose = random(seed + 9_000_011);
  const reopen = (settle: boolean) => {
    const client = ids[0]! + 100 * ++builds;
    if (again) {
      const { doc, tracker, known } = again(start, stored);
      device = { doc, tracker, model: bindDocument(doc.getXmlFragment(field)), written: [] };
      device.written.push(...stored.filter(({ own, held }) => own && !held).map(({ bytes }) => bytes));
      const { written } = device;
      doc.on("update", (bytes: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
        if (transaction.local) written.push(bytes);
      });
      writes(client);
      // What the rows say of the server does not say which of the iPad's own it has: only a read settles (session.ts, `read`).
      tracker.repair(known, { settle: false });
      unread = true;
    } else {
      // What the server is known to hold, as the build says.
      const known = replica(start, false);
      for (const { bytes, held } of stored) if (held) Y.applyUpdate(known, bytes);
      device.doc.clientID = client;
      device.tracker.repair(Y.snapshot(known), { settle: settle && !unheard });
    }
  };
  const tabs = [1, 2, 3].map((index) => {
    const tab = replica(start);
    tab.clientID = ids[index]!;
    return tab;
  });
  const deleted = new Set<string>();
  /** Characters a repair took the last copy of, off the page, and those `settle: false` left fewer of. */
  const taken = new Set<string>();
  const fewer = new Set<string>();
  /** An edit that means to delete: what is gone from the text after it is deleted. */
  const deleting = (doc: Y.Doc, act: () => void) => {
    const before = shownIn(doc);
    act();
    const after = shownIn(doc);
    for (const char of before) if (!after.includes(char)) deleted.add(char);
  };
  const browse = (doc: Y.Doc) => {
    const all = paragraphs(doc);
    if (all.length < 2) return;
    const fragment = doc.getXmlFragment(field);
    const kind = r(10);
    const index = r(all.length);
    const paragraph = all[index]!;
    const remove = () => fragment.delete(fragment.toArray().indexOf(paragraph), 1);
    if (kind < 5) {
      // Its text goes to the end of another paragraph: Backspace, or cut and paste.
      const to = r(2) && index ? index - 1 : r(all.length);
      if (to === index) return;
      doc.transact(() => {
        const line = lineIn(all[to]!);
        line.insert(line.length, textsOf(paragraph).map(String).join(""));
        remove();
      });
    } else if (kind < 7) {
      doc.transact(() => {
        const line = lineIn(paragraph);
        line.insert(r(2) ? line.length : r(line.length + 1), word(1 + r(3)));
      });
    } else if (kind < 8) {
      doc.transact(() => {
        const line = lineIn(paragraph);
        const at = r(line.length + 1);
        const moved = String(line).slice(at);
        line.delete(at, line.length - at);
        const made = new Y.XmlElement("paragraph");
        const copy = new Y.XmlText();
        made.insert(0, [copy]);
        fragment.insert(fragment.toArray().indexOf(paragraph) + 1, [made]);
        copy.insert(0, moved);
      });
    } else if (all.length > 2) deleting(doc, remove);
  };
  const edit = () => {
    const texts = flat(device.model.project().blocks).filter(isText);
    const block = texts[r(texts.length || 1)];
    if (!block) return;
    const { ref, length } = block;
    const kind = r(12);
    if (kind < 5) apply(device.model, { type: "backspaceAtBlockStart", block: ref });
    else if (kind < 7) apply(device.model, { type: "replaceText", range: range(ref, r(length + 1)), text: word(1 + r(3)) });
    else if (kind < 8) apply(device.model, { type: "splitBlock", block: ref, offset: r(length + 1) });
    else if (texts.length > 2) deleting(device.doc, () => void apply(device.model, { type: "deleteBlock", block: ref }));
  };
  const browsers = (steps: number) => {
    for (let step = 0; step < steps; step++) {
      const tab = tabs[r(tabs.length)]!;
      if (r(8)) send(server, tab);
      browse(tab);
      if (r(8)) send(tab, server);
    }
  };
  const opens = !!again || !!stays;
  const read = (repair: Repair, waiting = false) => {
    const now = Y.snapshot(server);
    unread = false;
    device.tracker.serverHolds(now.sv);
    const bytes = Y.encodeStateAsUpdate(server, Y.encodeStateVector(device.doc));
    stored.push({ bytes, own: false, held: true });
    Y.applyUpdate(device.doc, bytes);
    // Killed between the read and its repair.
    if (opens && waiting && !pick(4)) return reopen(repair === "settle");
    const before = shownIn(device.doc);
    if (repair !== "none") device.tracker.repair(now, { settle: repair === "settle" });
    const after = shownIn(device.doc);
    for (const char of before) {
      if (!after.includes(char) && !deleted.has(char)) taken.add(char);
      if (repair === "keep" && times(after, char) < times(before, char)) fewer.add(char);
    }
  };
  const sendRows = (last = false) => {
    // The app reads before it sends a move (session.ts, `moveRepair`).
    if (unread) read(waits);
    if (unheard && !last && lose(3)) {
      for (const row of device.written) Y.applyUpdate(server, row);
      return;
    }
    for (const row of device.written.splice(0)) {
      Y.applyUpdate(server, row);
      device.tracker.acknowledged(row);
      for (const one of stored) if (one.bytes === row) one.held = true;
    }
  };
  browsers(r(4));
  if (r(2)) read("settle");
  for (let edits = 1 + r(3); edits > 0; edits--) edit();
  for (let reads = 1 + r(3); reads > 0; reads--) {
    browsers(1 + r(3));
    read(waits, true);
    if (sends && !r(3)) sendRows();
  }
  if (opens && !pick(2)) reopen(waits === "settle");
  if (opens && !pick(3)) reopen(true);
  read("settle");
  if (r(3)) sendRows();
  sendRows(true);
  for (let round = 0; round < 2; round++) {
    for (const tab of tabs) send(tab, server);
    read("settle");
    sendRows(true);
    for (const tab of tabs) send(server, tab);
  }
  const end = shownIn(server);
  const all = Array.from({ length: next - 0x4e00 }, (_, index) => String.fromCharCode(0x4e00 + index));
  return {
    lost: all.filter((char) => !deleted.has(char) && !end.includes(char)).join(""),
    twice: all.filter((char) => times(end, char) > 1).join(""),
    taken: [...taken].join(""),
    fewer: [...fewer].join(""),
    lines: blocks(server),
  };
}
