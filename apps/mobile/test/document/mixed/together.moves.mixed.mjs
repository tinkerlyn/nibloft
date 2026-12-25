import { expect, it } from "vitest";
import { pinnedFault } from "./expect.mjs";
import { statuses } from "./families.mjs";
import { paragraph } from "./harness.mjs";
import { shown } from "./model.mjs";
import {
  allNames,
  applied,
  atOnce,
  BROWSER_FIRST,
  everyFamily,
  expectSame,
  FAMILIES,
  familiesOf,
  first,
  group,
  IPAD_FIRST,
  isList,
  lines,
  names,
  needs,
  onePage,
  onIpad,
  ORDERS,
  onWeb,
  sameEdit,
  second,
  typedOnIpad,
  typedOnWeb,
  unnumbered,
  whileIpadOnlyTypes,
  whileOtherTypes,
  whole,
  words,
} from "./together.mjs";

// Edits that make a block's text anew somewhere else, which Yjs knows only as a deletion and a copy: Backspace at the
// start of a line, another block type, indent and outdent, into a callout and out of it. Each is made on each side while the other types in the text
// that moves, in every block family it applies to, and in both orders of arrival (`atOnce`).
//
// The browser's edit arriving first: the iPad reads it before its own is sent and repairs what the move left behind
// (README, "Edits that move text"), so nothing is lost and nothing shows twice. The iPad's arriving first, while the
// browser is offline: whoever typed into the text the other side moved loses it, and the same edit on both sides leaves
// the text twice. The README records both under "What remains"; they are pinned here for every family.
//
// The iPad has no way to reorder blocks; the browser's Mod+Shift+Arrow does, and is held at the end of this file.

