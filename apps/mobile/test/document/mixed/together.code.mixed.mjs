import { expect, it } from "vitest";
import { at } from "./families.mjs";
import { paragraph } from "./harness.mjs";
import { elementsNamed } from "./model.mjs";
import { applied, atOnce, BROWSER_FIRST, expectSame, onePage, onIpad, ORDERS, onWeb } from "./together.mjs";

// Code while both sides edit at the same moment. Its lines are lines of one block, so none of the families of the other
// `together` files is code: here both sides type, press Enter, Tab and Backspace, paste and leave the same block, on the
// page and inside a callout, a quote and a list item.

const code = (text, attrs = { language: "python" }) => ({ type: "codeBlock", attrs, content: [{ type: "text", text }] });
const PLACES = {
  page: { wrap: (block) => block, shown: "" },
  call: { wrap: (block) => ({ type: "callout", attrs: { emoji: "🧭", color: "blue-bg" }, content: [block] }), shown: " ~🧭/blue" },
  quot: { wrap: (block) => ({ type: "blockquote", content: [block, paragraph("quoted")] }), shown: " >1", after: ["paragraph >1: quoted"] },
  item: {
    wrap: (block) => ({ type: "bulletList", content: [{ type: "listItem", content: [paragraph("item"), block] }] }),
    before: ["bullet @0 •: item"],
    shown: " @0 +",
  },
};
const keys = Object.keys(PLACES);
/** A page with the same code in each place, and a line of text after each. */
const everywhere = (text) => onePage(keys.flatMap((k) => [PLACES[k].wrap(code(text(k))), paragraph(`after-${k}`)]));
/** The iPad's lines for that page: `text` as each place's code holds it, and `below` the lines that came after it there. */
const expected = (text, below = () => []) =>
  keys.flatMap((k) => {
    const { shown, before = [], after = [] } = PLACES[k];
    return [
      ...before,
      `codeBlock${shown} (Python): ${text(k).replaceAll("\n", "\u2028")}`,
      ...below(k).map((words) => `paragraph${shown}: ${words}`),
      ...after,
      `paragraph: after-${k}`,
    ];
  });
const each = (words) => keys.flatMap((k) => words.map((word) => word + k));
const stored = ({ w, pageId }) => elementsNamed(w.serverDoc(pageId), "codeBlock").map((node) => [node.getAttribute("language"), node.getAttribute("wrap")]);

it.each(ORDERS)("both sides type in the same lines of code, press Enter and Tab, delete and paste: %s", async (order) => {
  const world = await everywhere((k) => `one${k} two${k}\nthree${k} four${k}\nfive${k} six${k}`);
  const { pane, tab } = world;
  await atOnce(world, order, {
    onIpad: () => {
      for (const k of keys) {
        applied(pane.typeAt(`one${k}`, ` iword${k}`));
        const { block, offset } = pane.find(`two${k}`);
        applied(pane.splitAt(`two${k}`));
        applied(pane.typeInto({ ref: block.ref, offset: offset + 1 }, `iline${k}`));
        // Tab over every line, the ones the browser types in too.
        applied(pane.batch([{ type: "indentCode", range: { from: at(pane, `one${k}`, 0), to: at(pane, `six${k}`) } }]));
        applied(onIpad.delete(pane, ` six${k}`));
        applied(onIpad.paste(pane, `iline${k}`, `\nipaste${k}\n\tilast${k}`));
      }
    },
    onWeb: async () => {
      for (const k of keys) {
        await tab.typeAt(`three${k}`, ` wword${k}`);
        // In the middle of the line: a line break typed right before another one is the same text as one typed after it.
        await onWeb.press(tab, "Enter", `wword${k}`);
        await tab.page.keyboard.type(`wline${k}`);
        await onWeb.paste(tab, `wline${k}`, `\n\twpaste${k}`);
        await tab.typeAt(`six${k}`, ` wtail${k}`);
      }
    },
  });
  await expectSame(
    world,
    expected((k) =>
      [
        `  one${k} iword${k} two${k}`,
        `  iline${k}`,
        `ipaste${k}`,
        `\tilast${k}`,
        `  three${k} wword${k}`,
        `wline${k}`,
        `\twpaste${k} four${k}`,
        `  five${k} wtail${k}`,
      ].join("\n"),
    ),
    { once: each(["one", "two", "three", "four", "five", "iword", "iline", "ipaste", "ilast", "wword", "wline", "wpaste", "wtail"]) },
  );
  expect(stored(world)).toEqual(keys.map(() => ["python", false]));
});

