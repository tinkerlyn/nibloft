import { it } from "vitest";
import { pinnedFault } from "./expect.mjs";
import { at, fixtureJson, keys, parity } from "./families.mjs";

const parityCases = [
  ["Enter at the start of a heading", "prose", "Heading two", true, (p) => [{ type: "split", at: at(p, "Heading two", 0) }], keys("Enter")],
  ["Enter at the end of a heading", "prose", "Heading three", false, (p) => [{ type: "split", at: at(p, "Heading three") }], keys("Enter")],
  [
    "Backspace at the start of a paragraph",
    "prose",
    "Left is the default",
    true,
    (p) => [{ type: "joinBackward", at: at(p, "Left is the default", 0) }],
    keys("Backspace"),
  ],
  ["Backspace at the start of a later list item", "lists", "five", true, (p) => [{ type: "joinBackward", at: at(p, "five", 0) }], keys("Backspace")],
  ["indent (Tab)", "lists", "beta", true, (p) => [{ type: "indent", at: at(p, "beta", 0) }], keys("Tab")],
  ["outdent (Shift-Tab)", "lists", "Nested to-do", true, (p) => [{ type: "outdent", at: at(p, "Nested to-do", 0) }], keys("Shift+Tab")],
  ["Enter at the end of a list item", "lists", "twenty-seven", false, (p) => [{ type: "split", at: at(p, "twenty-seven") }], keys("Enter")],
  [
    "Backspace at the start of a quote in an item",
    "quotes",
    "Quote inside an item",
    true,
    (p) => [{ type: "joinBackward", at: at(p, "Quote inside an item", 0) }],
    keys("Backspace"),
  ],
  ["Enter in a quote", "quotes", "Outer", false, (p) => [{ type: "split", at: at(p, "Outer") }], keys("Enter")],
];
for (const [title, family, needle, atStart, edit, web] of parityCases) {
  it(`parity with the web: ${title} (${family})`, () => parity({ content: fixtureJson(family), needle, atStart, edit, web }));
}

const nextToList = (list) => ({
  type: "doc",
  content: [
    {
      type: list,
      content: [
        {
          type: list === "taskList" ? "taskItem" : "listItem",
          ...(list === "taskList" && { attrs: { checked: false } }),
          content: [{ type: "paragraph", content: [{ type: "text", text: "Alpha" }] }],
        },
      ],
    },
    { type: "paragraph", content: [{ type: "text", text: "Beta" }] },
  ],
});
// Known difference from the web: the web's list commands (TipTap's toggleList) join a list made next to a list of the
// same kind, so a paragraph after a bulleted list becomes its next item. The model's `convertToList`
// (packages/document-model/src/edits.ts) always makes a new list. Nothing is lost, but a numbered list made line by
// line on the iPad numbers every line "1.", and its second line cannot be indented (it is the first item of its own
// list), as the iPad-authored lists scenario showed before it was written with Enter instead.
// Both editors also keep an empty paragraph after the list.
const joinedByWeb = ["bulletList", "  listItem", "    paragraph: Alpha", "  listItem", "    paragraph: Beta", "paragraph"];
const newListOnIpad = ["bulletList", "  listItem", "    paragraph: Alpha", "bulletList", "  listItem", "    paragraph: Beta", "paragraph"];
it.fails(
  "parity with the web: a paragraph after a bulleted list made a bullet joins that list",
  pinnedFault(
    {
      what: "the iPad makes a new list next to a list of the same kind, where the web joins it",
      correct: { ipad: joinedByWeb, web: joinedByWeb },
      observed: { ipad: newListOnIpad, web: joinedByWeb },
    },
    (check) =>
      parity({
        content: nextToList("bulletList"),
        needle: "Beta",
        atStart: true,
        edit: (p) => [{ type: "setBlockType", at: at(p, "Beta", 0), blockType: "bullet" }],
        web: (tab) => tab.command("toggleBulletList"),
        check,
      }),
  ),
);
