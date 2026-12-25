import { expect, it, onTestFinished } from "vitest";
import { hasSwift } from "../../ink/swift";
import { startInput } from "../input/swift";
import { pinnedFault } from "./expect.mjs";
import { paragraph } from "./harness.mjs";
import {
  applied,
  atOnce,
  BROWSER_FIRST,
  expectSame,
  FAMILIES,
  IPAD_FIRST,
  isList,
  lines,
  names,
  onePage,
  ORDERS,
  onIpad,
  typedOnIpad,
  typedOnWeb,
  whole,
} from "./together.mjs";

// The iPad deletes, types over, cuts or pastes over a selection of two and of four blocks, in every block family it
// edits, while the browser types in the first, a middle and the last of these blocks and in the line below, neither having
// seen the other's edit, in both orders of arrival (`atOnce`). A cut reaches the iPad's TypeScript as a deletion: the view
// puts the copy on the pasteboard first.

const SIZES = [2, 4];
const NAMES = ["alpha", "beta", "gamma", "delta"];
/** A group's key: the number of its lines, the edit's name, the family. */
const size = (k) => Number(k[0]);
const texts = (k) => NAMES.slice(0, size(k)).map((name) => `${name}-${k} ${name}mid-${k} ${name}end-${k}`);
const last = (k) => NAMES[size(k) - 1];
/** The words of a group, those of `gone` left out. */
const wordsOf = (k, gone = []) => [...texts(k).flatMap((line) => line.split(" ")), `after-${k}`].filter((word) => !gone.includes(word));
const keysOf = (edits, sizes = SIZES) => sizes.flatMap((count) => edits.flatMap((edit) => names.map((name) => `${count}${edit}${name}`)));

const pageOf = (keys) => onePage(keys.flatMap((k) => [...FAMILIES[k.slice(-3)].group(texts(k), k), paragraph(`after-${k}`)]));
const typedAt = (k, place) => `${typedOnWeb(k)}${place}`;
/** The web's typing in the line below each group. */
const typeBelow = async (tab, keys, typed) => {
  for (const k of keys) await tab.typeAt(`after-${k}`, ` ${typed(k)}`);
};
const withBelow = (all, typed) =>
  all.map((line) => {
    const k = line.match(/^paragraph: after-(\S*)$/)?.[1];
    return k ? line + typed(k) : line;
  });

/** From right after the first word of a group's first line to right before the last word of its last. */
const inside = (pane, k) => {
  const [from, to] = [pane.find(`alpha-${k}`), pane.find(`${last(k)}end-${k}`, true)];
  return { from: { block: from.block.ref, offset: from.offset }, to: { block: to.block.ref, offset: to.offset } };
};
/** What `inside` takes away. */
const insideWords = (k) => texts(k).join(" ").split(" ").slice(1, -1);
/** The kept part of the last line, and what the browser typed at its end if that is kept as well. */
const tail = (k, typed) => `${last(k)}end-${k}${typed("last")}`;
const head = (k, typed) => `alpha-${k}${typed("first")}`;
/** What the browser types at a place. A space goes before the word but in the first line, whose next character is one: the web would keep the other of the two. */
const pressed = (k, place) => `${place === "first" ? "+" : " "}${typedAt(k, place)}`;

/** The iPad's edits over `inside`, by a letter of the group's key: the edit, and how the group ends. */
const EDITS = {
  d: {
    edit: (pane, k) => pane.batch([{ type: "delete", range: inside(pane, k) }]),
    lines: (k, typed) => lines(k, `${head(k, typed)}${tail(k, typed)}`),
  },
  // As the view sends typed keys: the first takes the selection's place, in a batch of its own, and the others follow it.
  t: {
    edit: (pane, k) => {
      const range = inside(pane, k);
      const [first, ...rest] = ` ${typedOnIpad(k)} `;
      const keys = rest.map((text, n) => ({ type: "insert", at: { ...range.from, offset: range.from.offset + 1 + n }, text }));
      return [...pane.batch([{ type: "replace", range, text: first }]), ...pane.batch(keys)];
    },
    own: (k) => [typedOnIpad(k)],
    lines: (k, typed) => lines(k, `${head(k, typed)} ${typedOnIpad(k)} ${tail(k, typed)}`),
  },
  p: {
    edit: (pane, k) => pane.batch([{ type: "paste", range: inside(pane, k), text: ` ione${k} ` }]),
    own: (k) => [`ione${k}`],
    lines: (k, typed) => lines(k, `${head(k, typed)} ione${k} ${tail(k, typed)}`),
  },
  // Each further line as if Enter had been pressed in the middle of the line, as text follows it: the same kind of block.
  q: {
    edit: (pane, k) => pane.batch([{ type: "paste", range: inside(pane, k), text: ` ipaste${k}\nisecond${k}\nithird${k} ` }]),
    own: (k) => [`ipaste${k}`, `isecond${k}`, `ithird${k}`],
    lines: (k, typed) => lines(k, `${head(k, typed)} ipaste${k}`, `isecond${k}`, `ithird${k} ${tail(k, typed)}`),
  },
};
const editOf = (k) => EDITS[k[1]];