/** The families whose first block takes another type, with the type and how the block shows then. */
const OTHER_TYPE = {
  par: ["heading2", "heading2", ["toggleHeading", { level: 2 }]],
  hec: ["paragraph", "paragraph", ["setParagraph"]],
  bul: ["paragraph", "paragraph", ["toggleBulletList"]],
  num: ["paragraph", "paragraph", ["toggleOrderedList"]],
  tod: ["paragraph", "paragraph", ["toggleTaskList"]],
  quo: ["heading1", "heading1 >1", ["toggleHeading", { level: 1 }]],
  cal: ["heading3", "heading3 ~🧭/blue", ["toggleHeading", { level: 3 }]],
  hli: ["paragraph", "paragraph @0 +", ["setParagraph"]],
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
 * iPad joins the two lines, and the browser takes the second out of the quote: a known difference, stated in
 * parity.mixed.mjs.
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

/** One level deeper, for items of the outer list and (`nes`, `nnu`, `nto`) for items already one level deep. */
const NESTED = { bul: "bullet @1 •", num: "ordered @1 1.", tod: "task @1 [ ]", nes: "bullet @2 •", nnu: "ordered @2 1.", nto: "task @2 [ ]" };
const nested = (k, typed) => [lines(k, first(k))[0], `${NESTED[name(k)]}: beta-${k} three-${k} ${typed} four-${k}`];
const indent = {
  families: Object.keys(NESTED),
  ipad: { edit: (pane, k) => onIpad.item(pane, `beta-${k}`, "indent"), typing: (k) => `three-${k}`, lines: nested },
  web: { edit: (tab, k) => onWeb.press(tab, "Tab", `beta-${k}`), typing: (k) => `three-${k}`, lines: nested },
};
/** One level less deep: an item of the outer list leaves it. */
const LIFTED = { bul: "paragraph", num: "paragraph", tod: "paragraph", nes: "bullet @0 •", nnu: "ordered @0 2.", nto: "task @0 [ ]" };
const lifted = (k, typed) => [lines(k, first(k))[0], `${LIFTED[name(k)]}: beta-${k} three-${k} ${typed} four-${k}`];
const outdent = {
  families: Object.keys(LIFTED),
  ipad: { edit: (pane, k) => onIpad.item(pane, `beta-${k}`, "outdent"), typing: (k) => `three-${k}`, lines: lifted },
  web: { edit: (tab, k) => onWeb.press(tab, "Shift+Tab", `beta-${k}`), typing: (k) => `three-${k}`, lines: lifted },
};

/** A line put in a callout of its own. */
const CALLED = { par: "paragraph ~💡", hea: "heading1 ~💡" };
const called = (k, typed) => [`${CALLED[name(k)]}: alpha-${k} one-${k} ${typed} two-${k}`, lines(k, second(k))[0]];
const intoCallout = {
  families: Object.keys(CALLED),
  ipad: { edit: (pane, k) => onIpad.item(pane, `alpha-${k}`, "toggleCallout"), typing: (k) => `one-${k}`, lines: called },
  web: { edit: (tab, k) => onWeb.command(tab, `alpha-${k}`, "setCallout"), typing: (k) => `one-${k}`, lines: called },
};
/** The first line of a callout taken out of it: by the block menu's Callout on the iPad, with Backspace in the browser. */
const uncalled = (k, typed) => [`paragraph: alpha-${k} one-${k} ${typed} two-${k}`, lines(k, second(k))[0]];
const outOfCallout = {
  families: ["cal"],
  ipad: { edit: (pane, k) => onIpad.item(pane, `alpha-${k}`, "toggleCallout"), typing: (k) => `one-${k}`, lines: uncalled },
  web: { edit: (tab, k) => onWeb.press(tab, "Backspace", `alpha-${k}`, { before: true }), typing: (k) => `one-${k}`, lines: uncalled },
};

/** Every word typed into the moved text: `a`, `b`… is the edit, `i` or `w` who made it (`whileOtherTypes`). */
const typedInto = (...edits) =>
  edits.flatMap(({ families = names }, n) =>
    families.filter((k) => allNames.includes(k)).flatMap((k) => [typedOnWeb(`${"abcdefghi"[n]}i${k}`), typedOnIpad(`${"abcdefghi"[n]}w${k}`)]),
  );

const MOVES = {
  "Backspace at the start of a line": [joinTypedBelow],
  "another block type": typeChanges,
  "indent and outdent": [indent, outdent],
  "into a callout and out of it": [intoCallout, outOfCallout],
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

// In the scenarios above the iPad also moves text of its own, which makes it read before it sends in any case. When it
// only types, nothing makes it read but the server's refusal of a strict update.
const BY_BROWSER =
  "the iPad only types, in text the browser joins, gives another type, indents, outdents or puts in or takes out of a callout, in every family";
const allMoves = Object.values(MOVES).flat();
it(`${BY_BROWSER}: ${BROWSER_FIRST}`, async () => {
  expect(await whileIpadOnlyTypes(BROWSER_FIRST, { strict: true }, ...allMoves)).toEqual([]);
});
const PLAIN = "against a server without strict updates";
const PLAIN_ENTRY =
  '(README, What remains: "Typing sent into a node the server had deleted. ... A plain send (a server without them, or a fallback) still loses it.")';
it.fails(
  `FAULT: ${PLAIN}, ${BY_BROWSER}: ${BROWSER_FIRST} ${PLAIN_ENTRY}`,
  pinnedFault(
    {
      what: "the iPad sent its typing without a read, into text the browser had moved, and it is gone on every side",
      correct: [],
      observed: typedInto(...allMoves).filter((typed) => typed.startsWith("iwords")),
    },
    async (check) => check(await whileIpadOnlyTypes(BROWSER_FIRST, { strict: false }, ...allMoves)),
  ),
);

for (const order of ORDERS) {
  it(`Backspace at the start of a line, while the other side types in the line above, in every family: ${order}`, async () => {
    expect(await whileOtherTypes(order, joinTypedAbove)).toEqual([]);
  });

  // A heading's level and a to-do's check are attributes: the block and its text stay where they are.
  it(`another heading level and a to-do checked, while the other side types in the block: ${order}`, needs(["hea", "heb", "hec", "hli", "tod"]), async () => {
    const LEVELS = { hea: 2, heb: 3, hec: 1, hli: 3 };
    const inItem = (k) => (name(k) === "hli" ? " @0 +" : "");
    const levelled = (k, typed) => [`heading${LEVELS[name(k)]}${inItem(k)}: alpha-${k} one-${k} ${typed} two-${k}`, lines(k, second(k))[0]];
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
    expect((await sameEdit(order, check, level)).wrong).toEqual([]);
  });
}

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
    families: Object.keys(LIFTED),
    ipad: (pane, k) => onIpad.item(pane, `beta-${k}`, "outdent"),
    web: (tab, k) => onWeb.press(tab, "Shift+Tab", `beta-${k}`),
    lines: (k) => [lines(k, first(k))[0], `${LIFTED[name(k)]}: ${second(k)}`],
  },
  {
    families: Object.keys(CALLED),
    ipad: (pane, k) => onIpad.item(pane, `alpha-${k}`, "toggleCallout"),
    web: (tab, k) => onWeb.command(tab, `alpha-${k}`, "setCallout"),
    lines: (k) => [`${CALLED[name(k)]}: ${first(k)}`, lines(k, second(k))[0]],
  },
  {
    families: ["cal"],
    ipad: (pane, k) => onIpad.item(pane, `alpha-${k}`, "toggleCallout"),
    web: (tab, k) => onWeb.press(tab, "Backspace", `alpha-${k}`, { before: true }),
    lines: (k) => [`paragraph: ${first(k)}`, lines(k, second(k))[0]],
  },
];
it(`both sides make the same edit that moves text, in every family, and the text stays once: ${BROWSER_FIRST}`, async () => {
  expect((await sameEdit(BROWSER_FIRST, ...SAME)).wrong).toEqual([]);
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
const keysOf = (letter, families) => families.filter((k) => allNames.includes(k)).map((k) => `${letter}s${k}`);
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
        ...keysOf("d", Object.keys(LIFTED)).flatMap(twice(second)),
        ...keysOf("e", Object.keys(CALLED)).flatMap(twice(first)),
        ...keysOf("f", ["cal"]).flatMap(twice(first)),
        ...keysOf("g", names.filter(isList)).flatMap(twice((k) => `one-${k} two-${k}`)),
      ],
    },
    async (check) => check((await sameEdit(IPAD_FIRST, ...SAME, enterInList)).wrong),
  ),
);

