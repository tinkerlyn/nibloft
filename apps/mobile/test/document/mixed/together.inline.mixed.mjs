import { expect, it } from "vitest";
import { pinnedFault } from "./expect.mjs";
import { at } from "./families.mjs";
import { mixedWorld, paragraph } from "./harness.mjs";
import { count, merged, shown } from "./model.mjs";
import { applied, atOnce, BROWSER_FIRST, expectSame, IPAD_FIRST, onePage, onIpad, ORDERS, onWeb } from "./together.mjs";

// What sits inside a line, edited on both sides at the same moment: marks, links, line breaks and the inline atoms the
// iPad shows and deletes as a unit; and dividers between lines. Each edit is made on each side while the other types.

const HREF = "https://example.com/one";
const RED = { color: "red" };
const YELLOW = { color: "yellow" };
/** Each mark: the iPad's name for it, the web's with its attributes, and how the iPad shows it (`shown`). */
const MARKS = {
  bold: [{ type: "bold" }, ["bold"], "bold"],
  italic: [{ type: "italic" }, ["italic"], "italic"],
  underline: [{ type: "underline" }, ["underline"], "underline"],
  strike: [{ type: "strike" }, ["strike"], "strike"],
  code: [{ type: "code" }, ["code"], "code"],
  colour: [{ type: "color", ...RED }, ["textColor", RED], "color(red)"],
  highlight: [{ type: "highlight", ...YELLOW }, ["highlight", YELLOW], "highlight(yellow)"],
  link: [{ type: "link", href: HREF }, ["link", { href: HREF }], `link(${HREF})`],
};
/** A line, with `one` and `two` marked or not, and the iPad's display of it. The runs next to each other are one. */
const marked = (k, [type, attrs]) => ({
  type: "paragraph",
  content: [
    { type: "text", text: `start-${k} ` },
    { type: "text", text: `one-${k} two-${k}`, marks: [{ type, ...(attrs && { attrs }) }] },
    { type: "text", text: ` end-${k}` },
  ],
});
const plain = (k) => paragraph(`start-${k} one-${k} two-${k} end-${k}`);

it.each(ORDERS)("one side sets or removes a mark while the other types inside the marked text, for every mark and links: %s", async (order) => {
  const names = Object.keys(MARKS);
  const world = await onePage(
    names.flatMap((k) => {
      const web = MARKS[k][1];
      return [plain(`iset${k}`), plain(`wset${k}`), marked(`idel${k}`, web), marked(`wdel${k}`, web), marked(`both${k}`, web)];
    }),
  );
  const { pane, tab } = world;
  const mark = (k, name, on) => {
    const { block, offset } = pane.find(`one-${k}`, true);
    const range = { from: { block: block.ref, offset }, to: at(pane, `two-${k}`) };
    const [value] = MARKS[name];
    return pane.batch([value.type === "link" ? { type: "setLink", range, href: on ? HREF : null } : { type: "toggleMark", range, mark: value }]);
  };
  await atOnce(world, order, {
    onIpad: () => {
      for (const name of names) {
        applied(mark(`iset${name}`, name, true));
        applied(mark(`idel${name}`, name, false));
        for (const k of [`wset${name}`, `wdel${name}`, `both${name}`]) applied(pane.typeAt(`one-${k}`, ` iin${k}`));
      }
    },
    onWeb: async () => {
      for (const name of names) {
        const [, [type, attrs]] = MARKS[name];
        await tab.selectText(`one-wset${name}`, `two-wset${name}`);
        expect(await tab.command("setMark", type, attrs)).toBe(true);
        await tab.selectText(`one-wdel${name}`, `two-wdel${name}`);
        expect(await tab.command("unsetMark", type)).toBe(true);
        for (const k of [`iset${name}`, `idel${name}`]) await tab.typeAt(`one-${k}`, ` win${k}`);
        await tab.typeAt(`start-both${name}`, ` wbefore${name}`);
      }
    },
  });
  expect(merged(shown(pane.blocks()))).toEqual(
    names.flatMap((name) => {
      const label = MARKS[name][2];
      return [
        `paragraph: start-iset${name} [one-iset${name} winiset${name} two-iset${name}]{${label}} end-iset${name}`,
        `paragraph: start-wset${name} [one-wset${name} iinwset${name} two-wset${name}]{${label}} end-wset${name}`,
        `paragraph: start-idel${name} one-idel${name} winidel${name} two-idel${name} end-idel${name}`,
        `paragraph: start-wdel${name} one-wdel${name} iinwdel${name} two-wdel${name} end-wdel${name}`,
        `paragraph: start-both${name} wbefore${name} [one-both${name} iinboth${name} two-both${name}]{${label}} end-both${name}`,
      ];
    }),
  );
  await expectSame(world, shown(pane.blocks()), {
    once: names.flatMap((name) => [`winiset${name}`, `iinwset${name}`, `winidel${name}`, `iinwdel${name}`, `iinboth${name}`, `wbefore${name}`]),
  });
});