/**
 * Every group of `keys`: the iPad's edit, and the browser's typing at `places` of it. All that `expectSame` holds, holds
 * for the text that is on the page. Returns the typed words that are nowhere.
 */
async function whileBrowserTypes(order, keys, places) {
  const world = await pageOf(keys);
  const { pane, tab } = world;
  const at = {
    first: (k) => `alpha-${k}`,
    middle: (k) => (size(k) > 2 ? `gammamid-${k}` : undefined),
    // At the line's end, in the part that stays.
    last: (k) => `${last(k)}end-${k}`,
    beside: (k) => `after-${k}`,
  };
  const typing = keys.flatMap((k) =>
    places.flatMap((place) => (at[place](k) ? [{ needle: at[place](k), typed: typedAt(k, place), text: pressed(k, place) }] : [])),
  );
  await atOnce(world, order, {
    onIpad: () => {
      for (const k of keys) applied(editOf(k).edit(pane, k));
    },
    onWeb: async () => {
      for (const { needle, text } of typing) await tab.typeAt(needle, text);
    },
  });
  const text = world.w.serverText(world.pageId);
  const lost = typing.map(({ typed }) => typed).filter((typed) => !text.includes(typed));
  const shownAt = (k) => (place) => (places.includes(place) && !lost.includes(typedAt(k, place)) ? pressed(k, place) : "");
  const expected = withBelow(
    whole(keys, (k) => editOf(k).lines(k, shownAt(k))),
    (k) => shownAt(k)("beside"),
  );
  await expectSame(world, expected, {
    once: [
      ...keys.flatMap((k) => [...wordsOf(k, insideWords(k)), ...(editOf(k).own?.(k) ?? [])]),
      ...typing.map(({ typed }) => typed).filter((typed) => !lost.includes(typed)),
    ],
  });
  for (const gone of keys.flatMap(insideWords)) expect(world.w.serverText(world.pageId)).not.toContain(gone);
  return lost;
}

const ACTIONS = { "deletes or cuts": ["d"], "types over": ["t"], "pastes one line over": ["p"], "pastes three lines over": ["q"] };
for (const [what, edits] of Object.entries(ACTIONS)) {
  for (const order of ORDERS) {
    const places = order === BROWSER_FIRST ? ["first", "last", "beside"] : ["first", "beside"];
    it(`the iPad ${what} two and four blocks of every family while the browser types in the ${places.join(", ").replace("beside", "line below")}: ${order}`, async () => {
      expect(await whileBrowserTypes(order, keysOf(edits), places)).toEqual([]);
    });
  }
}

// Decided: the deletion may win over typing in a line it takes away, as between two browsers. In the last line, whose
// rest moves up, it is the window every join of the iPad's has.
const ALL = Object.values(ACTIONS).flat();
for (const [order, places] of [
  [BROWSER_FIRST, ["middle"]],
  [IPAD_FIRST, ["middle", "last"]],
]) {
  const keys = keysOf(ALL);
  const typedIn = (place) => keys.filter((k) => place !== "middle" || size(k) > 2).map((k) => typedAt(k, place));
  it.fails(
    `FAULT: the iPad deletes, types over or pastes over four blocks while the browser types in ${places.length > 1 ? "a middle or the last one" : "a middle one"}: ${order} (README, Not yet supported: "What someone else types in a paragraph that a deletion across blocks removes at the same moment goes with it")`,
    pinnedFault(
      {
        what: "what the browser typed in a line the iPad's edit takes away or moves up is gone on every side",
        correct: [],
        observed: places.flatMap(typedIn).sort(),
      },
      async (check) => check((await whileBrowserTypes(order, keys, places)).sort()),
    ),
  );
}

