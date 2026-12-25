import { expect, it } from "vitest";
import { paragraph } from "./harness.mjs";
import { elementsNamed } from "./model.mjs";
import { pinnedFault } from "./expect.mjs";
import { applied, atOnce, BROWSER_FIRST, expectSame, IPAD_FIRST, onePage, onIpad, ORDERS, onWeb } from "./together.mjs";

// Toggles while both sides edit at the same moment. Which toggles are open is each side's own: the iPad can have one
// closed while the browser edits what it holds, and the other way round.

const text = (value) => ({ type: "text", text: value });
const toggle = (title, ...content) => ({
  type: "details",
  content: [
    { type: "detailsSummary", content: [text(title)] },
    { type: "detailsContent", content },
  ],
});
const line = (k) => paragraph(`one-${k} two-${k}`);
const titled = (k, ...content) => toggle(`one-${k} two-${k}`, ...content);
const bullets = (...items) => ({ type: "bulletList", content: items.map((content) => ({ type: "listItem", content })) });
/** How many toggles the server stores, and that each is a title and a box, as the web's schema has it. */
const stored = ({ w, pageId }) =>
  elementsNamed(w.serverDoc(pageId), "details")
    .map((node) => node.toArray().map((child) => child.nodeName))
    .map((names) => {
      expect(names).toEqual(["detailsSummary", "detailsContent"]);
      return names;
    }).length;

it.each(ORDERS)("both sides type, press Enter and delete in the title of an open toggle and in its lines: %s", async (order) => {
  const world = await onePage([
    line("above"),
    { ...titled("title", line("first"), line("second"), line("third"), line("fourth")), attrs: { level: 2 } },
    line("below"),
  ]);
  const { pane, tab } = world;
  const keys = ["above", "title", "first", "second", "third", "fourth", "below"];
  pane.openToggles();
  await tab.openToggles();
  await atOnce(world, order, {
    onIpad: () => {
      for (const k of keys) applied(pane.typeAt(`one-${k}`, ` i${k}`));
      applied(pane.splitAt("two-first"));
      applied(pane.typeEnd(pane.find("two-first").index + 1, "ithen"));
      applied(onIpad.delete(pane, "one-fourth"));
      applied(pane.splitAt("one-title"));
      applied(pane.typeEnd(pane.find("one-title").index + 1, "iheld"));
    },
    onWeb: async () => {
      for (const k of keys) await tab.typeAt(`two-${k}`, ` w${k}`);
      await onWeb.press(tab, "Enter", "wthird");
      await tab.page.keyboard.type("wthen");
      await tab.selectText("two-above", "two-above");
      await tab.press("Backspace");
    },
  });
  const typed = (k) => `one-${k} i${k} two-${k} w${k}`;
  await expectSame(
    world,
    [
      "paragraph: one-above iabove  wabove",
      `heading2 ▾: ${typed("title")}`,
      "paragraph ^: iheld",
      `paragraph ^: ${typed("first")}`,
      "paragraph ^: ithen",
      `paragraph ^: ${typed("second")}`,
      `paragraph ^: ${typed("third")}`,
      "paragraph ^: wthen",
      "paragraph ^:  ifourth two-fourth wfourth",
      `paragraph: ${typed("below")}`,
    ],
    { once: ["title", "first", "second", "third", "below"].flatMap((k) => [`one-${k}`, `i${k}`, `two-${k}`, `w${k}`]) },
  );
  expect(stored(world)).toBe(1);
});

it.each(ORDERS)(
  "the browser edits inside a toggle that is closed on the iPad, which types in its title and around it and cannot delete over it: %s",
  async (order) => {
    const world = await onePage([line("above"), titled("title", line("first"), line("second")), line("below")]);
    const { pane, tab } = world;
    await tab.openToggles();
    await atOnce(world, order, {
      onIpad: () => {
        for (const k of ["above", "title", "below"]) applied(pane.typeAt(`one-${k}`, ` i${k}`));
        const [from, to] = ["one-above", "one-below"].map((needle) => pane.find(needle)).map(({ block, offset }) => ({ block: block.ref, offset }));
        for (const edit of [
          { type: "delete", range: { from, to } },
          { type: "replace", range: { from, to }, text: "x" },
          { type: "paste", range: { from, to }, text: "x\ny" },
          { type: "toggleMark", range: { from, to }, mark: { type: "bold" } },
        ])
          expect(pane.batch([edit])).toEqual([expect.objectContaining({ status: "refused", reason: "closed", name: "one-title ititle two-title" })]);
      },
      onWeb: async () => {
        for (const k of ["title", "first", "second"]) await tab.typeAt(`two-${k}`, ` w${k}`);
        await onWeb.press(tab, "Enter", "wfirst");
        await tab.page.keyboard.type("wthen");
      },
    });
    const title = "one-title ititle two-title wtitle";
    const [above, below] = ["above", "below"].map((k) => `paragraph: one-${k} i${k} two-${k}`);
    const inside = ["first", "second"].flatMap((k) => [`one-${k}`, `two-${k}`, `w${k}`]).concat("wthen");
    await expectSame(world, [above, `paragraph ▸: ${title}`, below], { once: ["one-title", "ititle", "wtitle"], inCards: inside });
    expect(pane.find("one-title").block.preview).toBe("one-first two-first wfirst\nwthen\none-second two-second wsecond");
    // Opened, it shows what the browser did, and the iPad goes on there.
    pane.disclose("one-title");
    applied(pane.typeAt("wthen", " ilast"));
    await world.w.converge(world.pageId, world.ipad, tab);
    await expectSame(
      world,
      [
        ...[above, `paragraph ▾: ${title}`, "paragraph ^: one-first two-first wfirst"],
        ...["paragraph ^: wthen ilast", "paragraph ^: one-second two-second wsecond", below],
      ],
      { once: [...inside, "ilast"] },
    );
  },
);

