import { expect, it, onTestFinished } from "vitest";
import { blockText } from "../../../src/document/input/protocol";
import { hasSwift } from "../../ink/swift";
import { startInput } from "../input/swift";
import { pinnedFault } from "./expect.mjs";
import { paragraph } from "./harness.mjs";
import { elementsNamed, merged, shown } from "./model.mjs";
import {
  applied,
  atOnce,
  BROWSER_FIRST,
  copiedOnIpad,
  emptyLine,
  expectSame,
  FAMILIES,
  family,
  IPAD_FIRST,
  isCode,
  isList,
  lines,
  names,
  onePage,
  ORDERS,
  onIpad,
  onWeb,
  PYTHON,
  rangeNames,
  typedOnIpad,
  typedOnWeb,
  whole,
} from "./together.mjs";
import { inside, keysOf, last, NAMES, pageOf as groupsOf, size, texts, typeBelow, withBelow, wordsOf } from "./ranges.mjs";

// The iPad deletes, types over, cuts, pastes over or formats a selection of two and of four blocks, in every block family it
// edits, while the browser types in the first, a middle and the last of these blocks and in the line below, neither having
// seen the other's edit, in both orders of arrival (`atOnce`). A cut reaches the iPad's TypeScript as a deletion: the view
// puts the copy on the pasteboard first.

/** The page, with what each paste of copied lines takes along. */
const pageOf = async (keys) => {
  const world = await groupsOf(keys);
  const pasted = keys.filter((k) => editOf(k)?.copies);
  return { ...world, copied: pasted.length ? await copiedOnIpad(world, pasted, (k) => editOf(k).copies(k), "ibold") : {} };
};
const typedAt = (k, place) => `${typedOnWeb(k)}${place}`;
/** What `inside` takes away. */
const insideWords = (k) => texts(k).join(" ").split(" ").slice(1, -1);
/** The kept part of the last line, and what the browser typed at its end if that is kept as well. */
const tail = (k, typed) => `${last(k)}end-${k}${typed("last")}`;
const head = (k, typed) => `alpha-${k}${typed("first")}`;
/** What the browser types at a place. A space goes before the word but in the first line, whose next character is one: the web would keep the other of the two. */
const pressed = (k, place) => `${place === "first" ? "+" : " "}${typedAt(k, place)}`;

/** A copied word in bold, which code takes as plain text. */
const boldIn = (k) => (isCode(k) ? `ibold${k}` : `[ibold${k}]{bold}`);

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
  // Each further line as if Enter had been pressed in the middle of the line, as text follows it: the same kind of block,
  // or a line of the same code.
  q: {
    edit: (pane, k) => pane.batch([{ type: "paste", range: inside(pane, k), text: ` ipaste${k}\nisecond${k}\nithird${k} ` }]),
    own: (k) => [`ipaste${k}`, `isecond${k}`, `ithird${k}`],
    lines: (k, typed) => {
      const all = [`${head(k, typed)} ipaste${k}`, `isecond${k}`, `ithird${k} ${tail(k, typed)}`];
      return isCode(k) ? lines(k, all.join("\u2028")) : lines(k, ...all);
    },
  },
  // What was copied from lines of the same family, with its structure: in part of a line, and three lines, with bold in both.
  s: {
    copies: (k) => [`from${k} ibold${k} to${k}`],
    edit: (pane, k, copied) => pane.batch([{ type: "paste", range: inside(pane, k), ...copied }]),
    own: (k) => [`ibold${k}`],
    lines: (k, typed) => lines(k, `${head(k, typed)} ${boldIn(k)} ${tail(k, typed)}`),
  },
  u: {
    copies: (k) => [`from${k} ipaste${k}`, `ibold${k}`, `ithird${k} to${k}`],
    edit: (pane, k, copied) => pane.batch([{ type: "paste", range: inside(pane, k), ...copied }]),
    own: (k) => [`ipaste${k}`, `ibold${k}`, `ithird${k}`],
    lines: (k, typed) => {
      const all = [`${head(k, typed)} ipaste${k}`, boldIn(k), `ithird${k} ${tail(k, typed)}`];
      return isCode(k) ? lines(k, all.join("\u2028")) : lines(k, ...all);
    },
  },
  // Three words in one line, each with the ending every word of the group has.
  r: {
    edit: (pane, k) => pane.batch([{ type: "paste", range: inside(pane, k), text: ` ${EDITS.r.own(k).join(" ")} ` }]),
    own: (k) => [`ipaste${k}`, `isecond${k}`, `ithird${k}`],
  },
};
const editOf = (k) => EDITS[k[1]];

