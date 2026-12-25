import { expect, it } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, DOCUMENT_FIELD, writtenBy, type Written } from "../src/index";
import { anyEdit, enterInCode, flat, FORMATS, idsOf, isText, joinedInList, LINE_BREAK, random, swappedIn, units, type Extra } from "./written-fixture";

/**
 * What each edit wrote, against what follows from the edit and from the characters.
 *
 * By place: an edit takes a range out, puts what was typed there and leaves the rest in its order (a move swaps blocks and
 * Backspace after a list can move text up past the end of its last item; written.order.test.ts holds that no other edit
 * does), so what stands at each place after it follows from the edit alone, whatever the letters. By character: in `different` every character of
 * the document and of the typing is another one, so what a unit stands for follows from its character. `repeated` has
 * three letters only, where the inline reconciler keeps equal ones in place.
 *
 * `WRITTEN_SEEDS` (300) and `WRITTEN_FIRST_SEED` (1) choose the seeds, and print what the run held.
 */
const { env } = (globalThis as typeof globalThis & { process: { env: Record<string, string | undefined> } }).process;
const SEEDS = Number(env.WRITTEN_SEEDS ?? 300);
const FIRST = Number(env.WRITTEN_FIRST_SEED ?? 1);
const STEPS = 14;

/**
 * With `callouts`, each quote is a callout, and lines go into callouts and out of them; with `code`, some lines are code,
 * and others become it; with `moves`, blocks move past others; with `toggles`, each quote is a toggle, and lines become
 * the title of one and lines again; with `formats`, several lines get another type, list, quote, callout or depth at once,
 * and half the quotes are toggles.
 */