it.each(ORDERS)("both sides type in toggles in a list item, a quote, a callout and one another, and in the code and the callout in one: %s", async (order) => {
  const world = await onePage([
    bullets([line("item"), titled("ltitle", line("lheld"))], [line("next")]),
    { type: "blockquote", content: [line("quoted"), titled("qtitle", line("qheld"))] },
    { type: "callout", attrs: { emoji: "🧭" }, content: [titled("ctitle", line("cheld")), line("called")] },
    titled(
      "outer",
      titled("inner", line("inmost")),
      { type: "codeBlock", content: [text("one-code two-code")] },
      { type: "callout", attrs: { emoji: "🥾" }, content: [line("boots")] },
      bullets([line("listed")]),
    ),
    paragraph("after"),
  ]);
  const { pane, tab } = world;
  const keys = ["item", "ltitle", "lheld", "next", "quoted", "qtitle", "qheld", "ctitle", "cheld", "called"];
  keys.push("outer", "inner", "inmost", "code", "boots", "listed");
  pane.openToggles();
  await tab.openToggles();
  await atOnce(world, order, {
    onIpad: () => {
      for (const k of keys) applied(pane.typeAt(`one-${k}`, ` i${k}`));
    },
    onWeb: async () => {
      for (const k of keys) await tab.typeAt(`two-${k}`, ` w${k}`);
    },
  });
  const heads = {
    ...{ item: "bullet @0 •", ltitle: "paragraph @0 ▾ +", lheld: "paragraph @0 ^ +", next: "bullet @0 •" },
    ...{ quoted: "paragraph >1", qtitle: "paragraph >1 ▾", qheld: "paragraph >1 ^" },
    ...{ ctitle: "paragraph ~🧭 ▾", cheld: "paragraph ~🧭 ^", called: "paragraph ~🧭" },
    ...{ outer: "paragraph ▾", inner: "paragraph ^▾", inmost: "paragraph ^^", code: "codeBlock ^", boots: "paragraph ~🥾 ^", listed: "bullet @0 ^ •" },
  };
  await expectSame(world, [...keys.map((k) => `${heads[k]}: one-${k} i${k} two-${k} w${k}`), "paragraph: after"], {
    once: keys.flatMap((k) => [`one-${k}`, `i${k}`, `two-${k}`, `w${k}`]),
  });
  expect(stored(world)).toBe(5);
});

// These edits write the text they are made on anew, as another block type does (`together.moves`), and so does a move. What
// the other side typed there meanwhile follows when the browser's edit arrives first.
const pairs = (keys, side) => keys.map((k) => side + k);

/** The iPad makes a toggle of a line and takes two away, one open and one closed; the browser types in all of them. */
async function byTheIpad(order) {
  const keys = ["made", "open", "oheld", "closed", "cheld"];
  const world = await onePage([
    ...[line("made"), titled("open", line("oheld")), paragraph("between")],
    ...[titled("closed", line("cheld")), paragraph("after")],
  ]);
  const { pane, tab } = world;
  await tab.openToggles();
  await atOnce(world, order, {
    onIpad: () => {
      applied(onIpad.item(pane, "one-made", "toggleDetails"));
      applied(pane.typeEnd(pane.find("one-made").index + 1, "inside"));
      pane.disclose("one-open");
      applied(pane.joinBackward("one-open"));
      applied(onIpad.item(pane, "one-closed", "toggleDetails"));
      for (const k of keys) applied(pane.typeAt(`one-${k}`, ` i${k}`));
    },
    onWeb: async () => {
      for (const k of keys) await tab.typeAt(`two-${k}`, ` w${k}`);
    },
  });
  expect(stored(world)).toBe(1);
  return ends(world, pairs(keys, "w"), (typed) => [
    ...[`paragraph ▾: ${typed("made")}`, "paragraph ^: inside"],
    ...[`paragraph: ${typed("open")}`, `paragraph: ${typed("oheld")}`, "paragraph: between"],
    ...[`paragraph: ${typed("closed")}`, `paragraph: ${typed("cheld")}`, "paragraph: after"],
  ]);
}

