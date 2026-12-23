import { expect, it } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, DOCUMENT_FIELD, writtenBy, type Written } from "../src/index";
import { anyEdit, idsOf, random, units } from "./written-fixture";

/**
 * What each edit wrote, against what follows from the characters. `different`: every character of the document and of the
 * typing is another one, so the unit a unit stands for follows from its character alone, and is compared exactly.
 * `repeated`: three letters only, where the inline reconciler keeps equal letters in place, so an old unit can stand for
 * another one; there the record is checked for what must hold whichever letter stands for which.
 *
 * `WRITTEN_SEEDS` (300) and `WRITTEN_FIRST_SEED` (1) choose the seeds, and print what the run held.
 */
const { env } = (globalThis as typeof globalThis & { process: { env: Record<string, string | undefined> } }).process;
const SEEDS = Number(env.WRITTEN_SEEDS ?? 300);
const FIRST = Number(env.WRITTEN_FIRST_SEED ?? 1);
const STEPS = 14;

function run(seed: number, different: boolean, totals: Record<string, number>) {
  const r = random(seed);
  const add = (name: string, count = 1) => (totals[name] = (totals[name] ?? 0) + count);
  let next = 0;
  const token = (size: number) => Array.from({ length: size }, () => (different ? String.fromCharCode(0x4e00 + next++) : "abc"[r(3)]!)).join("");
  const doc = new Y.Doc({ gc: false });
  doc.clientID = 7;

  const inline = () => {
    const text = () => {
      const node = new Y.XmlText();
      const plain = token(1 + r(5));
      node.insert(0, plain, {});
      if (!r(3)) node.insert(plain.length, token(1 + r(3)), { bold: {} });
      return node;
    };
    const nodes: (Y.XmlText | Y.XmlElement)[] = [text()];
    if (!r(3)) {
      const atom = new Y.XmlElement(r(2) ? "hardBreak" : "mathInline");
      if (atom.nodeName === "mathInline") atom.setAttribute("latex", `x${next++}`);
      nodes.push(atom, text());
    }
    if (!r(5)) nodes.push(new Y.XmlElement("hardBreak"), text());
    return nodes;
  };
  const element = (name: string, children: (Y.XmlText | Y.XmlElement)[], attributes: Record<string, unknown> = {}) => {
    const node = new Y.XmlElement(name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value as string);
    node.insert(0, children);
    return node;
  };
  const block = (depth = 0): Y.XmlElement => {
    const kind = r(depth > 1 ? 3 : 8);
    if (kind < 2) return element("paragraph", r(6) ? inline() : []);
    if (kind === 2) return element("heading", r(6) ? inline() : [], { level: 2 });
    const nested = (length: number, make: () => Y.XmlElement) => Array.from({ length }, make);
    if (kind === 3)
      return element(
        "blockquote",
        nested(1 + r(2), () => block(depth + 1)),
      );
    if (kind === 4) return element("horizontalRule", []);
    const task = kind === 7;
    const item = () =>
      element(task ? "taskItem" : "listItem", [element("paragraph", inline()), ...(r(3) ? [] : [block(depth + 1)])], task ? { checked: false } : {});
    return element(kind === 5 ? "bulletList" : kind === 6 ? "orderedList" : "taskList", nested(1 + r(3), item));
  };
  const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
  fragment.insert(0, [...Array.from({ length: 3 + r(3) }, () => block()), element("paragraph", inline())]);

  doc.clientID = 900;
  const binding = bindDocument(fragment, { user: { id: "u", name: "U" }, now: () => 1_000_000 }, { trailingParagraph: true });
  const history = new Y.UndoManager(fragment, { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  let wrote: { written: Written | undefined; origin: unknown; inserted: Set<string> }[] = [];
  doc.on("afterTransaction", (transaction: Y.Transaction) => {
    const from = transaction.beforeState.get(900) ?? 0;
    const inserted = idsOf({ client: 900, clock: from, len: (transaction.afterState.get(900) ?? 0) - from });
    wrote.push({ written: writtenBy(fragment, transaction), origin: transaction.origin, inserted: new Set(inserted) });
  });

  const shows = units(doc, true);
  /** What each unit is, as the records tell it: typed, or a copy that leads back to a unit that is neither. */
  const root = new Map<string, string>();
  const log: string[] = [];
  const holds = (what: string, value: unknown, expected: unknown) => expect(value, `seed ${seed}, ${what}, after ${log.join("; ")}`).toEqual(expected);
  for (let step = 0; step < STEPS; step++) {
    const edit = anyEdit(binding.project().blocks, r, token);
    if (!edit) break;
    const before = units(doc);
    wrote = [];
    if (typeof edit === "string") history[edit]();
    else if (!binding.apply(edit.intent, binding.project().revision).ok) continue;
    const again = typeof edit === "string";
    log.push(again ? edit : edit.typed ? `${edit.intent.type} "${edit.typed}"` : edit.intent.type);
    add("edits");
    for (const [id, character] of units(doc, true)) shows.set(id, character);
    const now = units(doc);
    let typed = "";
    for (const { written, inserted } of wrote) {
      holds("told", !!written, true);
      const { typed: showing, copies, gone, undone } = written!;
      const told = new Set<string>();
      for (const part of showing) {
        for (const id of idsOf(part)) {
          typed += shows.get(id);
          holds("its unit was inserted, or was there", [inserted.has(id), before.has(id)], [part.inserted, !part.inserted]);
          if (!part.inserted) continue;
          told.add(id);
          root.set(id, "typed");
        }
        add(part.inserted ? "typed" : "shown by an equal unit", part.len);
      }
      const sources = new Set<string>();
      for (const copy of copies) {
        const from = idsOf({ ...copy, ...copy.source });
        for (const [k, id] of idsOf(copy).entries()) {
          const source = from[k]!;
          holds("a new unit, told once", [inserted.has(id), told.has(id)], [true, false]);
          // An edit copies what it deletes, an undo what was deleted before.
          holds("a copy of an equal unit that went", [shows.get(id), now.has(source), before.has(source)], [shows.get(source), false, !again]);
          told.add(id);
          sources.add(source);
          root.set(id, root.get(source) ?? source);
        }
      }
      holds(
        "one copy of each unit",
        sources.size,
        copies.reduce((sum, { len }) => sum + len, 0),
      );
      holds("whose copies they are", [undone, gone], [again && copies.length > 0, []]);
      for (const id of inserted) if (now.has(id)) holds("every unit told", told.has(id), true);
      add(
        "copied",
        copies.reduce((sum, { len }) => sum + len, 0),
      );
      if (again) add("brought back", sources.size);
    }
    holds("the typed text", typed, again ? "" : edit.typed);
    if (!different) continue;
    // Each character was written once: what a unit is, is told by the first one that ever showed its character.
    const first = new Map<string, string>();
    for (const [id, character] of shows) if (!first.has(character)) first.set(character, id);
    for (const [id, character] of now) {
      if (character.startsWith("<")) continue;
      const original = first.get(character)!;
      holds(`what ${character} is`, root.get(id) ?? id, root.get(original) ?? original);
    }
  }
  history.destroy();
  binding.destroy();
  doc.destroy();
}

it.each([
  ["different", true],
  ["repeated", false],
])(
  "tells what every edit wrote, in documents of %s characters",
  (name, different) => {
    const totals: Record<string, number> = {};
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) run(seed, different, totals);
    if (env.WRITTEN_SEEDS) console.log(`${name}, seeds ${FIRST} to ${FIRST + SEEDS - 1}: ${JSON.stringify(totals)}`);
    // The walk holds what it is there for.
    if (SEEDS >= 300) expect(Math.min(totals.typed!, totals.copied!, totals["brought back"]!)).toBeGreaterThan(500);
  },
  600_000,
);