function run(seed: number, different: boolean, totals: Record<string, number>, extra?: Extra) {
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
  const code = () => {
    const text = new Y.XmlText();
    text.insert(0, Array.from({ length: 1 + r(3) }, () => token(r(4))).join("\n") + "\n".repeat(r(3)));
    return element("codeBlock", [text], { wrap: false });
  };
  const block = (depth = 0): Y.XmlElement => {
    const kind = r(depth > 1 ? 3 : 8);
    if ((extra === "code" || extra === "formats") && kind === 1) return code();
    if (kind < 2) return element("paragraph", r(6) ? inline() : []);
    if (kind === 2) return element("heading", r(6) ? inline() : [], { level: 2 });
    const nested = (length: number, make: () => Y.XmlElement) => Array.from({ length }, make);
    if (kind === 3 && (extra === "toggles" || (extra === "formats" && r(2)))) {
      const title = element("detailsSummary", r(4) ? [inline()[0]!] : []);
      return element(
        "details",
        [
          title,
          element(
            "detailsContent",
            nested(1 + r(2), () => block(depth + 1)),
          ),
        ],
        r(3) ? {} : { level: 2 },
      );
    }
    if (kind === 3)
      return element(
        extra === "callouts" ? "callout" : "blockquote",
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

  const shows = units(doc, true, true);
  /** What each unit stands for, as the records tell it: a unit the document began with, or a typed character. */
  const stands = new Map([...shows.keys()].map((id) => [id, id]));
  type State = { places: string[]; equal: boolean };
  /** What stands at each place of the document. */
  let places = [...units(doc, false, true).keys()];
  /** What an undo or a redo of each step returns to. */
  const states: Record<"undo" | "redo", State[]> = { undo: [], redo: [] };
  const log: string[] = [];
  const holds = (what: string, value: unknown, expected: unknown) => expect(value, `seed ${seed}, ${what}, after ${log.join("; ")}`).toEqual(expected);
  for (let step = 0; step < STEPS; step++) {
    const { blocks } = binding.project();
    const edit = anyEdit(blocks, r, token, extra);
    if (!edit) break;
    const before = units(doc, false, true);
    const depth = history.undoStack.length;
    wrote = [];
    if (typeof edit === "string") history[edit]();
    else if (!binding.apply(edit.intent, binding.project().revision).ok) continue;
    const again = typeof edit === "string";
    log.push(again ? edit : edit.typed ? `${edit.intent.type} "${edit.typed}"` : edit.intent.type);
    add("edits");
    if (typeof edit !== "string" && edit.intent.type.endsWith("Toggle")) add(edit.intent.type);
    if (typeof edit !== "string" && edit.intent.type === "formatBlocks") add(`several lines: ${edit.intent.format}`);
    for (const [id, character] of units(doc, true, true)) shows.set(id, character);
    const now = units(doc, false, true);

    /** What belongs at each place now. */
    let belongs = places;
    let removed: string[] = [];
    /** The units at the places of what was typed. */
    let there: string[] = [];
    const character = (index: number) => `character ${index} typed in step ${step}`;
    /** The step an undo or a redo took back. */
    let state: State | undefined;
    if (typeof edit === "string") {
      const other = edit === "undo" ? "redo" : "undo";
      while (states[edit].length > history[`${edit}Stack`].length) state = states[edit].pop();
      if (state) {
        belongs = state.places;
        states[other].push({ places, equal: state.equal });
      }
    } else {
      const { intent } = edit;
      const texts = flat(blocks).filter(isText);
      const lengthOf = (list: typeof texts) => list.reduce((sum, { length }) => sum + length, 0);
      const startOf = (ref: string) =>
        lengthOf(
          texts.slice(
            0,
            texts.findIndex((text) => text.ref === ref),
          ),
        );
      let [from, length, count] = [0, 0, 0];
      if (intent.type === "replaceText") {
        from = startOf(intent.range.from.block) + intent.range.from.offset;
        [length, count] = [intent.range.to.offset - intent.range.from.offset, intent.text.length];
      } else if (intent.type === "insertHardBreak") [from, count] = [startOf(intent.block) + intent.offset, 1];
      else if (intent.type === "splitBlock") {
        const enter = enterInCode(
          texts.find(({ ref }) => ref === intent.block)!,
          intent.offset,
        );
        if (enter) [from, length, count] = [startOf(intent.block) + enter.offset, enter.length, Number(!!enter.typed)];
        if (enter) add("Enter in code");
      } else if (intent.type === "deleteBlock") {
        const inside = flat(flat(blocks).filter(({ ref }) => ref === intent.block)).filter(isText);
        if (inside.length) [from, length] = [startOf(inside[0]!.ref), lengthOf(inside)];
      }
      removed = places.slice(from, from + length);
      there = [...now.keys()].slice(from, from + count);
      const into = intent.type === "backspaceAtBlockStart" && joinedInList(blocks, intent.block);
      const swapped = intent.type === "moveBlock" && swappedIn(blocks, intent);
      if (swapped) {
        const [upper, lower] = [flat(swapped.upper).filter(isText), flat(swapped.lower).filter(isText)];
        const start = upper.length ? startOf(upper[0]!.ref) : 0;
        const middle = start + lengthOf(upper);
        const end = middle + lengthOf(lower);
        if (upper.length && lower.length) {
          add(swapped.upper.length + swapped.lower.length > 2 ? "blocks moved together" : "a block moved");
          belongs = [...places.slice(0, start), ...places.slice(middle, end), ...places.slice(start, middle), ...places.slice(end)];
        }
      } else if (into) {
        const [start, end] = [startOf(intent.block), startOf(into.ref) + lengthOf([into].filter(isText))];
        const { length } = texts.find(({ ref }) => ref === intent.block)!;
        if (end < start) add("moved up past the end of a list item");
        belongs = [...places.slice(0, end), ...places.slice(start, start + length), ...places.slice(end, start), ...places.slice(start + length)];
      } else belongs = [...places.slice(0, from), ...Array.from({ length: count }, (_, index) => character(index)), ...places.slice(from + length)];
    }

    let typed = "";
    let count = 0;
    /** Typed characters that got no unit of their own. */
    const without: string[] = [];
    let ended = false;
    let equal = false;
    for (const { written, inserted } of wrote) {
      if (!written) {
        // An undo or a redo of a step in which equal letters changed places, and text typed over a selection where an old
        // letter stands in the place of a typed one: nothing is told then, and only then.
        holds("told", again ? state?.equal : removed.length > 0 && there.some((id) => before.has(id)), true);
        ended = equal = true;
        continue;
      }
      const { typed: showing, copies, gone, undone } = written;
      const told = new Set<string>();
      for (const part of showing) {
        for (const id of idsOf(part)) {
          typed += shows.get(id);
          holds("its unit was inserted, or was there", [inserted.has(id), before.has(id)], [part.inserted, !part.inserted]);
          shows.set(character(count), shows.get(id)!);
          if (part.inserted) stands.set(id, character(count));
          else without.push(character(count));
          count++;
          if (part.inserted) told.add(id);
        }
        add(part.inserted ? "typed" : "shown by an equal unit", part.len);
      }
      const old = new Set<string>();
      const sources = new Set<string>();
      for (const copy of copies) {
        const from = idsOf({ ...copy, ...copy.source });
        const ids = idsOf(copy);
        for (const [k, id] of ids.entries()) {
          const source = from[k]!;
          if (!inserted.has(id)) {
            holds("one that was there takes an equal one's place in an edit", [before.has(id), now.has(id), again], [true, true, false]);
            if (different) holds("only a hard break has an equal one", shows.get(id), LINE_BREAK);
            old.add(id);
          }
          holds("told once", told.has(id), false);
          // An edit copies what it deletes, an undo what was deleted before.
          holds("stands for an equal unit", [shows.get(id), before.has(source)], [shows.get(source), !again]);
          told.add(id);
          sources.add(source);
          stands.set(id, stands.get(source)!);
        }
        add(inserted.has(ids[0]!) ? "copied" : "in an equal one's place", copy.len);
      }
      holds(
        "one copy of each unit",
        sources.size,
        copies.reduce((sum, { len }) => sum + len, 0),
      );
      equal ||= old.size > 0;
      for (const source of sources) holds("its source went, or stands for another one now", now.has(source), old.has(source));
      holds("whose copies they are", [undone, gone], [again && copies.length > 0, []]);
      for (const id of inserted) if (now.has(id)) holds("every unit told", told.has(id), true);
      if (again) add("brought back", sources.size);
    }
    holds("the typed text", typed, again || ended ? "" : edit.typed);

    if (again && [...now.values()].join() !== belongs.map((name) => shows.get(name)).join()) {
      add("an undo that puts something elsewhere");
      if (env.SHOW)
        console.log(`seed ${seed} ${edit} after ${log.join("; ")}\n${belongs.map((name) => shows.get(name)).join("")}\n${[...now.values()].join("")}`);
      break;
    }
    if (ended) {
      add(again ? "undone with nothing told" : "typed over with nothing told");
      if (typeof edit !== "string") for (const [index, letter] of [...edit.typed].entries()) shows.set(character(index), letter);
      for (const [index, id] of [...now.keys()].entries()) stands.set(id, belongs[index]!);
    }
    const found = [...now.keys()].map((id) => stands.get(id)!);
    // A typed letter without a unit is shown by an equal one of those it was typed over.
    const shownBy = found.filter((_, index) => without.includes(belongs[index]!));
    holds("what shows a typed letter without a unit", [shownBy.length, shownBy.every((name) => removed.includes(name))], [without.length, true]);
    holds(
      "what stands at each place",
      found.map((name, index) => (without.includes(belongs[index]!) ? belongs[index] : name)),
      belongs,
    );
    if (typeof edit !== "string") {
      // The first step an edit adds holds what it wrote, another one who wrote it.
      while (states.undo.length > depth) states.undo.pop();
      while (states.undo.length < history.undoStack.length) states.undo.push({ places: states.undo.length === depth ? places : found, equal });
      if (history.undoStack.length > depth) states.redo = [];
    }
    places = found;
    if (!different) continue;
    // Each character was written once: what a unit is, is told by the first one that ever showed its character.
    const first = new Map<string, string>();
    for (const [id, shown] of shows) if (!first.has(shown)) first.set(shown, id);
    for (const [id, shown] of now) if (!shown.startsWith("<")) holds(`what ${shown} is`, stands.get(id), stands.get(first.get(shown)!));
  }
  history.destroy();
  binding.destroy();
  doc.destroy();
}

it.each([
  ["different characters", true, undefined],
  ["repeated characters", false, undefined],
  ["different characters, with callouts", true, "callouts"],
  ["repeated characters, with callouts", false, "callouts"],
  ["different characters, with code", true, "code"],
  ["repeated characters, with code", false, "code"],
  ["different characters, with moves", true, "moves"],
  ["repeated characters, with moves", false, "moves"],
  ["different characters, with toggles", true, "toggles"],
  ["repeated characters, with toggles", false, "toggles"],
  ["different characters, with formats over several lines", true, "formats"],
  ["repeated characters, with formats over several lines", false, "formats"],
] as const)(
  "tells what every edit wrote, in documents of %s",
  (name, different, extra) => {
    const totals: Record<string, number> = {};
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) run(seed, different, totals, extra);
    if (env.WRITTEN_SEEDS) console.log(`${name}, seeds ${FIRST} to ${FIRST + SEEDS - 1}: ${JSON.stringify(totals)}`);
    // The walk holds what it is there for.
    if (SEEDS < 300) return;
    expect(Math.min(totals.typed!, totals.copied!, totals["brought back"]!)).toBeGreaterThan(500);
    if (extra === "code") expect(totals["Enter in code"]).toBeGreaterThan(30);
    if (extra === "moves") expect(Math.min(totals["a block moved"]!, totals["blocks moved together"]!)).toBeGreaterThan(50);
    if (extra === "toggles") expect(Math.min(totals.wrapInToggle!, totals.unwrapToggle!)).toBeGreaterThan(50);
    if (extra === "formats") for (const format of FORMATS) expect(totals[`several lines: ${format}`], format).toBeGreaterThan(10);
    if (different || extra === "moves" || extra === "formats") return;
    // Code is changed in place, letter by letter, and a title takes no line break, so fewer lines are written again there.
    const rare = [
      "in an equal one's place",
      "shown by an equal unit",
      ...(extra === "code" || extra === "toggles" ? [] : ["undone with nothing told", "typed over with nothing told"]),
    ];
    for (const name of rare) expect(totals[name], name).toBeGreaterThan(0);
  },
  600_000,
);

it.each([913214, 941491])("tells what every edit of seed %i wrote, where Backspace moves a line up past other text", (seed) => {
  const totals: Record<string, number> = {};
  for (const different of [true, false]) run(seed, different, totals);
  expect(totals["moved up past the end of a list item"]).toBeGreaterThan(0);
});
