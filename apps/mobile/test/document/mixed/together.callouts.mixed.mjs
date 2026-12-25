import { expect, it } from "vitest";
import { paragraph } from "./harness.mjs";
import { elementsNamed } from "./model.mjs";
import { applied, atOnce, expectSame, onePage, onIpad, ORDERS, onWeb } from "./together.mjs";

// Callouts while both sides edit at the same moment. A line in a callout is one of the families of the other `together`
// files (`cal`): typing, deleting, Enter, paste, undo, Backspace, another block type, and putting a line in a callout
// or taking it out. Here is what a callout has beside its lines: its emoji and colour, which only the browser changes,
// and the callouts and lists it can hold or stand in.

const callout = (attrs, ...content) => ({ type: "callout", attrs, content });
const bullets = (...items) => ({ type: "bulletList", content: items.map((content) => ({ type: "listItem", content })) });
/** What the server stores on each callout, in the page's order, but for who edited it last. */
const stored = ({ w, pageId }) =>
  elementsNamed(w.serverDoc(pageId), "callout").map((node) => {
    const { emoji, color, blockId } = node.getAttributes();
    return { emoji, color, blockId };
  });

/** What the browser changes on a callout with an emoji and a background, and how its lines show then. */
const CHANGES = {
  emoji: { attrs: { emoji: "🥾" }, shown: ["~🥾/blue", ""] },
  background: { attrs: { color: "red-bg" }, shown: ["~🧭/red", ""] },
  text: { attrs: { color: "green" }, shown: ["~🧭", " #green"] },
  none: { attrs: { emoji: "", color: null }, shown: ["~", ""] },
};
it.each(ORDERS)("the browser changes a callout's emoji or colour while the iPad types, makes a list and takes the next line into it: %s", async (order) => {
  const keys = Object.keys(CHANGES);
  const before = (k) => ({ emoji: "🧭", color: "blue-bg", blockId: `block-${k}` });
  const world = await onePage(
    keys.flatMap((k) => [
      callout(before(k), paragraph(`first-${k} words-${k}`), paragraph(`last-${k} end-${k}`)),
      paragraph(`below-${k}`),
      paragraph(`after-${k}`),
    ]),
  );
  const { pane, tab } = world;
  expect(stored(world)).toEqual(keys.map(before));
  await atOnce(world, order, {
    onIpad: () => {
      for (const k of keys) {
        applied(pane.typeAt(`first-${k}`, ` iword${k}`));
        applied(onIpad.setType(pane, `last-${k}`, "bullet"));
        applied(pane.typeAt(`last-${k}`, ` ilist${k}`));
        applied(pane.joinBackward(`below-${k}`));
      }
    },
    onWeb: async () => {
      for (const k of keys) {
        await tab.setAttributes("callout", `first-${k}`, CHANGES[k].attrs);
        await tab.typeAt(`words-${k}`, ` wword${k}`);
      }
    },
  });
  expect(stored(world)).toEqual(keys.map((k) => ({ ...before(k), ...CHANGES[k].attrs, ...(CHANGES[k].attrs.color === null && { color: undefined }) })));
  await expectSame(
    world,
    keys.flatMap((k) => {
      const [around, color] = CHANGES[k].shown;
      return [
        `paragraph ${around}${color}: first-${k} iword${k} words-${k} wword${k}`,
        `bullet @0 ${around} •${color}: last-${k} ilist${k} end-${k}`,
        `paragraph ${around}${color}: below-${k}`,
        `paragraph: after-${k}`,
      ];
    }),
    { once: keys.flatMap((k) => ["iword", "ilist", "wword", "first-", "last-", "end-", "below-"].map((word) => word + k)) },
  );
});