it.fails(
  `FAULT: both sides make the same edit that moves text, in every family, and no empty line is left: ${BROWSER_FIRST} (README, Known faults: "The iPad and a browser give the same block the same type, or indent, outdent or lift the same list item, and the browser's edit arrives first")`,
  pinnedFault(
    {
      what: "the iPad takes back its copy of the text and leaves the block it was in, empty (a join of two lines makes no block)",
      correct: [],
      observed: [
        ...keysOf("a", names.filter(isList)).map((k) => [k, name(k) === "nes" ? "bullet @0 •" : "paragraph"]),
        ...keysOf("b", moved).map((k) => [k, OTHER_TYPE[name(k)][1]]),
        ...keysOf("c", Object.keys(NESTED)).map((k) => [k, unnumbered(NESTED[name(k)])]),
        ...keysOf("d", Object.keys(LIFTED)).map((k) => [k, unnumbered(LIFTED[name(k)])]),
        ...keysOf("e", Object.keys(CALLED)).map((k) => [k, CALLED[name(k)]]),
        ...keysOf("f", ["cal"]).map((k) => [k, "paragraph"]),
      ],
    },
    async (check) => check((await sameEdit(BROWSER_FIRST, ...SAME)).empty),
  ),
);

// Undo on the iPad after the browser moved the text the iPad typed: refused, as after the browser's typing in the same
// block (`online`), and nothing changes. A type change of another block leaves the undo as it was.
it.each(ORDERS)(
  "undo on the iPad after the browser changed the type or the depth of the block, joined or split it: refused, and nothing changes: %s",
  async (order) => {
    const item = (...content) => ({ type: "listItem", content });
    const bullets = (...items) => ({ type: "bulletList", content: items });
    const MADE = {
      type: (tab, k) => onWeb.command(tab, k, "toggleHeading", { level: 2 }),
      list: (tab, k) => onWeb.command(tab, k, "toggleBulletList"),
      indent: (tab, k) => onWeb.press(tab, "Tab", k, { before: true }),
      outdent: (tab, k) => onWeb.press(tab, "Shift+Tab", k, { before: true }),
      lift: (tab, k) => onWeb.press(tab, "Shift+Tab", k, { before: true }),
      join: (tab, k) => onWeb.press(tab, "Backspace", k, { before: true }),
      enter: (tab, k) => onWeb.press(tab, "Enter", k),
    };
    const world = await onePage([
      paragraph("type line"),
      paragraph("list line"),
      paragraph("between"),
      bullets(item(paragraph("top")), item(paragraph("indent line"))),
      paragraph("between"),
      bullets(item(paragraph("top"), bullets(item(paragraph("outdent line"))))),
      paragraph("between"),
      bullets(item(paragraph("top")), item(paragraph("lift line"))),
      paragraph("join line"),
      paragraph("enter line"),
      paragraph("other line"),
      paragraph("own line"),
    ]);
    const { pane, tab } = world;
    for (const [k, edit] of Object.entries(MADE)) {
      await atOnce(world, order, {
        onIpad: () => applied(pane.typeAt(`${k} line`, ` iword${k}`)),
        onWeb: () => edit(tab, k),
      });
      const before = shown(pane.blocks());
      expect(statuses(onIpad.undo(pane)), k).toEqual(["refused:undo-unavailable"]);
      await expectSame(world, before);
    }
    const before = shown(pane.blocks());
    await atOnce(world, order, {
      onIpad: () => applied(pane.typeAt("own line", " iword")),
      onWeb: () => onWeb.command(tab, "other line", "toggleHeading", { level: 2 }),
    });
    applied(onIpad.undo(pane));
    await world.w.converge(world.pageId, world.ipad, tab);
    await expectSame(
      world,
      before.map((line) => line.replace("paragraph: other line", "heading2: other line")),
    );
  },
);