const checkable = (line) => ({ type: "taskItem", attrs: { checked: false }, content: [line] });
const formattable = (k) => paragraph(`head-${k} word-${k} tail-${k}`);
/**
 * The iPad joins a line to the one above or gives it another type while the browser makes a word of it bold, and indents
 * a to-do while the browser checks it. Returns what is lost of the browser's.
 */
async function browserFormatsMovedText(order) {
  const line = formattable;
  const world = await onePage([
    paragraph("above"),
    line("join"),
    paragraph("between"),
    line("type"),
    { type: "taskList", content: [checkable(paragraph("top")), checkable(line("check"))] },
    paragraph("last"),
  ]);
  const { pane, tab } = world;
  await atOnce(world, order, {
    onIpad: () => {
      applied(pane.joinBackward("head-join"));
      applied(onIpad.setType(pane, "head-type", "heading2"));
      applied(onIpad.item(pane, "head-check", "indent"));
    },
    onWeb: async () => {
      for (const k of ["join", "type"]) {
        await tab.selectText(`word-${k}`, `word-${k}`);
        expect(await tab.command("setMark", "bold")).toBe(true);
      }
      await onWeb.toggle(tab, "head-check");
    },
  });
  const display = shown(pane.blocks());
  const lost = ["join", "type"].filter((k) => !display.join("\n").includes(`[word-${k}]{bold}`));
  if (!display.some((line) => line.startsWith("task @1 [x]"))) lost.push("check");
  const word = (k) => (lost.includes(k) ? `word-${k}` : `[word-${k}]{bold}`);
  await expectSame(
    world,
    [
      `paragraph: abovehead-join ${word("join")} tail-join`,
      "paragraph: between",
      `heading2: head-type ${word("type")} tail-type`,
      "task @0 [ ]: top",
      `task @1 [${lost.includes("check") ? " " : "x"}]: head-check word-check tail-check`,
      "paragraph: last",
    ],
    { once: ["join", "type", "check"].flatMap((k) => [`head-${k}`, `word-${k}`, `tail-${k}`]) },
  );
  return lost;
}
for (const order of ORDERS)
  it.fails(
    `FAULT: the browser makes a word bold in a line the iPad joins to the one above or gives another type, and checks a to-do the iPad indents: ${order} (README, What remains: "Formatting. ... Another device's concurrent mark or attribute on moved text stays on the deleted original, as on the web.")`,
    pinnedFault(
      { what: "the mark and the check are gone on every side, and the text is there once", correct: [], observed: ["join", "type", "check"] },
      async (check) => check(await browserFormatsMovedText(order)),
    ),
  );

/**
 * The other way round: the iPad makes a word bold, links one and checks a to-do, all in its journal and unsent, and the
 * browser joins, retypes or indents those lines, or presses Enter in front of the word. Returns what is lost of the
 * iPad's. The iPad offers nothing as recovery text (`expectSame`): a person is not told.
 */