/** Every group of `keys`: the iPad's edit, and the browser's typing at `places` of it. Returns what the browser typed. */
async function bothEdit(world, order, keys, places) {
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
      for (const k of keys) applied(editOf(k).edit(pane, k, world.copied[k]));
    },
    onWeb: async () => {
      for (const { needle, text } of typing) await tab.typeAt(needle, text);
    },
  });
  return typing;
}

/**
 * `bothEdit`, after which all that `expectSame` holds, holds for the text that is on the page. Returns the typed words
 * that are nowhere.
 */
async function whileBrowserTypes(order, keys, places) {
  const world = await pageOf(keys);
  const typing = await bothEdit(world, order, keys, places);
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

const ACTIONS = {
  "deletes or cuts": ["d"],
  "types over": ["t"],
  "pastes one line over": ["p"],
  "pastes three lines over": ["q"],
  "pastes part of a copied line over": ["s"],
  "pastes three copied lines over": ["u"],
};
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
// The iPad compares the text of an edit it has just made to tell what the edit moved, and takes the words pasted here for
// the ones they share letters with. Three lines go into code in one edit; between paragraphs, only one line does.
// By the group's key, the two halves of the pasted word the browser's ends up in.
const SPLIT = { "4rpar": ["ithird", "4rpar"], "4qcod": ["isecond", "4qcod"], "4ucod": ["ibold", "4ucod"], "4ubul": ["i", "bold4ubul"] };
const MISTAKEN = Object.keys(SPLIT).filter((k) => rangeNames.includes(k.slice(-3)));
for (const [order, places] of [
  [BROWSER_FIRST, ["middle"]],
  [IPAD_FIRST, ["middle", "last"]],
]) {
  const keys = keysOf(ALL).filter((k) => order === IPAD_FIRST || !MISTAKEN.includes(k));
  // Of three copied lines the last goes before what is left of the last block, which stays where it is with what was typed
  // in it. In code they are plain text, and the rest of the line moves up behind them.
  const stays = (k, place) => (place === "middle" ? size(k) === 2 : k[1] === "u" && !isCode(k));
  const typedIn = (place) => keys.filter((k) => !stays(k, place)).map((k) => typedAt(k, place));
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

it.skipIf(!MISTAKEN.length).fails(
  `FAULT: the iPad pastes words that end like the text they replace while the browser types in a middle block: ${BROWSER_FIRST} (README, Not yet supported: "What someone else types in a paragraph that a deletion across blocks removes at the same moment goes with it")`,
  pinnedFault(
    {
      what: "the browser's word stays, inside a pasted one",
      correct: [],
      observed: MISTAKEN.map((k) => SPLIT[k].join(`${typedAt(k, "middle")} `)),
    },
    async (check) => {
      const world = await pageOf(MISTAKEN);
      await bothEdit(world, BROWSER_FIRST, MISTAKEN, ["middle"]);
      const { server: text, ...sides } = await world.w.observe(world.pageId, world.ipad, world.pane, world.tab);
      for (const side of ["stored", "browser", "ipadModel", "replica"]) expect(sides[side], side).toBe(text);
      check(
        MISTAKEN.filter((k) => !EDITS[k[1]].own(k).every((word) => text.split(/\s/).includes(word))).map(
          (k) => text.match(`\\S*${typedAt(k, "middle")} \\S*`)?.[0],
        ),
      );
    },
  ),
);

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
          const [from, to] = [pane.find(`alpha-${k}`).block, pane.find(`${last(k)}end-${k}`).block];
          applied(pane.batch([{ type: "delete", range: { from: { block: from.ref, offset: 0 }, to: { block: to.ref, offset: blockText(to).length } } }]));
        }
      },
      onWeb: () => typeBelow(tab, keys, typedOnWeb),
    });
    await expectSame(
      world,
      withBelow(
        // One empty line stays, but of a list whose every item goes nothing does, as on the web.
        whole(keys, (k) => (isList(k) ? [] : [emptyLine(k)])),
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

const HREF = "https://example.com/one";
/** The iPad's marks over `inside`, by a letter of the group's key: the edit, and how the iPad shows the mark. */
const MARKS = {
  b: { edit: (pane, k) => pane.batch([{ type: "toggleMark", range: inside(pane, k), mark: { type: "bold" } }]), label: "bold" },
  l: { edit: (pane, k) => pane.batch([{ type: "setLink", range: inside(pane, k), href: HREF }]), label: `link(${HREF})` },
};
const markOf = (k) => MARKS[k[1]];
/** Every family but code, which takes no marks. */
const markedKeys = (edits, sizes) => keysOf(edits, sizes).filter((k) => names.includes(k.slice(-3)));
/** The browser types after the middle word of the first, a middle and the last line of a group, inside the marked text: a "+" first, as the web would keep the other of two spaces. */
const PLACES = (k) => (size(k) > 2 ? ["alpha", "gamma", last(k)] : ["alpha", last(k)]);
const typeInside = async (tab, keys, word) => {
  for (const k of keys) for (const name of PLACES(k)) await tab.typeAt(`${name}mid-${k}`, `+${word}${name}${k}`);
};
/** A group's lines with the words typed in them, marked from after the first word to before the last one, or not at all. */
const markedLines = (k, typed, label) =>
  lines(
    k,
    ...NAMES.slice(0, size(k)).map((name, n, all) => {
      const more = PLACES(k).includes(name) ? typed.map((word) => `+${word}${name}${k}`).join("") : "";
      const [start, middle, end] = [`${name}-${k}`, ` ${name}mid-${k}${more} `, `${name}end-${k}`];
      if (!label) return start + middle + end;
      if (n === 0) return `${start}[${middle}${end}]{${label}}`;
      return n === all.length - 1 ? `[${start}${middle}]{${label}}${end}` : `[${start}${middle}${end}]{${label}}`;
    }),
  );
/** Everything `expectSame` holds, of a page of groups that `line` gives with the words of `typed` in them. */
async function expectMarked(world, keys, typed, label) {
  const { pane } = world;
  expect(merged(shown(pane.blocks()))).toEqual(
    withBelow(
      whole(keys, (k) => markedLines(k, typed, label(k))),
      (k) => typed.map((word) => ` ${word}${k}`).join(""),
    ),
  );
  await expectSame(world, shown(pane.blocks()), {
    once: keys.flatMap((k) => [...wordsOf(k), ...typed.flatMap((word) => [`${word}${k}`, ...PLACES(k).map((name) => `${word}${name}${k}`)])]),
  });
}
/** The browser's typing in every group and in the line below it. */
const typeEverywhere = async (tab, keys, word) => {
  await typeInside(tab, keys, word);
  for (const k of keys) await tab.typeAt(`after-${k}`, ` ${word}${k}`);
};

for (const [what, letter] of Object.entries({
  "makes the text of two and four blocks of every family bold": "b",
  "links the text of two and four blocks of every family": "l",
})) {
  it.each(ORDERS)(`the iPad ${what} while the browser types in the first, a middle and the last one and in the line below: %s`, async (order) => {
    const keys = markedKeys([letter]);
    const world = await pageOf(keys);
    const { pane, tab } = world;
    await atOnce(world, order, {
      onIpad: () => {
        for (const k of keys) applied(markOf(k).edit(pane, k));
      },
      onWeb: () => typeEverywhere(tab, keys, "wone"),
    });
    // What the browser typed between marked words is marked with them.
    await expectMarked(world, keys, ["wone"], (k) => markOf(k).label);
  });
}

it.each(ORDERS)(
  "bold over four blocks of every family is taken off, undone and redone on the iPad while the browser types in the first, a middle and the last one: %s",
  async (order) => {
    const keys = markedKeys(["b"], [4]);
    const world = await pageOf(keys);
    const { w, ipad, pageId, pane, tab } = world;
    for (const k of keys) applied(MARKS.b.edit(pane, k));
    await w.converge(pageId, ipad, tab);
    await expectMarked(world, keys, [], () => "bold");
    // All of it is bold, so the same command takes it off. Each is an undo step of its own.
    const steps = [
      [(k) => MARKS.b.edit(pane, k), "wone", undefined],
      [() => onIpad.undo(pane), "wtwo", "bold"],
      [() => onIpad.redo(pane), "wsix", undefined],
    ];
    const typed = [];
    for (const [edit, word, label] of steps) {
      await atOnce(world, order, {
        onIpad: () => {
          for (const k of keys) applied(edit(k));
        },
        onWeb: () => typeEverywhere(tab, keys, word),
      });
      typed.unshift(word);
      await expectMarked(world, keys, typed, () => label);
    }
  },
);

// The web's editor drops a code block that holds a mark, for everyone: the iPad's marks pass over code.
it.skipIf(!rangeNames.includes("cod")).each(ORDERS)(
  "the iPad makes lines bold and links them, with code between them and at their end, while the browser types in that code: %s",
  async (order) => {
    const keys = ["bcod", "lcod"];
    const code = (name, k) => family(k).group([`${name}-${k}`])[0];
    const world = await onePage(
      keys.flatMap((k) => [paragraph(`alpha-${k} alphaend-${k}`), code("inner", k), paragraph(`beta-${k}`), code("outer", k), paragraph(`after-${k}`)]),
    );
    const { w, ipad, pageId, pane, tab } = world;
    const over = (k) => {
      const [from, to] = [pane.find(`alpha-${k}`), pane.find(`outer-${k}`, true)];
      return { from: { block: from.block.ref, offset: from.offset }, to: { block: to.block.ref, offset: to.offset } };
    };
    const edits = {
      bcod: { edit: (k) => ({ type: "toggleMark", range: over(k), mark: { type: "bold" } }), label: "bold" },
      lcod: { edit: (k) => ({ type: "setLink", range: over(k), href: HREF }), label: `link(${HREF})` },
    };
    const pageWith = (typed, marked) =>
      keys.flatMap((k) => {
        const mark = (text) => (marked ? `[${text}]{${edits[k].label}}` : text);
        return [
          `paragraph: alpha-${k}${mark(` alphaend-${k}`)}`,
          ...lines(k, `inner-${k}${typed}`),
          `paragraph: ${mark(`beta-${k}`)}`,
          ...lines(k, `outer-${k}${typed}`),
          `paragraph: after-${k}`,
        ];
      });
    const words = ["alpha", "alphaend", "inner", "beta", "outer", "after"];
    const same = async (typed, marked) => {
      expect(merged(shown(pane.blocks()))).toEqual(pageWith(typed, marked));
      await expectSame(world, shown(pane.blocks()), { once: keys.flatMap((k) => words.map((word) => `${word}-${k}`)) });
      expect((await tab.blocks()).filter(([name]) => name === "codeBlock")).toHaveLength(2 * keys.length);
    };
    await atOnce(world, order, {
      onIpad: () => {
        for (const k of keys) applied(pane.batch([edits[k].edit(k)]));
      },
      onWeb: async () => {
        for (const k of keys) for (const name of ["inner", "outer"]) await tab.typeAt(`${name}-${k}`, "+one");
      },
    });
    await same("+one", true);
    // The code is still the browser's to write in; and off again, by the same command: the code does not count.
    for (const k of keys) for (const name of ["inner", "outer"]) await tab.typeAt(`${name}-${k}+one`, "+two");
    await w.converge(pageId, ipad, tab);
    applied(pane.batch([edits.bcod.edit("bcod")]));
    applied(pane.batch([{ type: "setLink", range: over("lcod"), href: null }]));
    await w.converge(pageId, ipad, tab);
    await same("+one+two", false);
  },
);

/** The iPad marks four lines while the browser gives the third one another type. Returns the groups whose mark is lost there. */
async function markWhileBrowserMoves(order) {
  const keys = ["4bpar", "4lpar"];
  const world = await pageOf(keys);
  const { pane, tab } = world;
  await atOnce(world, order, {
    onIpad: () => {
      for (const k of keys) applied(markOf(k).edit(pane, k));
    },
    onWeb: async () => {
      for (const k of keys) await onWeb.command(tab, `gamma-${k}`, "toggleHeading", { level: 2 });
    },
  });
  const display = merged(shown(pane.blocks()));
  const lineOf = (k) => `gamma-${k} gammamid-${k} gammaend-${k}`;
  const lost = keys.filter((k) => !display.includes(`heading2: [${lineOf(k)}]{${markOf(k).label}}`));
  expect(display).toEqual(
    whole(keys, (k) =>
      markedLines(k, [], markOf(k).label).map((line, n) => {
        if (n !== 2) return line;
        return lost.includes(k) ? `heading2: ${lineOf(k)}` : line.replace("paragraph", "heading2");
      }),
    ),
  );
  await expectSame(world, shown(pane.blocks()), { once: keys.flatMap((k) => wordsOf(k)) });
  return lost;
}
for (const order of ORDERS)
  it.fails(
    `FAULT: the iPad makes four lines bold, or links them, while the browser makes one of them a heading: ${order} (README, Not yet supported: "The iPad's formatting is lost when a browser moves its line")`,
    pinnedFault(
      { what: "the one line the browser moved is without the mark on every side, and the text is there once", correct: [], observed: ["4bpar", "4lpar"] },
      async (check) => check(await markWhileBrowserMoves(order)),
    ),
  );

// From a line of text into code and from code into a line of text, past a code block that goes. Where the range starts
// decides, as in the web's editor: code stays code, in its box, and takes the rest of the line; a line takes the rest of
// the code, with a hard break for each newline. A range from the very start of a line leaves the code it ends in as it is.
const [HEAD, TAIL] = [(k) => `lfirst${k} lgone${k}`, (k) => `lcut${k} llast${k}`];
const program = (k) => `cone${k}\n\tctwo${k} cgone${k}\ncmid${k} cthree${k}\n\n\tcfour${k}\ncfive${k}`;
const codeBlock = (text) => ({ type: "codeBlock", attrs: PYTHON, content: [{ type: "text", text }] });
const between = (k) => codeBlock(`cbetween${k}\nx`);
const CROSSING = {
  into: {
    group: (k) => [paragraph(HEAD(k)), between(k), codeBlock(program(k))],
    range: (k) => [`lfirst${k}`, `cthree${k}`],
    kept: (k, typed) => [`lfirst${k}${typed("first")}`, `cthree${k}\n\n\tcfour${k}\ncfive${k}${typed("last")}`],
    last: (k) => `cfive${k}`,
    shows: (texts) => texts.map((text) => `paragraph: ${text}`),
  },
  start: {
    group: (k) => [paragraph(HEAD(k)), between(k), codeBlock(program(k))],
    range: (k) => [undefined, `cthree${k}`],
    kept: (k, typed) => ["", `cthree${k}\n\n\tcfour${k}\ncfive${k}${typed("last")}`],
    last: (k) => `cfive${k}`,
    // Something typed or pasted takes the place of the line's text, so only a deletion takes the line along.
    edits: ["d"],
    shows: (texts) => [`codeBlock (Python): ${texts.join("\n")}`],
  },
  outof: {
    group: (k) => [codeBlock(program(k)), between(k), paragraph(TAIL(k))],
    range: (k) => [`ctwo${k}`, `llast${k}`],
    kept: (k, typed) => [`cone${k}\n\tctwo${k}${typed("first")}`, `llast${k}${typed("last")}`],
    last: (k) => `llast${k}`,
    shows: (texts) => [`codeBlock (Python): ${texts.join("\n")}`],
  },
};
const PUT = { d: () => "", t: (k) => typedOnIpad(k), p: (k) => `ione${k}`, q: (k) => `ipaste${k}\n\tisecond${k}\nithird${k}` };
for (const order of ORDERS) {
  const places = order === BROWSER_FIRST ? ["first", "last", "beside"] : ["first", "beside"];
  it(`the iPad deletes, types over and pastes over a range that starts or ends inside code, whose line breaks stay, while the browser types in the ${places.join(", ").replace("beside", "line below")}: ${order}`, async () => {
    const groups = Object.entries(CROSSING).flatMap(([name, crossing]) =>
      (crossing.edits ?? Object.keys(PUT)).map((edit) => ({ ...crossing, name, edit, k: `${edit}${name}` })),
    );
    const world = await onePage(groups.flatMap(({ k, group }) => [...group(k), paragraph(`after-${k}`)]));
    const { w, pageId, pane, tab } = world;
    /** What the browser types at a place of a group, where that place stays and it types there in this order. */
    const typed = (name, k) => (place) => (places.includes(place) && !(name === "start" && place === "first") ? pressed(k, place) : "");
    await atOnce(world, order, {
      onIpad: () => {
        for (const { k, edit, range: ends } of groups) {
          const [from, to] = ends(k);
          const start = from ? pane.find(from) : { ...pane.find(`lfirst${k}`), offset: 0 };
          const end = pane.find(to, true);
          const range = { from: { block: start.block.ref, offset: start.offset }, to: { block: end.block.ref, offset: end.offset } };
          const text = PUT[edit](k);
          applied(pane.batch([edit === "d" ? { type: "delete", range } : { type: edit === "t" ? "replace" : "paste", range, text }]));
        }
      },
      onWeb: async () => {
        for (const { name, k, range, last } of groups) {
          const at = { first: range(k)[0], last: last(k), beside: `after-${k}` };
          for (const place of places) if (typed(name, k)(place)) await tab.typeAt(at[place], typed(name, k)(place));
        }
      },
    });
    /** Each group's text after the edit, a line break of any kind as a newline character. */
    const result = ({ name, k, edit, kept }) => kept(k, typed(name, k)).join(PUT[edit](k));
    const pasted = (group) => (group.name === "into" && group.edit === "q" ? 2 : 0);
    const texts = (group) => {
      const all = result(group).split("\n");
      // In a line of text, each further line of the paste is a line of its own.
      return [...all.slice(0, pasted(group)), all.slice(pasted(group)).join("\n")];
    };
    await expectSame(
      world,
      groups.flatMap((group) => [
        ...group.shows(texts(group)).map((line) => line.replaceAll("\n", "\u2028")),
        `paragraph: after-${group.k}${typed(group.name, group.k)("beside")}`,
      ]),
      { once: groups.flatMap((group) => [...result(group).split(/\s+/).filter(Boolean), `after-${group.k}`]) },
    );
    // The body itself: code holds newline characters and keeps its attributes, a line of text holds hard breaks.
    const body = w.serverDoc(pageId).getXmlFragment("default").toString();
    expect(body).not.toContain("\u2028");
    const inCode = groups.filter(({ name }) => name !== "into");
    const codes = elementsNamed(w.serverDoc(pageId), "codeBlock");
    expect(codes.map((node) => node.toArray().map(String).join(""))).toEqual(inCode.map(result));
    expect(codes.map((node) => [node.getAttribute("language"), node.getAttribute("wrap")])).toEqual(inCode.map(() => Object.values(PYTHON)));
    const breaks = groups.filter(({ name }) => name === "into").flatMap((group) => texts(group).map((text) => text.split("\n").length - 1));
    const linesOfText = elementsNamed(w.serverDoc(pageId), "paragraph").filter((node) => !node.toString().includes("after-"));
    expect(linesOfText.map((node) => node.toArray().filter(({ nodeName }) => nodeName === "hardBreak").length)).toEqual(breaks);
    for (const node of linesOfText) expect(node.toString()).not.toContain("\n");
  });
}

// The view's own queue (Swift, without UIKit) between the person and the iPad's TypeScript: the only scenario here in
// which the view has not shown the browser's edit yet when the person selects and gives the command.
const WAITING = {
  "a deletion": { action: "backward", refused: ["one", "two unseen", "three"], made: ["onethree"] },
  // The mark goes from after "one" to before "three", which leaves the line between them.
  bold: { action: "bold", refused: ["one", "two unseen", "three"], made: ["one", "[two unseen]{bold}", "three"] },
};
it.skipIf(!hasSwift()).each(Object.keys(WAITING))(
  "%s over three lines waits in the iPad's view while the browser types in the middle one: it is refused, and made once the word shows",
  async (name) => {
    const { action, refused, made } = WAITING[name];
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
    /** A key at `caret` is on its way; meanwhile the person selects from "one" to "three" and gives the command. */
    const keyThenCommand = async (caret, text, time, snapshot) => {
      const key = await input.ask({ snapshot, select: { from: caret, to: caret }, action: "text", text, time });
      expect(key.edits).toHaveLength(1);
      const command = await input.ask({ select: { from: point("one", false), to: point("three", true) }, action, time });
      expect(command.edits).toEqual([]);
      return key;
    };

    const { revision, blocks } = pane.view;
    const key = await keyThenCommand(point("above"), "!", 0, { revision, blocks });
    await tab.typeAt("two", " unseen");
    await w.converge(pageId, ipad, tab);
    send(key);
    expect(await arrive(0.1)).toEqual(["changed"]);
    await w.converge(pageId, ipad, tab);
    await expectSame(
      world,
      ["above!", ...refused, "below"].map((line) => `paragraph: ${line}`),
      { once: ["unseen"] },
    );

    // The person sees the word now, and selects and gives the command again; this time the browser types in the line below.
    const again = await keyThenCommand(point("above!"), "?", 10);
    await tab.typeAt("below", " beside");
    await w.converge(pageId, ipad, tab);
    send(again);
    expect(await arrive(10.1)).toEqual([]);
    await w.converge(pageId, ipad, tab);
    await expectSame(
      world,
      ["above!?", ...made, "below beside"].map((line) => `paragraph: ${line}`),
      { once: ["beside"] },
    );
  },
);