// The browser's Mod+Shift+Arrow swaps a block with the one beside it (a quote or a callout moves as a whole). Whichever of the two it
// is pressed in, the one that ends above keeps its place in Yjs, and the browser deletes the other and writes a copy of it
// below: a move, under the same rules as the moves above, of a block that the person may not have touched.
const SWAPPED = ["par", "hea", "heb", "hec"];
/** The blocks that move as a whole: the group in which one ends above, and the group in which one ends below. */
const WHOLE = Object.entries({ quo: ["qup", "qdo"], cal: ["cup", "cdo"] })
  .filter(([kind]) => names.includes(kind))
  .map(([kind, [up, down]]) => ({ kind, up, down }));
async function swapped(order, options) {
  const holding = (kind, k) => FAMILIES[kind].group([`holdone-${k} end-${k}`, `holdtwo-${k} end-${k}`]);
  const line = (k) => paragraph(`line-${k} end-${k}`);
  const divider = { type: "horizontalRule" };
  const families = SWAPPED.filter((k) => names.includes(k));
  const world = await onePage(
    [
      ...families.flatMap((k) => [...group(k), paragraph(`after-${k}`)]),
      ...WHOLE.flatMap(({ kind, up, down }) => [
        ...[line(up), ...holding(kind, up), paragraph(`after-${up}`)],
        ...[...holding(kind, down), line(down), paragraph(`after-${down}`)],
      ]),
      ...[line("dup"), divider, paragraph("after-dup")],
      ...[divider, line("ddo"), paragraph("after-ddo")],
    ],
    options,
  );
  const { w, pageId, pane, tab } = world;
  /** What the iPad types, by the text it types it after: in the block that ends above, and in the one that ends below. */
  const above = [
    ...families.map((k) => [`three-${k}`, `iabove${k}`]),
    ...WHOLE.flatMap(({ up, down }) => [
      [`holdone-${up}`, `iaboveone${up}`],
      [`holdtwo-${up}`, `iabovetwo${up}`],
      [`line-${down}`, `iabove${down}`],
    ]),
    ["line-ddo", "iabovediv"],
  ];
  const below = [
    ...families.map((k) => [`one-${k}`, `ibelow${k}`]),
    ...WHOLE.flatMap(({ up, down }) => [
      [`line-${up}`, `ibelow${up}`],
      [`holdone-${down}`, `ibelowone${down}`],
      [`holdtwo-${down}`, `ibelowtwo${down}`],
    ]),
    ["line-dup", "ibelowdiv"],
  ];
  await atOnce(world, order, {
    onIpad: () => {
      for (const [needle, typed] of [...above, ...below]) applied(pane.typeAt(needle, ` ${typed}`));
    },
    onWeb: async () => {
      const move = (needle, way) => onWeb.press(tab, `ControlOrMeta+Shift+Arrow${way}`, needle, { before: true });
      for (const [n, k] of families.entries()) await (n % 2 ? move(`alpha-${k}`, "Down") : move(`beta-${k}`, "Up"));
      for (const { up, down } of WHOLE) {
        await move(`holdone-${up}`, "Up");
        await move(`holdone-${down}`, "Down");
      }
      for (const [way, beside] of [
        ["Up", "after-dup"],
        ["Down", "line-ddo"],
      ]) {
        await tab.selectDividerBefore(beside);
        await tab.press(`ControlOrMeta+Shift+Arrow${way}`);
      }
    },
  });
  const text = w.serverText(pageId);
  const lost = [...above, ...below].map(([, typed]) => typed).filter((typed) => !text.includes(typed));
  const ends = [
    ...families.flatMap((k) => [...lines(k, `beta-${k} three-${k} iabove${k} four-${k}`, `alpha-${k} one-${k} ibelow${k} two-${k}`), `paragraph: after-${k}`]),
    ...WHOLE.flatMap(({ kind, up, down }) => [
      ...lines(kind, `holdone-${up} iaboveone${up} end-${up}`, `holdtwo-${up} iabovetwo${up} end-${up}`),
      `paragraph: line-${up} ibelow${up} end-${up}`,
      `paragraph: after-${up}`,
      `paragraph: line-${down} iabove${down} end-${down}`,
      ...lines(kind, `holdone-${down} ibelowone${down} end-${down}`, `holdtwo-${down} ibelowtwo${down} end-${down}`),
      `paragraph: after-${down}`,
    ]),
    "divider",
    "paragraph: line-dup ibelowdiv end-dup",
    "paragraph: after-dup",
    "paragraph: line-ddo iabovediv end-ddo",
    "divider",
    "paragraph: after-ddo",
  ];
  await expectSame(
    world,
    ends.map((line) => lost.reduce((kept, typed) => kept.replace(` ${typed}`, ""), line)),
    { once: [...words(families), ...[...above, ...below].map(([, typed]) => typed).filter((typed) => !lost.includes(typed))] },
  );
  return lost;
}
const SWAP = "the browser moves a line, a quote, a callout or a divider past the block beside it while the iPad types in both";
/** What the iPad typed into the block that ends below, which the browser wrote anew. */
const BELOW = [
  ...SWAPPED.filter((k) => names.includes(k)).map((k) => `ibelow${k}`),
  ...WHOLE.flatMap(({ up, down }) => [`ibelow${up}`, `ibelowone${down}`, `ibelowtwo${down}`]),
  "ibelowdiv",
];
it(`${SWAP}: ${BROWSER_FIRST}`, async () => {
  expect(await swapped(BROWSER_FIRST, { strict: true })).toEqual([]);
});
it.fails(
  `FAULT: ${PLAIN}, ${SWAP}: ${BROWSER_FIRST} ${PLAIN_ENTRY}`,
  pinnedFault(
    { what: "what the iPad typed into the block that ends below, sent without a read, is gone on every side", correct: [], observed: BELOW },
    async (check) => check(await swapped(BROWSER_FIRST, { strict: false })),
  ),
);
it.fails(
  `FAULT: ${SWAP}: ${IPAD_FIRST} (README, What remains: "A block the browser swaps with the one beside it.")`,
  pinnedFault(
    {
      what: "what the iPad typed into the block that ends below, neither side having read the other's edit, is gone on every side",
      correct: [],
      observed: BELOW,
    },
    async (check) => check(await swapped(IPAD_FIRST)),
  ),
);