async function ipadFormatsMovedText(order) {
  const EDITS = {
    join: (tab, k) => onWeb.press(tab, "Backspace", `head-${k}`, { before: true }),
    type: (tab, k) => onWeb.command(tab, `head-${k}`, "toggleHeading", { level: 2 }),
    enter: (tab, k) => onWeb.press(tab, "Enter", `head-${k}`),
  };
  const marks = { bold: "bold", link: `link(${HREF})` };
  const keys = Object.keys(marks).flatMap((mark) => Object.keys(EDITS).map((edit) => [`${mark}${edit}`, mark, edit]));
  const world = await onePage([
    ...keys.flatMap(([k]) => [paragraph(`above-${k}`), formattable(k), paragraph(`after-${k}`)]),
    { type: "taskList", content: [checkable(paragraph("top")), checkable(formattable("check"))] },
    paragraph("last"),
  ]);
  const { pane, tab } = world;
  await atOnce(world, order, {
    onIpad: () => {
      for (const [k, mark] of keys) {
        const { block, offset } = pane.find(`word-${k}`, true);
        const range = { from: { block: block.ref, offset }, to: at(pane, `word-${k}`) };
        applied(pane.batch([mark === "link" ? { type: "setLink", range, href: HREF } : { type: "toggleMark", range, mark: { type: mark } }]));
      }
      applied(onIpad.item(pane, "head-check", "toggleTask"));
    },
    onWeb: async () => {
      for (const [k, , edit] of keys) await EDITS[edit](tab, k);
      await onWeb.press(tab, "Tab", "head-check", { before: true });
    },
  });
  const display = shown(pane.blocks());
  const lost = keys.filter(([k, mark]) => !display.join("\n").includes(`[word-${k}]{${marks[mark]}}`)).map(([k]) => k);
  if (!display.some((line) => line.startsWith("task @1 [x]"))) lost.push("check");
  const rest = (k, mark) => ` ${lost.includes(k) ? `word-${k}` : `[word-${k}]{${marks[mark]}}`} tail-${k}`;
  const ends = {
    join: (k, mark) => [`paragraph: above-${k}head-${k}${rest(k, mark)}`],
    type: (k, mark) => [`paragraph: above-${k}`, `heading2: head-${k}${rest(k, mark)}`],
    enter: (k, mark) => [`paragraph: above-${k}`, `paragraph: head-${k}`, `paragraph: ${rest(k, mark)}`],
  };
  await expectSame(
    world,
    [
      ...keys.flatMap(([k, mark, edit]) => [...ends[edit](k, mark), `paragraph: after-${k}`]),
      "task @0 [ ]: top",
      `task @1 [${lost.includes("check") ? " " : "x"}]: head-check word-check tail-check`,
      "paragraph: last",
    ],
    { once: [...keys.map(([k]) => k), "check"].flatMap((k) => [`head-${k}`, `word-${k}`, `tail-${k}`]) },
  );
  return lost;
}
for (const order of ORDERS)
  it.fails(
    `FAULT: the iPad makes a word bold, links one and checks a to-do in lines the browser joins to the one above, gives another type, splits or indents: ${order} (README, Not yet supported: "The iPad's formatting is lost when a browser moves its line")`,
    pinnedFault(
      {
        what: "the mark, the link and the check are gone on every side, the iPad offers nothing back, and the text is there once",
        correct: [],
        observed: ["boldjoin", "boldtype", "boldenter", "linkjoin", "linktype", "linkenter", "check"],
      },
      async (check) => check(await ipadFormatsMovedText(order)),
    ),
  );

/**
 * A page whose links the server wrote: one from Markdown, as imports and AI agents write pages, and one given only its
 * address, as the demo space's. Both lack attributes that the web and the iPad write with every link. One side takes the
 * link off while the other types inside it. Returns the iPad's lines.
 */