// From one list, quote or callout into the next one: the lines after the range join the first, as on the web, and so are
// written again there. A group's key ends in the family of the second; its first letters name that of the first.
const PAIRS = ["bulbul", "bulnum", "todtod", "quoquo", "calcal"].filter((k) => names.includes(k.slice(0, 3)) && names.includes(k.slice(3)));
/** The iPad deletes from the first group's last line into the second's first one; the browser types in the line after that. Returns the typed words that are nowhere. */
async function typingBelowInTheNext(order) {
  const world = await onePage(
    PAIRS.flatMap((k) => [
      ...FAMILIES[k.slice(0, 3)].group([`start-${k}`, `alpha-${k} gone-${k}`], k),
      ...FAMILIES[k.slice(3)].group([`lost-${k} omega-${k}`, `next-${k}`, `later-${k}`], k),
      paragraph(`after-${k}`),
    ]),
  );
  const { w, pageId, pane, tab } = world;
  await atOnce(world, order, {
    onIpad: () => {
      for (const k of PAIRS) {
        const [from, to] = [pane.find(`alpha-${k}`), pane.find(`omega-${k}`, true)];
        applied(
          pane.batch([{ type: "delete", range: { from: { block: from.block.ref, offset: from.offset }, to: { block: to.block.ref, offset: to.offset } } }]),
        );
      }
    },
    onWeb: async () => {
      for (const k of PAIRS) await tab.typeAt(`next-${k}`, ` ${typedOnWeb(k)}`);
    },
  });
  const kept = PAIRS.map(typedOnWeb).filter((typed) => w.serverText(pageId).includes(typed));
  await expectSame(
    world,
    PAIRS.flatMap((k) => [
      ...lines(k.slice(0, 3), `start-${k}`, `alpha-${k}omega-${k}`, `next-${k}${kept.includes(typedOnWeb(k)) ? ` ${typedOnWeb(k)}` : ""}`, `later-${k}`),
      `paragraph: after-${k}`,
    ]),
    { once: [...PAIRS.flatMap((k) => ["start", "next", "later", "after"].map((word) => `${word}-${k}`)), ...kept] },
  );
  return PAIRS.map(typedOnWeb).filter((typed) => !kept.includes(typed));
}
it(
  `the iPad deletes from one list, quote or callout into the next while the browser types in a later line of that: ${BROWSER_FIRST}`,
  { skip: !PAIRS.length },
  async () => {
    expect(await typingBelowInTheNext(BROWSER_FIRST)).toEqual([]);
  },
);
it.fails(
  `FAULT: the iPad deletes from one list, quote or callout into the next while the browser types in a later line of that: ${IPAD_FIRST} (README, Not yet supported: "What someone else types in a paragraph that a deletion across blocks removes at the same moment goes with it")`,
  { skip: !PAIRS.length },
  pinnedFault(
    {
      what: "what the browser typed in a line after the range is gone on every side",
      correct: [],
      observed: PAIRS.map(typedOnWeb),
    },
    async (check) => check(await typingBelowInTheNext(IPAD_FIRST)),
  ),
);