// For list items y-tiptap writes each item's new text into the item that was there, so what the iPad typed stays with
// the item it was typed in, which now holds the other line's text: it shows once, at the start of that line.
const LISTS = ["bul", "num", "nes", "tod"].filter((k) => names.includes(k));
it.each(ORDERS)(
  'known difference (README, Known differences from the web: "Typing in a list item the browser moves"): the browser swaps two list items while the iPad types in both, and each word shows once, at the start of the other item\'s text: %s',
  needs(LISTS),
  async (order) => {
    const world = await everyFamily(LISTS);
    const { pane, tab } = world;
    await atOnce(world, order, {
      onIpad: () => {
        for (const k of LISTS) {
          applied(pane.typeAt(`one-${k}`, ` iupper${k}`));
          applied(pane.typeAt(`three-${k}`, ` ilower${k}`));
        }
      },
      onWeb: async () => {
        for (const k of LISTS) await onWeb.press(tab, "ControlOrMeta+Shift+ArrowUp", `beta-${k}`, { before: true });
      },
    });
    await expectSame(
      world,
      whole(LISTS, (k) => lines(k, ` iupper${k}${second(k)}`, ` ilower${k}${first(k)}`)),
      { once: LISTS.flatMap((k) => [`iupper${k}`, `ilower${k}`, `one-${k}`, `two-${k}`, `three-${k}`, `four-${k}`, `after-${k}`]) },
    );
  },
);
