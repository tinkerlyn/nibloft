import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { writtenBy, type EditIntent, type Written } from "../src/index";
import { blocks, field, ipad, pull, replica, send } from "./moves-fixture";

vi.setConfig({ testTimeout: 120_000 });

/**
 * A page opened twice, its rows replayed by their records at one opening and by comparing text at the other: an app
 * may decide each time anew (whether every row has a record, and how many letters stayed in an equal one's place). Each
 * case is a line of equal words, edits that leave a word in another's place, and a browser that moves words of the line to
 * the end of the page in two goes, one before each opening. Nobody deletes, so every letter has to end on the page once.
 *
 * Changing between the two may not lose what both ways alone keep. MOVES_CROSSING=all goes through every case, not only
 * through some of them.
 */
const { env } = (globalThis as typeof globalThis & { process: { env: Record<string, string | undefined> } }).process;
/** One case in this many. */
const EVERY = env.MOVES_CROSSING === "all" ? 1 : 23;

const WORDS = ["the ", "the ", "the ", "place"];
const LINE = WORDS.join("");
type Row = { bytes: Uint8Array; written: Written; acknowledged?: boolean };
/** Enter before the letter at `offset` of a line, or Backspace at its start. */
type Edit = { line: number; offset?: number };
type Way = "records" | "text";
/** What becomes of the rows between the two openings. */
const BETWEEN = ["not sent", "reply lost", "sent"] as const;
type Between = (typeof BETWEEN)[number];

function seed(below: boolean) {
  const doc = new Y.Doc();
  doc.clientID = 1;
  const line = (...children: (Y.XmlText | Y.XmlElement)[]) => {
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, children);
    return paragraph;
  };
  doc
    .getXmlFragment(field)
    .insert(0, [line(new Y.XmlText(LINE), new Y.XmlElement("hardBreak"), new Y.XmlText("TODAY")), ...(below ? [line(new Y.XmlText("NEXT"))] : [])]);
  return Y.encodeStateAsUpdate(doc);
}

/** An iPad that keeps the rows its edits write. */
function device(body: Uint8Array, client: number) {
  const made = ipad(body);
  const { doc, tracker, model } = made;
  doc.clientID = client;
  tracker.addOwn(client);
  const fragment = doc.getXmlFragment(field);
  let rows: Row[] = [];
  let told: Written | undefined;
  // Yjs hands the update out after this, when it has joined the items the transaction left side by side.
  doc.on("afterTransaction", (transaction: Y.Transaction) => (told = writtenBy(fragment, transaction)));
  doc.on("update", (bytes: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
    if (!transaction.local) return;
    expect(told).toBeDefined();
    rows.push({ bytes, written: told! });
  });
  return {
    ...made,
    take() {
      const taken = rows;
      rows = [];
      return taken;
    },
    /** Whether there was such an edit to make. */
    edit({ line, offset }: Edit) {
      const { blocks: shown, revision } = model.project();
      const block = shown[line];
      if (block?.kind !== "text-block" || (offset !== undefined && offset >= block.length)) return false;
      const intent: EditIntent = offset === undefined ? { type: "backspaceAtBlockStart", block: block.ref } : { type: "splitBlock", block: block.ref, offset };
      return model.apply(intent, revision).ok;
    },
  };
}

const inside = (clock: number, from = Infinity, to = 0) => clock >= from && clock < to;
/** Whether a row leaves a letter in an equal one's place. */
const stays = ({ bytes, written }: Row) => {
  const { from, to } = Y.parseUpdateMeta(bytes);
  return written.copies.some(({ client, clock }) => !inside(clock, from.get(client), to.get(client)));
};