for (const order of ORDERS) {
  it(`the iPad cuts two and four whole lines of every family while the browser types in the line below: ${order}`, async () => {
    const keys = keysOf(["w"]);
    const world = await pageOf(keys);
    const { pane, tab } = world;
    await atOnce(world, order, {
      onIpad: () => {
        for (const k of keys) {
          const [from, to] = [pane.find(`alpha-${k}`, true), pane.find(`${last(k)}end-${k}`)];
          applied(pane.batch([{ type: "delete", range: { from: { block: from.block.ref, offset: 0 }, to: { block: to.block.ref, offset: to.offset } } }]));
        }
      },
      onWeb: () => typeBelow(tab, keys, typedOnWeb),
    });
    await expectSame(
      world,
      withBelow(
        // One empty line stays, but of a list whose every item goes nothing does, as on the web.
        whole(keys, (k) => (isList(k) ? [] : lines(k, "").map((line) => line.replace(/: $/, "")))),
        (k) => ` ${typedOnWeb(k)}`,
      ),
      { once: keys.flatMap((k) => [`after-${k}`, typedOnWeb(k)]) },
    );
  });

  it(`undo and redo on the iPad of a deletion over two and four blocks of every family while the browser types in the line below: ${order}`, async () => {
    const keys = keysOf(["d"]);
    const world = await pageOf(keys);
    const { w, ipad, pageId, pane, tab } = world;
    for (const k of keys) applied(EDITS.d.edit(pane, k));
    await w.converge(pageId, ipad, tab);
    // Each deletion is an undo step of its own.
    await atOnce(world, order, {
      onIpad: () => {
        for (const _ of keys) applied(onIpad.undo(pane));
      },
      onWeb: () => typeBelow(tab, keys, typedOnWeb),
    });
    await expectSame(
      world,
      withBelow(
        whole(keys, (k) => lines(k, ...texts(k))),
        (k) => ` ${typedOnWeb(k)}`,
      ),
      { once: keys.flatMap((k) => [...wordsOf(k), typedOnWeb(k)]) },
    );
    await atOnce(world, order, {
      onIpad: () => {
        for (const _ of keys) applied(onIpad.redo(pane));
      },
      onWeb: () => typeBelow(tab, keys, (k) => `wmore${k}`),
    });
    await expectSame(
      world,
      withBelow(
        whole(keys, (k) => EDITS.d.lines(k, () => "")),
        (k) => ` wmore${k} ${typedOnWeb(k)}`,
      ),
      { once: keys.flatMap((k) => [...wordsOf(k, insideWords(k)), typedOnWeb(k), `wmore${k}`]) },
    );
  });
}

// The view's own queue (Swift, without UIKit) between the person and the iPad's TypeScript: the only scenario here in
// which the view has not shown the browser's edit yet when the person selects and deletes.
it.skipIf(!hasSwift())(
  "a deletion over three lines waits in the iPad's view while the browser types in the middle one: it is refused, and made once the word shows",
  async () => {
    const world = await onePage(["above", "one", "two", "three", "below"].map(paragraph));
    const { w, ipad, pageId, pane, tab } = world;
    const input = startInput();
    onTestFinished(() => input.stop());
    const point = (needle, before) => {
      const { block, offset } = pane.find(needle, before);
      return { block: block.ref, offset };
    };
    const send = ({ revision, edits }) => pane.pane.receive({ type: "edits", revision, edits });
    let heard = pane.deliveries.length;
    /** The view takes every delivery that waits, in order, and sends what it answers with. Returns its refusals. */
    const arrive = async (time) => {
      const refusals = [];
      while (heard < pane.deliveries.length) {
        const answer = await input.ask({ deliver: pane.deliveries[heard++], time });
        refusals.push(...answer.refusals);
        if (answer.edits.length) send(answer);
      }
      return refusals;
    };
    /** A key at `caret` is on its way; meanwhile the person selects from "one" to "three" and deletes. */
    const keyThenDelete = async (caret, text, time, snapshot) => {
      const key = await input.ask({ snapshot, select: { from: caret, to: caret }, action: "text", text, time });
      expect(key.edits).toHaveLength(1);
      const deletion = await input.ask({ select: { from: point("one", false), to: point("three", true) }, action: "backward", time });
      expect(deletion.edits).toEqual([]);
      return key;
    };

    const { revision, blocks } = pane.view;
    const key = await keyThenDelete(point("above"), "!", 0, { revision, blocks });
    await tab.typeAt("two", " unseen");
    await w.converge(pageId, ipad, tab);
    send(key);
    expect(await arrive(0.1)).toEqual(["changed"]);
    await w.converge(pageId, ipad, tab);
    await expectSame(
      world,
      ["above!", "one", "two unseen", "three", "below"].map((line) => `paragraph: ${line}`),
      { once: ["unseen"] },
    );

    // The person sees the word now, and selects and deletes again; this time the browser types in the line below.
    const again = await keyThenDelete(point("above!"), "?", 10);
    await tab.typeAt("below", " beside");
    await w.converge(pageId, ipad, tab);
    send(again);
    expect(await arrive(10.1)).toEqual([]);
    await w.converge(pageId, ipad, tab);
    await expectSame(
      world,
      ["above!?", "onethree", "below beside"].map((line) => `paragraph: ${line}`),
      { once: ["beside"] },
    );
  },
);
