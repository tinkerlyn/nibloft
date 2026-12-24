import { expect, it } from "vitest";
import { pinnedFault } from "./expect.mjs";
import { shown } from "./model.mjs";
import {
  applied,
  atOnce,
  BROWSER_FIRST,
  everyFamily,
  expectSame,
  familiesOf,
  first,
  IPAD_FIRST,
  isList,
  lines,
  names,
  needs,
  onIpad,
  ORDERS,
  onWeb,
  sameEdit,
  second,
  typedOnIpad,
  typedOnWeb,
  whileOtherTypes,
  whole,
  words,
} from "./together.mjs";

// Edits that make a block's text anew somewhere else, which Yjs knows only as a deletion and a copy: Backspace at the
// start of a line, another block type, indent and outdent. Each is made on each side while the other types in the text
// that moves, in every block family it applies to, and in both orders of arrival (`atOnce`).
//
// The browser's edit arriving first: the iPad reads it before its own is sent and repairs what the move left behind
// (README, "Edits that move text"), so nothing is lost and nothing shows twice. The iPad's arriving first, while the
// browser is offline: whoever typed into the text the other side moved loses it, and the same edit on both sides leaves
// the text twice. The README records both under "What remains"; they are pinned here for every family.

/** The families whose first block takes another type, with the type and how the block shows then. */
const OTHER_TYPE = {
  par: ["heading2", "heading2", ["toggleHeading", { level: 2 }]],
  hec: ["paragraph", "paragraph", ["setParagraph"]],
  bul: ["paragraph", "paragraph", ["toggleBulletList"]],
  num: ["paragraph", "paragraph", ["toggleOrderedList"]],
  tod: ["paragraph", "paragraph", ["toggleTaskList"]],
  quo: ["heading1", "heading1 >1", ["toggleHeading", { level: 1 }]],
};
/** Into each kind of list, and back to a paragraph from each heading (`hec` above). */
const INTO_LISTS = {
  bullet: ["bullet @0 •", ["toggleBulletList"]],
  ordered: ["ordered @0 1.", ["toggleOrderedList"]],
  task: ["task @0 [ ]", ["toggleTaskList"]],
};
const name = (k) => k.slice(-3);
const moved = Object.keys(OTHER_TYPE).filter((k) => names.includes(k));

const retype = {
  families: moved,
  ipad: {
    edit: (pane, k) => onIpad.setType(pane, `alpha-${k}`, OTHER_TYPE[name(k)][0]),
    typing: (k) => `one-${k}`,
    lines: (k, typed) => [`${OTHER_TYPE[name(k)][1]}: alpha-${k} one-${k} ${typed} two-${k}`, lines(k, second(k))[0]],
  },
  web: {
    edit: (tab, k) => onWeb.command(tab, `alpha-${k}`, ...OTHER_TYPE[name(k)][2]),
    typing: (k) => `one-${k}`,
    lines: (k, typed) => [`${OTHER_TYPE[name(k)][1]}: alpha-${k} one-${k} ${typed} two-${k}`, lines(k, second(k))[0]],
  },
};
const intoList = ([type, [line, command]]) => ({
  families: ["par"],
  ipad: {
    edit: (pane, k) => onIpad.setType(pane, `alpha-${k}`, type),
    typing: (k) => `one-${k}`,
    lines: (k, typed) => [`${line}: alpha-${k} one-${k} ${typed} two-${k}`, lines(k, second(k))[0]],
  },
  web: {
    edit: (tab, k) => onWeb.command(tab, `alpha-${k}`, ...command),
    typing: (k) => `one-${k}`,
    lines: (k, typed) => [`${line}: alpha-${k} one-${k} ${typed} two-${k}`, lines(k, second(k))[0]],
  },
});
const typeChanges = [retype, ...Object.entries(INTO_LISTS).map(intoList)];

/**
 * Backspace at the start of the second line. In a list it takes the line out of its list, one level. In a quote the
 * iPad joins the two lines, and the browser takes the second out of the quote: a difference between the two, reported
 * in COVERAGE.md.
 */
const joined = (by) => (k, above, below) => {
  if (isList(k)) return [...lines(k, above), `${name(k) === "nes" ? "bullet @0 •" : "paragraph"}: ${below}`];
  return by === "web" && name(k) === "quo" ? [...lines(k, above), `paragraph: ${below}`] : lines(k, `${above}${below}`);
};
const join = (typing, texts) => ({
  ipad: { edit: (pane, k) => pane.joinBackward(`beta-${k}`), typing, lines: (k, typed) => joined("ipad")(k, ...texts(k, typed)) },
  web: { edit: (tab, k) => onWeb.press(tab, "Backspace", `beta-${k}`, { before: true }), typing, lines: (k, typed) => joined("web")(k, ...texts(k, typed)) },
});
const joinTypedBelow = join(
  (k) => `three-${k}`,
  (k, typed) => [first(k), `beta-${k} three-${k} ${typed} four-${k}`],
);
const joinTypedAbove = join(
  (k) => `one-${k}`,
  (k, typed) => [`alpha-${k} one-${k} ${typed} two-${k}`, second(k)],
);