/** The browser puts a line in a toggle and takes one away; the iPad types in both. */
async function byTheBrowser(order) {
  const keys = ["made", "gone", "held"];
  const world = await onePage([line("made"), paragraph("between"), titled("gone", line("held")), paragraph("after")]);
  const { pane, tab } = world;
  pane.openToggles();
  await tab.openToggles();
  await atOnce(world, order, {
    onIpad: () => {
      for (const k of keys) applied(pane.typeAt(`one-${k}`, ` i${k}`));
    },
    onWeb: async () => {
      for (const k of keys) await tab.typeAt(`two-${k}`, ` w${k}`);
      await onWeb.command(tab, "one-made", "setDetails");
      await tab.caret("one-gone", true);
      await tab.press("Backspace");
    },
  });
  expect(stored(world)).toBe(1);
  pane.openToggles();
  return ends(world, pairs(keys, "i"), (typed) => [
    ...["paragraph ▾", `paragraph ^: ${typed("made")}`, "paragraph: between"],
    ...[`paragraph: ${typed("gone")}`, `paragraph: ${typed("held")}`, "paragraph: after"],
  ]);
}

/** The iPad moves a closed toggle down past a line, and a line up past another; the browser types in all of them. */
async function moved(order) {
  const keys = ["moved", "mheld", "passed", "stays", "sheld", "up"];
  const world = await onePage([titled("moved", line("mheld")), line("passed"), titled("stays", line("sheld")), line("up"), paragraph("after")]);
  const { pane, tab } = world;
  await tab.openToggles();
  await atOnce(world, order, {
    onIpad: () => {
      applied(onIpad.move(pane, "one-moved", "down"));
      applied(onIpad.move(pane, "one-up", "up"));
      for (const k of ["moved", "passed", "stays", "up"]) applied(pane.typeAt(`one-${k}`, ` i${k}`));
      expect(pane.blocks().map((block) => block.toggle)).toEqual([undefined, "closed", undefined, "closed", undefined]);
      pane.openToggles();
      for (const k of ["mheld", "sheld"]) applied(pane.typeAt(`one-${k}`, ` i${k}`));
    },
    onWeb: async () => {
      for (const k of keys) await tab.typeAt(`two-${k}`, ` w${k}`);
    },
  });
  expect(stored(world)).toBe(2);
  return ends(world, pairs(keys, "w"), (typed) => [
    ...[`paragraph: ${typed("passed")}`, `paragraph ▾: ${typed("moved")}`, `paragraph ^: ${typed("mheld")}`],
    ...[`paragraph: ${typed("up")}`, `paragraph ▾: ${typed("stays")}`, `paragraph ^: ${typed("sheld")}`, "paragraph: after"],
  ]);
}

/** The end of a scenario whose lines hold, but for the words of `atRisk` that are gone on every side. Returns those. */
async function ends(world, atRisk, of) {
  const server = world.w.serverText(world.pageId);
  const lost = atRisk.filter((word) => !server.includes(` ${word}`));
  const words = [];
  const lines = of((k) => {
    const typed = [`one-${k}`, `i${k}`, `two-${k}`, `w${k}`].filter((word) => !lost.includes(word));
    words.push(...typed);
    return typed.join(" ");
  });
  await expectSame(world, lines, { once: words });
  return lost;
}

const REWRITTEN = [
  [
    "the iPad makes a toggle of a line and takes others away, open and closed, while the browser types in them",
    byTheIpad,
    ["wmade", "wopen", "woheld", "wclosed", "wcheld"],
  ],
  ["the browser puts a line in a toggle and takes one away while the iPad types in them", byTheBrowser, ["imade", "igone", "iheld"]],
  ["the iPad moves a closed toggle down past a line and a line up past one while the browser types in all of them", moved, ["wmoved", "wmheld", "wup"]],
];
for (const [what, scenario, observed] of REWRITTEN) {
  it(`${what}: ${BROWSER_FIRST}`, async () => {
    expect(await scenario(BROWSER_FIRST)).toEqual([]);
  });
  it.fails(
    `FAULT: ${what}: ${IPAD_FIRST} (README, What remains: "The window.")`,
    pinnedFault({ what: "what was typed into text that the other side wrote anew, unread, is gone on every side", correct: [], observed }, async (check) =>
      check(await scenario(IPAD_FIRST)),
    ),
  );
}