async function linkFromServer(order, by) {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([], ipad);
  const stored = [
    await w.owner.put(`/api/pages/${pageId}/content`, { markdown: `start-md [one-md two-md](${HREF}) end-md` }),
    await w.owner.post(`/api/pages/${pageId}/content`, { content: { type: "doc", content: [marked("json", ["link", { href: HREF }]), paragraph("last")] } }),
  ];
  expect(stored.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
  const pane = ipad.open(pageId);
  await ipad.settle();
  await ipad.poll();
  const tab = await w.web.open(pageId);
  const world = { w, ipad, pageId, pane, tab };
  await w.converge(pageId, ipad, tab);
  expect(shown(pane.blocks())).toEqual([...["md", "json"].map((k) => `paragraph: start-${k} [one-${k} two-${k}]{link(${HREF})} end-${k}`), "paragraph: last"]);
  const keys = ["md", "json"];
  await atOnce(world, order, {
    onIpad: () => {
      for (const k of keys) {
        const { block, offset } = pane.find(`one-${k}`, true);
        const range = { from: { block: block.ref, offset }, to: at(pane, `two-${k}`) };
        applied(by === "web" ? pane.typeAt(`one-${k}`, ` typed-${k}`) : pane.batch([{ type: "setLink", range, href: null }]));
      }
    },
    onWeb: async () => {
      for (const k of keys) {
        if (by === "ipad") await tab.typeAt(`one-${k}`, ` typed-${k}`);
        else {
          await tab.selectText(`one-${k}`, `two-${k}`);
          expect(await tab.command("unsetMark", "link")).toBe(true);
        }
      }
    },
  });
  const display = merged(shown(pane.blocks()));
  await expectSame(world, shown(pane.blocks()), { once: keys.flatMap((k) => ["start", "one", "typed", "two", "end"].map((word) => `${word}-${k}`)) });
  return display;
}
const SERVER_LINKS = {
  web: {
    title: "the browser takes a link off that the server wrote (from Markdown, or with only its address) while the iPad types inside it",
    entry: "The browser takes a link off that the server wrote while the iPad types inside it",
    what: "the typed word and the rest of the line are linked, on every side",
    line: (k) => `one-${k}[ typed-${k} two-${k} end-${k}]{link(${HREF})}`,
  },
  // Two browsers end like this too; the link then stays where it was, and does not spread.
  ipad: {
    title: "the iPad takes a link off that the server wrote (from Markdown, or with only its address) while the browser types inside it",
    entry: "The iPad takes such a link off while the browser types inside it",
    what: "the link is back, on every side",
    line: (k) => `[one-${k} typed-${k} two-${k}]{link(${HREF})} end-${k}`,
  },
};
for (const [by, { title, entry, what, line }] of Object.entries(SERVER_LINKS))
  for (const order of ORDERS)
    it.fails(
      `FAULT: ${title}: ${order} (README, Known faults: "${entry}")`,
      pinnedFault(
        {
          what,
          correct: ["md", "json"].map((k) => `paragraph: start-${k} one-${k} typed-${k} two-${k} end-${k}`).concat("paragraph: last"),
          observed: ["md", "json"].map((k) => `paragraph: start-${k} ${line(k)}`).concat("paragraph: last"),
        },
        async (check) => check(await linkFromServer(order, by)),
      ),
    );

/** A line with an atom (or a line break) in it. The atoms the iPad knows, and how it shows them. */
const ATOMS = (w, pageId) => ({
  chip: [{ type: "linkChip", attrs: { href: "https://example.com/chip", title: "Chip" } }, "<Chip>"],
  maths: [{ type: "mathInline", attrs: { latex: "a^2" } }, "<a^2>"],
  page: [{ type: "pageLink", attrs: { pageId, title: "Linked" } }, "<Linked>"],
  date: [{ type: "dateMention", attrs: { date: "2030-01-15" } }, "<@Jan 15, 2030>"],
  person: [{ type: "userMention", attrs: { userId: w.ownerId, name: "Owner" } }, "<@Owner>"],
  break: [{ type: "hardBreak" }, "\u2028"],
});
async function atomsPage(groups) {
  const w = await mixedWorld();
  const ipad = await w.device();
  const atoms = ATOMS(w, await w.page([], undefined, "Linked"));
  const names = Object.keys(atoms);
  const line = (k, atom) => ({
    type: "paragraph",
    content: [{ type: "text", text: `start-${k} one-${k} ` }, atom, { type: "text", text: ` two-${k} end-${k}` }],
  });
  const world = await onePage(
    names.flatMap((name) => groups.map((group) => line(`${group}${name}`, atoms[name][0]))),
    { world: { w, ipad } },
  );
  expect(shown(world.pane.blocks())).toEqual(
    names.flatMap((name) =>
      groups.map((group) => `paragraph: start-${group}${name} one-${group}${name} ${atoms[name][1]} two-${group}${name} end-${group}${name}`),
    ),
  );
  return { ...world, names, label: (name) => atoms[name][1] };
}
/** The iPad deletes the atom after `one-…` as one unit; the browser with Backspace right after it. */
const deleteAtom = {
  ipad: (pane, k) => {
    const from = at(pane, `one-${k} `);
    return pane.batch([{ type: "delete", range: { from, to: { ...from, offset: from.offset + 1 } } }]);
  },
  web: (tab, k) => onWeb.press(tab, "Backspace", ` two-${k}`, { before: true }),
};

it.each(ORDERS)("both sides type before and after a link chip, maths, a page link, a date, a person and a line break in the same line: %s", async (order) => {
  const world = await atomsPage(["both"]);
  const { pane, tab, names, label } = world;
  await atOnce(world, order, {
    onIpad: () => {
      for (const name of names) {
        applied(pane.typeAt(`start-both${name}`, ` ibefore${name}`));
        applied(pane.typeAt(`end-both${name}`, ` iafter${name}`));
      }
    },
    onWeb: async () => {
      for (const name of names) {
        await tab.typeAt(`one-both${name}`, ` wbefore${name}`);
        await tab.typeAt(`two-both${name}`, ` wafter${name}`);
      }
    },
  });
  await expectSame(
    world,
    names.map(
      (name) =>
        `paragraph: start-both${name} ibefore${name} one-both${name} wbefore${name} ${label(name)} two-both${name} wafter${name} end-both${name} iafter${name}`,
    ),
    { once: names.flatMap((name) => ["ibefore", "wbefore", "iafter", "wafter"].map((token) => token + name)) },
  );
});

/** One side deletes the atom, the other types on both sides of it; returns the typed words that are nowhere. */
async function atomDeleted(order) {
  const world = await atomsPage(["i", "w"]);
  const { w, pageId, pane, tab, names } = world;
  await atOnce(world, order, {
    onIpad: () => {
      for (const name of names) {
        applied(deleteAtom.ipad(pane, `i${name}`));
        applied(pane.typeAt(`start-w${name}`, ` ibefore${name}`));
        applied(pane.typeAt(`two-w${name}`, ` iafter${name}`));
      }
    },
    onWeb: async () => {
      for (const name of names) {
        await deleteAtom.web(tab, `w${name}`);
        await tab.typeAt(`start-i${name}`, ` wbefore${name}`);
        await tab.typeAt(`two-i${name}`, ` wafter${name}`);
      }
    },
  });
  const typed = names.flatMap((name) => [`wbefore${name}`, `wafter${name}`, `ibefore${name}`, `iafter${name}`]);
  const text = w.serverText(pageId);
  const lost = typed.filter((token) => !text.includes(token));
  const line = (k, before, after) => `paragraph: start-${k} ${before} one-${k}  two-${k} ${after} end-${k}`;
  const without = (value) => lost.reduce((kept, token) => kept.replace(` ${token}`, ""), value);
  await expectSame(
    world,
    names.flatMap((name) => [line(`i${name}`, `wbefore${name}`, `wafter${name}`), line(`w${name}`, `ibefore${name}`, `iafter${name}`)]).map(without),
    { once: typed.filter((token) => !lost.includes(token)) },
  );
  return lost;
}
const kinds = Object.keys(ATOMS({}, ""));
it(`one side deletes an atom or a line break while the other types before and after it in the line: ${BROWSER_FIRST}`, async () => {
  expect(await atomDeleted(BROWSER_FIRST)).toEqual([]);
});
// Deleting an atom joins the text before and after it, on both sides: the text after it is made anew.
it.fails(
  `FAULT: one side deletes an atom or a line break while the other types before and after it in the line: ${IPAD_FIRST} (README, What remains: "The window. ... The web has the same window for its own joins.")`,
  pinnedFault(
    {
      what: "what one side typed after an atom the other side deleted, neither having read the other's edit, is gone on every side",
      correct: [],
      observed: kinds.flatMap((name) => [`wafter${name}`, `iafter${name}`]),
    },
    async (check) => check(await atomDeleted(IPAD_FIRST)),
  ),
);

/** Both sides delete the same atom; returns the words of the line that show more or less than once. */
async function sameAtomDeleted(order) {
  const world = await atomsPage(["both"]);
  const { w, pageId, pane, tab, names } = world;
  await atOnce(world, order, {
    onIpad: () => {
      for (const name of names) applied(deleteAtom.ipad(pane, `both${name}`));
    },
    onWeb: async () => {
      for (const name of names) await deleteAtom.web(tab, `both${name}`);
    },
  });
  const text = w.serverText(pageId);
  const wrong = names
    .flatMap((name) => ["start", "one", "two", "end"].map((word) => `${word}-both${name}`))
    .map((word) => [word, count(text, word)])
    .filter(([, times]) => times !== 1);
  await expectSame(
    world,
    wrong.length ? shown(pane.blocks()) : names.map((name) => `paragraph: start-both${name} one-both${name}  two-both${name} end-both${name}`),
  );
  return wrong;
}
it(`both sides delete the same atom or line break, and the line stays once: ${BROWSER_FIRST}`, async () => {
  expect(await sameAtomDeleted(BROWSER_FIRST)).toEqual([]);
});
it.fails(
  `FAULT: both sides delete the same atom or line break: ${IPAD_FIRST} (README, What remains: "A browser that edits without reading while the iPad moves the same text: both moves apply, and text can show twice or go.")`,
  pinnedFault(
    {
      what: "the text after an atom both sides deleted, neither having read the other's edit, shows twice on every side",
      correct: [],
      observed: kinds.flatMap((name) => [
        [`two-both${name}`, 2],
        [`end-both${name}`, 2],
      ]),
    },
    async (check) => check(await sameAtomDeleted(IPAD_FIRST)),
  ),
);

// A line break moves the text after it, as Enter does; typing at the end of the line stays with the half that stayed.
it.each(ORDERS)("a line break and a divider added or deleted on one side while the other types beside them: %s", async (order) => {
  const rule = { type: "horizontalRule" };
  const world = await onePage([
    paragraph("start-ibreak one-ibreak end-ibreak"),
    paragraph("start-wbreak one-wbreak end-wbreak"),
    paragraph("above-idel"),
    rule,
    paragraph("below-idel"),
    paragraph("above-wdel"),
    rule,
    paragraph("below-wdel"),
    paragraph("above-inew"),
    paragraph("below-inew"),
    paragraph("above-wnew"),
    paragraph("below-wnew"),
    paragraph("last"),
  ]);
  const { pane, tab } = world;
  await atOnce(world, order, {
    onIpad: () => {
      applied(pane.typeAt("one-ibreak", "\u2028"));
      applied(pane.typeAt("start-wbreak", " ibreak"));
      applied(pane.batch([{ type: "deleteBlock", block: pane.blocks()[pane.find("above-idel").index + 1].ref }]));
      applied(pane.batch([{ type: "insertBlock", at: at(pane, "above-inew"), blockType: "divider" }]));
      for (const k of ["wdel", "wnew"]) {
        applied(pane.typeAt(`above-${k}`, ` iabove${k}`));
        applied(pane.typeAt(`below-${k}`, ` ibelow${k}`));
      }
    },
    onWeb: async () => {
      await onWeb.press(tab, "Shift+Enter", "one-wbreak");
      await tab.typeAt("start-ibreak", " wbreak");
      await onWeb.press(tab, "Backspace", "below-wdel", { before: true });
      await tab.caret("above-wnew");
      expect(await tab.command("setHorizontalRule")).toBe(true);
      for (const k of ["idel", "inew"]) {
        await tab.typeAt(`above-${k}`, ` wabove${k}`);
        await tab.typeAt(`below-${k}`, ` wbelow${k}`);
      }
    },
  });
  await expectSame(
    world,
    [
      "paragraph: start-ibreak wbreak one-ibreak\u2028 end-ibreak",
      "paragraph: start-wbreak ibreak one-wbreak\u2028 end-wbreak",
      "paragraph: above-idel waboveidel",
      "paragraph: below-idel wbelowidel",
      "paragraph: above-wdel iabovewdel",
      "paragraph: below-wdel ibelowwdel",
      "paragraph: above-inew waboveinew",
      "divider",
      "paragraph: below-inew wbelowinew",
      "paragraph: above-wnew iabovewnew",
      "divider",
      "paragraph: below-wnew ibelowwnew",
      "paragraph: last",
    ],
    { once: ["idel", "inew"].flatMap((k) => [`wabove${k}`, `wbelow${k}`]).concat(["wdel", "wnew"].flatMap((k) => [`iabove${k}`, `ibelow${k}`])) },
  );
});
