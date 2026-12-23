import { expect, it } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, DOCUMENT_FIELD, DOCUMENT_REPAIR_ORIGIN, MoveTracker, writtenBy } from "../src/index";
import { movesWalk, type Device, type Opening } from "./moves-walk";
import { idOf, idsOf, units } from "./written-fixture";

/**
 * What a move tracker's repairs report, on walks of two editors that move each other's text (moves-walk.ts):
 * `WRITTEN_MOVES_SEEDS` (150) and `WRITTEN_MOVES_FIRST_SEED` (1) choose the seeds, and print what the run held.
 */
const { env } = (globalThis as typeof globalThis & { process: { env: Record<string, string | undefined> } }).process;
const SEEDS = Number(env.WRITTEN_MOVES_SEEDS ?? 150);
const FIRST = Number(env.WRITTEN_MOVES_FIRST_SEED ?? 1);
const STEPS = 60;

const opening =
  (listen?: (transaction: Y.Transaction, doc: Y.Doc) => void): Opening =>
  (state, client, wrote) => {
    const doc = new Y.Doc({ gc: false });
    const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
    Y.applyUpdate(doc, state);
    doc.clientID = client;
    const tracker = new MoveTracker(doc);
    const model = bindDocument(fragment);
    const history = new Y.UndoManager(fragment, { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
    doc.on("update", (update: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => transaction.local && wrote(update));
    if (listen) doc.on("afterTransaction", (transaction: Y.Transaction) => listen(transaction, doc));
    return {
      doc,
      tracker,
      model,
      history,
      close() {
        history.destroy();
        model.destroy();
        tracker.destroy();
        doc.destroy();
      },
    };
  };

/** What the tracker answers a sender. */
const answers = ({ tracker }: Device) => [tracker.unsettled(), tracker.heldMoveUnsettled()];

it("writes the same bytes and answers the same whether anyone asks what it wrote or not", () => {
  let asked = 0;
  let compared = 0;
  const listening = opening((transaction, doc) => {
    if (transaction.local && writtenBy(doc.getXmlFragment(DOCUMENT_FIELD), transaction)) asked++;
  });
  for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
    movesWalk(seed, STEPS, [listening, opening()], ([heard, alone], [first, second]) => {
      expect(first, `seed ${seed}`).toEqual(second);
      expect(answers(heard!), `seed ${seed}`).toEqual(answers(alone!));
      compared += first!.length;
    });
  }
  if (env.WRITTEN_MOVES_SEEDS) console.log(`seeds ${FIRST} to ${FIRST + SEEDS - 1}: ${compared} updates the same, ${asked} told`);
  expect(Math.min(asked, compared)).toBeGreaterThan(SEEDS * 5);
}, 600_000);

it("tells every unit a repair wrote, and why it deleted a copy", () => {
  const totals = { repairs: 0, copied: 0, atoms: 0, gone: 0, untold: 0, edits: 0 };
  for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
    let before = new Map<string, string>();
    const checking = opening((transaction, doc) => {
      const live = units(doc);
      const was = before;
      before = live;
      if (!transaction.local) return;
      const written = writtenBy(doc.getXmlFragment(DOCUMENT_FIELD), transaction);
      const repair = transaction.origin === DOCUMENT_REPAIR_ORIGIN;
      if (!repair) {
        if (transaction.origin === DOCUMENT_EDIT_ORIGIN || transaction.origin instanceof Y.UndoManager) {
          totals.edits++;
          expect(!!written, `seed ${seed}: an edit is told`).toBe(true);
        }
        return;
      }
      totals.repairs++;
      if (!written) {
        totals.untold++;
        return;
      }
      const shows = units(doc, true);
      const told = new Set<string>();
      for (const copy of written.copies) {
        const sources = idsOf({ ...copy, ...copy.source });
        for (const [k, id] of idsOf(copy).entries()) {
          expect([shows.get(id), was.has(id), live.has(id)], `seed ${seed}: a new copy of an equal unit`).toEqual([shows.get(sources[k]!), false, true]);
          expect(live.has(sources[k]!), `seed ${seed}: of a deleted one`).toBe(false);
          told.add(id);
          if (shows.get(id)!.length > 1) totals.atoms++;
        }
        totals.copied += copy.len;
      }
      for (const [client, end] of transaction.afterState)
        for (let clock = transaction.beforeState.get(client) ?? 0; clock < end; clock++)
          if (live.has(idOf(client, clock))) expect(told.has(idOf(client, clock)), `seed ${seed}: every unit is told`).toBe(true);
      const going = new Set<string>();
      for (const copy of written.gone) {
        const sources = idsOf({ ...copy, ...copy.source });
        for (const [k, id] of idsOf(copy).entries()) {
          expect([was.has(id), live.has(id), going.has(id)], `seed ${seed}: a copy this repair deleted, once`).toEqual([true, false, false]);
          expect([shows.get(sources[k]!), live.has(sources[k]!)], `seed ${seed}: of an equal unit that is gone`).toEqual([shows.get(id), false]);
          going.add(id);
        }
        totals.gone += copy.len;
      }
      for (const id of was.keys()) if (!live.has(id)) expect(going.has(id), `seed ${seed}: everything a repair deletes has a reason`).toBe(true);
      expect([written.typed, written.undone]).toEqual([[], false]);
    });
    movesWalk(seed, STEPS, [checking], ([device]) => (before = units(device!.doc)));
  }
  if (env.WRITTEN_MOVES_SEEDS) console.log(`seeds ${FIRST} to ${FIRST + SEEDS - 1}: ${JSON.stringify(totals)}`);
  expect(totals.untold).toBe(0);
  if (SEEDS >= 150) expect(Math.min(totals.repairs, totals.copied, totals.gone)).toBeGreaterThan(100);
}, 600_000);