const NESTED = { bul: "bullet @1 •", num: "ordered @1 1.", tod: "task @1 [ ]" };
const nested = (k, typed) => [lines(k, first(k))[0], `${NESTED[name(k)]}: beta-${k} three-${k} ${typed} four-${k}`];
const indent = {
  families: Object.keys(NESTED),
  ipad: { edit: (pane, k) => onIpad.item(pane, `beta-${k}`, "indent"), typing: (k) => `three-${k}`, lines: nested },
  web: { edit: (tab, k) => onWeb.press(tab, "Tab", `beta-${k}`), typing: (k) => `three-${k}`, lines: nested },
};
const lifted = (k, typed) => [lines(k, first(k))[0], `bullet @0 •: beta-${k} three-${k} ${typed} four-${k}`];
const outdent = {
  families: ["nes"],
  ipad: { edit: (pane, k) => onIpad.item(pane, `beta-${k}`, "outdent"), typing: (k) => `three-${k}`, lines: lifted },
  web: { edit: (tab, k) => onWeb.press(tab, "Shift+Tab", `beta-${k}`), typing: (k) => `three-${k}`, lines: lifted },
};

/** Every word typed into the moved text: `a`, `b`… is the edit, `i` or `w` who made it (`whileOtherTypes`). */
const typedInto = (...edits) =>
  edits.flatMap(({ families = names }, n) =>
    families.filter((k) => names.includes(k)).flatMap((k) => [typedOnWeb(`${"abcdef"[n]}i${k}`), typedOnIpad(`${"abcdef"[n]}w${k}`)]),
  );

const MOVES = {
  "Backspace at the start of a line": [joinTypedBelow],
  "another block type": typeChanges,
  "indent and outdent": [indent, outdent],
};
for (const [edit, edits] of Object.entries(MOVES)) {
  it(`${edit}, while the other side types in the text that moves, in every family: ${BROWSER_FIRST}`, needs(familiesOf(edits)), async () => {
    expect(await whileOtherTypes(BROWSER_FIRST, ...edits)).toEqual([]);
  });

  it.fails(
    `FAULT: ${edit}, while the other side types in the text that moves, in every family: ${IPAD_FIRST} (README, What remains: "The window. ... The web has the same window for its own joins.")`,
    needs(familiesOf(edits)),
    pinnedFault(
      {
        what: "what one side typed into the text the other side moved, neither having read the other's edit, is gone on every side",
        correct: [],
        observed: typedInto(...edits),
      },
      async (check) => check(await whileOtherTypes(IPAD_FIRST, ...edits)),
    ),
  );
}

for (const order of ORDERS) {
  it(`Backspace at the start of a line, while the other side types in the line above, in every family: ${order}`, async () => {
    expect(await whileOtherTypes(order, joinTypedAbove)).toEqual([]);
  });

  // A heading's level and a to-do's check are attributes: the block and its text stay where they are.
  it(`another heading level and a to-do checked, while the other side types in the block: ${order}`, needs(["hea", "heb", "hec", "tod"]), async () => {
    const LEVELS = { hea: 2, heb: 3, hec: 1 };
    const levelled = (k, typed) => [`heading${LEVELS[name(k)]}: alpha-${k} one-${k} ${typed} two-${k}`, lines(k, second(k))[0]];
    const checked = (k, typed) => [`task @0 [x]: alpha-${k} one-${k} ${typed} two-${k}`, lines(k, second(k))[0]];
    const level = {
      families: Object.keys(LEVELS),
      ipad: { edit: (pane, k) => onIpad.setType(pane, `alpha-${k}`, `heading${LEVELS[name(k)]}`), typing: (k) => `one-${k}`, lines: levelled },
      web: {
        edit: (tab, k) => onWeb.command(tab, `alpha-${k}`, "toggleHeading", { level: LEVELS[name(k)] }),
        typing: (k) => `one-${k}`,
        lines: levelled,
      },
    };
    const check = {
      families: ["tod"],
      ipad: { edit: (pane, k) => onIpad.item(pane, `alpha-${k}`, "toggleTask"), typing: (k) => `one-${k}`, lines: checked },
      web: { edit: (tab, k) => onWeb.toggle(tab, `alpha-${k}`), typing: (k) => `one-${k}`, lines: checked },
    };
    expect(await whileOtherTypes(order, level, check)).toEqual([]);
  });

  it(`both sides check the same to-do and set the same heading level: ${order}`, needs(["hea", "heb", "tod"]), async () => {
    const check = {
      families: ["tod"],
      ipad: (pane, k) => onIpad.item(pane, `alpha-${k}`, "toggleTask"),
      web: (tab, k) => onWeb.toggle(tab, `alpha-${k}`),
      lines: (k) => [`task @0 [x]: ${first(k)}`, lines(k, second(k))[0]],
    };
    const level = {
      families: ["hea", "heb"],
      ipad: (pane, k) => onIpad.setType(pane, `alpha-${k}`, "heading3"),
      web: (tab, k) => onWeb.command(tab, `alpha-${k}`, "toggleHeading", { level: 3 }),
      lines: (k) => [`heading3: ${first(k)}`, lines(k, second(k))[0]],
    };
    expect(await sameEdit(order, check, level)).toEqual([]);
  });
}

