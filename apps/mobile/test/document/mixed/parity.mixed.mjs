import { expect, it } from "vitest";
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
// A paragraph made a list item next to a list of the same kind joins that list, as the web's list commands (TipTap's
// toggleList) do: a paragraph after a bulleted list becomes its next item, so a numbered list made line by line on the
// iPad numbers its lines in order and its second line can be indented. (Once a known difference: the iPad always made a
// new list.) Both editors also keep an empty paragraph after the list.
const joinedByWeb = ["bulletList", "  listItem", "    paragraph: Alpha", "  listItem", "    paragraph: Beta", "paragraph"];
it("parity with the web: a paragraph after a bulleted list made a bullet joins that list", () =>
  parity({
    content: nextToList("bulletList"),
    needle: "Beta",
    atStart: true,
    edit: (p) => [{ type: "setBlockType", at: at(p, "Beta", 0), blockType: "bullet" }],
    web: (tab) => tab.command("toggleBulletList"),
    check: (result) => expect(result).toEqual({ ipad: joinedByWeb, web: joinedByWeb }),
  }));

/** Two bulleted lists with a paragraph between them. */
const betweenLists = {
  type: "doc",
  content: [
    { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Alpha" }] }] }] },
    { type: "paragraph", content: [{ type: "text", text: "Beta" }] },
    { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Gamma" }] }] }] },
  ],
};
// The model joins one list, the one before, where the web joins both (the README, "What remains"): a paragraph
// between two bulleted lists made a bullet leaves two lists on the iPad and one in the browser. Nothing is lost.
const bothJoined = ["bulletList", "  listItem", "    paragraph: Alpha", "  listItem", "    paragraph: Beta", "  listItem", "    paragraph: Gamma", "paragraph"];
const aboveJoined = [
  "bulletList",
  "  listItem",
  "    paragraph: Alpha",
  "  listItem",
  "    paragraph: Beta",
  "bulletList",
  "  listItem",
  "    paragraph: Gamma",
  "paragraph",
];
it.fails(
  "parity with the web: a paragraph between two bulleted lists made a bullet joins both",
  pinnedFault(
    {
      what: "the iPad joins only the list above, where the web joins both",
      correct: { ipad: bothJoined, web: bothJoined },
      observed: { ipad: aboveJoined, web: bothJoined },
    },
    (check) =>
      parity({
        content: betweenLists,
        needle: "Beta",
        atStart: true,
        edit: (p) => [{ type: "setBlockType", at: at(p, "Beta", 0), blockType: "bullet" }],
        web: (tab) => tab.command("toggleBulletList"),
        check,
      }),
  ),
);