it.each(ORDERS)("both sides type and press Enter beside a callout, in it, in one inside it and in one in a list item: %s", async (order) => {
  const line = (k) => paragraph(`one-${k} two-${k}`);
  const world = await onePage([
    line("above"),
    callout({ emoji: "🌧️" }, line("outer"), callout({ emoji: "🏠", color: "blue-bg" }, line("inner")), line("wait")),
    line("beside"),
    bullets([line("item"), callout({ emoji: "⛺" }, line("camp"))], [line("next")]),
    line("tail"),
  ]);
  const { pane, tab } = world;
  const keys = ["above", "outer", "inner", "wait", "beside", "item", "camp", "next", "tail"];
  await atOnce(world, order, {
    onIpad: () => {
      for (const k of keys) applied(pane.typeAt(`one-${k}`, ` i${k}`));
      applied(pane.splitAt("two-inner"));
      applied(pane.typeInto({ ref: pane.blocks()[pane.find("two-inner").index + 1].ref, offset: 0 }, "ibelowinner"));
    },
    onWeb: async () => {
      for (const k of keys) await tab.typeAt(`two-${k}`, ` w${k}`);
      for (const k of ["wait", "camp"]) {
        await onWeb.press(tab, "Enter", `w${k}`);
        await tab.page.keyboard.type(`wbelow${k}`);
      }
    },
  });
  const typed = (k) => `one-${k} i${k} two-${k} w${k}`;
  await expectSame(
    world,
    [
      `paragraph: ${typed("above")}`,
      `paragraph ~🌧️: ${typed("outer")}`,
      `paragraph ~🌧️ ~🏠/blue: ${typed("inner")}`,
      "paragraph ~🌧️ ~🏠/blue: ibelowinner",
      `paragraph ~🌧️: ${typed("wait")}`,
      "paragraph ~🌧️: wbelowwait",
      `paragraph: ${typed("beside")}`,
      `bullet @0 •: ${typed("item")}`,
      `paragraph @0 ~⛺ +: ${typed("camp")}`,
      "paragraph @0 ~⛺ +: wbelowcamp",
      `bullet @0 •: ${typed("next")}`,
      `paragraph: ${typed("tail")}`,
    ],
    { once: [...keys.flatMap((k) => [`one-${k}`, `two-${k}`]), "ibelowinner", "wbelowwait", "wbelowcamp"] },
  );
  expect(stored(world).map(({ emoji, color }) => [emoji, color])).toEqual([
    ["🌧️", undefined],
    ["🏠", "blue-bg"],
    ["⛺", undefined],
  ]);
});

// The iPad's edit leaves two callouts: the part with more text keeps its place, and the other is written anew. So a
// new emoji of the browser's shows on the first alone.
it.each(ORDERS)(
  "the iPad takes a line out of the middle of a callout while the browser types in the part that stays and changes the emoji: %s",
  async (order) => {
    const world = await onePage([
      callout({ emoji: "🧭", color: "blue-bg", blockId: "block" }, paragraph("stays one two three"), paragraph("leaves"), paragraph("copied")),
      paragraph("after"),
    ]);
    const { pane, tab } = world;
    await atOnce(world, order, {
      onIpad: () => {
        applied(onIpad.item(pane, "leaves", "toggleCallout"));
        applied(pane.typeAt("leaves", " ileft"));
        applied(pane.typeAt("copied", " icopy"));
      },
      onWeb: async () => {
        await tab.typeAt("stays", " wstay");
        await tab.setAttributes("callout", "stays", { emoji: "🥾" });
        await tab.typeAt("after", " wafter");
      },
    });
    await expectSame(
      world,
      ["paragraph ~🥾/blue: stays wstay one two three", "paragraph: leaves ileft", "paragraph ~🧭/blue: copied icopy", "paragraph: after wafter"],
      { once: ["wstay", "ileft", "icopy", "wafter", "copied"] },
    );
    expect(stored(world)).toEqual([
      { emoji: "🥾", color: "blue-bg", blockId: "block" },
      { emoji: "🧭", color: "blue-bg", blockId: undefined },
    ]);
  },
);