/** The letters missing at the end; undefined when there was no second edit to make, or no letter stays in another's place. */
function lost(body: Uint8Array, early: readonly Row[], later: Edit | undefined, goes: readonly [number, number], between: Between, ways: readonly [Way, Way]) {
  const [server, web] = [replica(body), replica(body)];
  web.clientID = 5;
  const line = () => (web.getXmlFragment(field).get(0) as Y.XmlElement).get(0) as Y.XmlText;
  /** The browser moves some of the words into one line of its own at the end. */
  const go = (which: number) => {
    if (!which) return;
    web.transact(() => {
      let [at, moved] = [0, ""];
      WORDS.forEach((word, k) => {
        if (goes[0] & (1 << k) && which !== goes[0]) return; // Gone already.
        if (which & (1 << k)) {
          line().delete(at, word.length);
          moved += word;
        } else at += word.length;
      });
      const own = new Y.XmlElement("paragraph");
      own.insert(0, [new Y.XmlText(moved)]);
      web.getXmlFragment(field).push([own]);
    });
    send(web, server);
  };
  let rows = early.map((row) => ({ ...row }));
  let stored = body;
  const open = (way: Way, client: number) => {
    const opened = device(stored, client);
    const replay = ({ bytes, written }: Row) =>
      opened.tracker.replay(bytes, () => Y.applyUpdate(opened.doc, bytes), undefined, way === "records" ? written : undefined);
    const holds = () => {
      const { sv, ds } = Y.snapshot(opened.doc);
      opened.tracker.serverHolds(sv, ds);
    };
    holds();
    for (const row of rows.filter(({ acknowledged }) => acknowledged)) {
      opened.tracker.acknowledged(row.bytes);
      replay(row);
    }
    holds();
    for (const row of rows.filter(({ acknowledged }) => !acknowledged)) replay(row);
    opened.take();
    return opened;
  };
  const read = (at: ReturnType<typeof open>) => {
    pull(at, server);
    stored = Y.encodeStateAsUpdate(server);
    rows = [...rows.filter(({ acknowledged }) => !acknowledged), ...at.take()];
  };
  const leave = (at: ReturnType<typeof open>, reply: boolean) => {
    if (at.tracker.unsettled(Y.snapshot(server))) read(at);
    for (const row of rows) {
      Y.applyUpdate(server, row.bytes);
      if (reply) at.tracker.acknowledged(row.bytes);
      row.acknowledged ||= reply;
    }
  };
  go(goes[0]);
  let at = open(ways[0], 10);
  read(at);
  if (later && !at.edit(later)) return undefined;
  rows.push(...at.take());
  if (!rows.some(stays) && !early.some(stays)) return undefined;
  if (between !== "not sent") leave(at, between === "sent");
  at = open(ways[1], 11);
  go(goes[1]);
  read(at);
  leave(at, true);
  read(at);
  leave(at, true);
  const left = [...blocks(server).join("")];
  return [...`${LINE}TODAY`].filter((letter) => {
    const k = left.indexOf(letter);
    if (k >= 0) left.splice(k, 1);
    return k < 0;
  }).length;
}

describe("a page opened by its records once and by comparing text once", () => {
  const edits: Edit[] = [0, 1, 2].flatMap((line) => [{ line, offset: 4 }, { line, offset: 8 }, ...(line ? [{ line }] : [])]);
  const goes: [number, number][] = [];
  for (let first = 0; first < 16; first++) for (let second = 1; second < 16; second++) if (!(first & second)) goes.push([first, second]);

  it.each(BETWEEN)("loses no letter that both ways alone keep: %s", (between) => {
    const total = { cases: 0, records: 0, text: 0 };
    let index = 0;
    for (const below of [false, true]) {
      const body = seed(below);
      for (const before of edits.flatMap((edit) => [[edit], ...edits.map((next) => [edit, next])])) {
        const first = device(body, 9);
        if (!before.every((edit) => first.edit(edit))) continue;
        const early = first.take();
        for (const later of [undefined, ...edits]) {
          for (const pair of goes) {
            if (index++ % EVERY) continue;
            const after = (...ways: [Way, Way]) => lost(body, early, later, pair, between, ways);
            const [records, text] = [after("records", "records"), after("text", "text")];
            if (records === undefined || text === undefined) continue;
            total.cases++;
            total.records += Number(records > 0);
            total.text += Number(text > 0);
            for (const mixed of [after("records", "text"), after("text", "records")]) {
              if (mixed !== undefined && mixed > Math.max(records, text)) expect.fail(JSON.stringify({ below, before, later, pair, mixed, records, text }));
            }
          }
        }
      }
    }
    if (env.MOVES_CROSSING) console.log(between, total);
    expect(total.cases).toBeGreaterThan(200);
    // The known fault of records: the words moved in two goes, with nothing sent between them (moves.records.test.ts).
    if (between !== "not sent") expect(total).toMatchObject({ records: 0, text: 0 });
  });
});