it.each(ORDERS)("the iPad leaves code with Enter on its last empty line while the browser types in it: %s", async (order) => {
  const world = await everywhere((k) => `one${k} two${k}\n\n`);
  const { pane, tab } = world;
  await atOnce(world, order, {
    onIpad: () => {
      for (const k of keys) {
        const { index } = pane.find(`two${k}`);
        applied(pane.splitAt(`two${k}\u2028\u2028`));
        applied(pane.typeInto({ ref: pane.blocks()[index + 1].ref, offset: 0 }, `ibelow${k}`));
      }
    },
    onWeb: async () => {
      for (const k of keys) await tab.typeAt(`one${k}`, ` wword${k}`);
    },
  });
  await expectSame(
    world,
    expected(
      (k) => `one${k} wword${k} two${k}`,
      (k) => [`ibelow${k}`],
    ),
    { once: each(["one", "two", "wword", "ibelow"]) },
  );
});

it.each(ORDERS)("the browser leaves code with Enter on its last empty line while the iPad types in it: %s", async (order) => {
  const world = await everywhere((k) => `one${k} two${k}\n\n`);
  const { pane, tab } = world;
  await atOnce(world, order, {
    onIpad: () => {
      for (const k of keys) applied(pane.typeAt(`one${k}`, ` iword${k}`));
    },
    onWeb: async () => {
      for (const k of keys) {
        await onWeb.press(tab, "Enter", `two${k}\n\n`);
        await tab.page.keyboard.type(`wbelow${k}`);
      }
    },
  });
  await expectSame(
    world,
    expected(
      (k) => `one${k} iword${k} two${k}`,
      (k) => [`wbelow${k}`],
    ),
    { once: each(["one", "two", "iword", "wbelow"]) },
  );
});

it.each(ORDERS)("the browser changes the language and the wrapping of code while the iPad types and presses Enter in it: %s", async (order) => {
  const world = await everywhere((k) => `one${k} two${k}`);
  const { pane, tab } = world;
  await atOnce(world, order, {
    onIpad: () => {
      for (const k of keys) {
        applied(pane.typeAt(`one${k}`, ` iword${k}`));
        applied(pane.splitAt(`iword${k}`));
      }
    },
    onWeb: async () => {
      for (const k of keys) await tab.setAttributes("codeBlock", `one${k}`, { language: "go", wrap: true });
    },
  });
  await expectSame(
    world,
    expected((k) => `one${k} iword${k}\n two${k}`).map((line) => line.replace("(Python)", "(Go)")),
    { once: each(["one", "two", "iword"]) },
  );
  expect(stored(world)).toEqual(keys.map(() => ["go", true]));
});

// These write the text anew, as another heading level or a join does: the iPad reads the page before it sends them. What
// the browser types meanwhile is kept in this order; in the other it is lost, as with those (README, "Edits that move text").
it(`the iPad makes code of a line, text of code, and joins a line to code, while the browser types in the text that moves: ${BROWSER_FIRST}`, async () => {
  const world = await onePage([
    paragraph("line one"),
    code("code two\nmore"),
    paragraph("between"),
    code("code three"),
    paragraph("below four"),
    paragraph("above five"),
    code("code six\nrest"),
    paragraph("end"),
  ]);
  const { pane, tab } = world;
  await atOnce(world, BROWSER_FIRST, {
    onIpad: () => {
      applied(onIpad.setType(pane, "line one", "codeBlock"));
      applied(onIpad.setType(pane, "code two", "heading2"));
      applied(pane.joinBackward("below four"));
      applied(pane.joinBackward("code six"));
    },
    onWeb: async () => {
      for (const [n, needle] of ["line", "more", "below", "six"].entries()) await tab.typeAt(needle, ` wword${"abcd"[n]}`);
    },
  });
  await expectSame(
    world,
    [
      "codeBlock: line wworda one",
      "heading2: code two\u2028more wwordb",
      "paragraph: between",
      "codeBlock (Python): code threebelow wwordc four",
      "paragraph: above fivecode six wwordd\u2028rest",
      "paragraph: end",
    ],
    { once: ["wworda", "wwordb", "wwordc", "wwordd", "between", "above"] },
  );
});