// The iPad has no way to reorder blocks. The browser's Mod+Shift+Arrow moves the second line above the first (a quote
// moves as a whole and is left out). For list items y-prosemirror writes each item's new text into the item that was
// there, so what the iPad typed stays with the item it was typed in, which now holds the other line's text: it shows
// once, at the start of that line, not where it was typed. That place is not asserted (COVERAGE.md, "Findings").
const movable = names.filter((k) => k !== "quo");
it.each(ORDERS)(
  "the browser moves a line above the one before it while the iPad types in it, in every family but quotes: %s",
  needs(movable),
  async (order) => {
    const keys = movable;
    const world = await everyFamily(keys);
    const { pane, tab } = world;
    await atOnce(world, order, {
      onIpad: () => {
        for (const k of keys) applied(pane.typeAt(`three-${k}`, ` ${typedOnIpad(k)}`));
      },
      onWeb: async () => {
        for (const k of keys) await onWeb.press(tab, "ControlOrMeta+Shift+ArrowUp", `beta-${k}`, { before: true });
      },
    });
    const display = shown(pane.blocks());
    const placed = display.map((line) => line.replace(/ iwords(bul|num|nes|tod)/, ""));
    expect(placed).toEqual(whole(keys, (k) => lines(k, isList(k) ? second(k) : `beta-${k} three-${k} ${typedOnIpad(k)} four-${k}`, first(k))));
    await expectSame(world, display, { once: [...words(keys), ...keys.map(typedOnIpad)] });
  },
);

/** The same edit on both sides: each of the two makes a copy of the text, and one copy has to go. */
const SAME = [
  {
    ipad: (pane, k) => pane.joinBackward(`beta-${k}`),
    web: (tab, k) => onWeb.press(tab, "Backspace", `beta-${k}`, { before: true }),
    // The browser's edit stays, as the first to arrive: it takes the line out of the quote.
    lines: (k) => joined("web")(k, first(k), second(k)),
  },
  {
    families: moved,
    ipad: (pane, k) => onIpad.setType(pane, `alpha-${k}`, OTHER_TYPE[name(k)][0]),
    web: (tab, k) => onWeb.command(tab, `alpha-${k}`, ...OTHER_TYPE[name(k)][2]),
    lines: (k) => [`${OTHER_TYPE[name(k)][1]}: ${first(k)}`, lines(k, second(k))[0]],
  },
  {
    families: Object.keys(NESTED),
    ipad: (pane, k) => onIpad.item(pane, `beta-${k}`, "indent"),
    web: (tab, k) => onWeb.press(tab, "Tab", `beta-${k}`),
    lines: (k) => [lines(k, first(k))[0], `${NESTED[name(k)]}: ${second(k)}`],
  },
  {
    families: ["nes"],
    ipad: (pane, k) => onIpad.item(pane, `beta-${k}`, "outdent"),
    web: (tab, k) => onWeb.press(tab, "Shift+Tab", `beta-${k}`),
    lines: (k) => [lines(k, first(k))[0], `bullet @0 •: ${second(k)}`],
  },
];
it(`both sides make the same edit that moves text, in every family, and the text stays once: ${BROWSER_FIRST}`, async () => {
  expect(await sameEdit(BROWSER_FIRST, ...SAME)).toEqual([]);
});

const enterInList = {
  families: names.filter(isList),
  ipad: (pane, k) => pane.splitAt(`alpha-${k}`),
  web: (tab, k) => onWeb.press(tab, "Enter", `alpha-${k}`),
  lines: () => [],
};
const twice = (text) => (k) =>
  text(k)
    .split(" ")
    .map((word) => [word, 2]);
const keysOf = (letter, families) => families.filter((k) => names.includes(k)).map((k) => `${letter}s${k}`);
it.fails(
  `FAULT: both sides make the same edit that moves text, in every family: ${IPAD_FIRST} (README, What remains: "A browser that edits without reading while the iPad moves the same text: both moves apply, and text can show twice or go.")`,
  pinnedFault(
    {
      what: "the text both sides moved without having read each other's edit shows twice on every side",
      correct: [],
      observed: [
        ...keysOf("a", names).flatMap(twice(second)),
        ...keysOf("b", moved).flatMap(twice(first)),
        ...keysOf("c", Object.keys(NESTED)).flatMap(twice(second)),
        ...keysOf("d", ["nes"]).flatMap(twice(second)),
        ...keysOf("e", names.filter(isList)).flatMap(twice((k) => `one-${k} two-${k}`)),
      ],
    },
    async (check) => check(await sameEdit(IPAD_FIRST, ...SAME, enterInList)),
  ),
);
