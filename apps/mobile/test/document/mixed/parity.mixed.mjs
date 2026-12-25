import { expect, it } from "vitest";
import { pinnedFault } from "./expect.mjs";
import { at, fixtureJson, keys, parity, statuses } from "./families.mjs";
import { paragraph } from "./harness.mjs";
import { shown } from "./model.mjs";
import { expectSame, onePage, onIpad, onWeb } from "./together.mjs";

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
  ["Enter at the end of a callout", "callouts", "rocks.", false, (p) => [{ type: "split", at: at(p, "rocks.") }], keys("Enter")],
  // The first line of a callout leaves it. "text colour" stands below a callout and "and wait." below one inside its own:
  // each joins the last line of the callout above it.
  ...["Follow the river.", "Camp by the lake.", "text colour", "and wait."].map((needle) => [
    `Backspace at the start of "${needle}"`,
    "callouts",
    needle,
    true,
    (p) => [{ type: "joinBackward", at: at(p, needle, 0) }],
    keys("Backspace"),
  ]),
  // The block menu's Callout, and what the browser's own commands make of it.
  ...["holding a list", "To pack", "Follow the river."].map((needle) => [
    `Callout on "${needle}"`,
    "callouts",
    needle,
    false,
    (p) => [{ type: "toggleCallout", at: at(p, needle) }],
    (tab) => (needle === "holding a list" ? tab.command("setCallout") : tab.command("lift", "callout")),
  ]),
];
for (const [title, family, needle, atStart, edit, web] of parityCases) {
  it(`parity with the web: ${title} (${family})`, () => parity({ content: fixtureJson(family), needle, atStart, edit, web }));
}

/** Runs each edit in a batch of its own, the next one at the caret the last left, and then types there. */
const thenType =
  (...edits) =>
  (pane) => {
    let caret;
    for (const edit of edits) {
      const [ack] = pane.batch([edit(pane, caret)]);
      expect(ack).toMatchObject({ status: "applied" });
      caret = ack.selection.from;
    }
    return [{ type: "insert", at: caret, text: "typed" }];
  };
const type = (tab) => tab.page.keyboard.type("typed");

// A divider takes the caret below it, into the text after it or a new empty paragraph.
for (const [title, texts, lines] of [
  ["with a paragraph after it", ["Above", "Below"], ["paragraph: Above", "horizontalRule", "paragraph: typedBelow"]],
  ["at the end of the page", ["Above"], ["paragraph: Above", "horizontalRule", "paragraph: typed"]],
])
  it(`parity with the web: a divider, then typing, ${title}`, () =>
    parity({
      content: { type: "doc", content: texts.map(paragraph) },
      needle: "Above",
      atStart: false,
      edit: thenType((p) => ({ type: "insertBlock", at: at(p, "Above"), blockType: "divider" })),
      web: async (tab) => {
        expect(await tab.command("setHorizontalRule")).toBe(true);
        await type(tab);
      },
      check: (result) => expect(result).toEqual({ ipad: lines, web: lines }),
    }));

// Enter on the empty line that Enter made ends the quote, the callout, the list or the to-dos, and typing goes on below. Between two
// lines of a quote or callout the first of these splits it in two and the next one takes the line out.
const enterAt = (needle) => (p, caret) => ({ type: "split", at: caret ?? at(p, needle) });
const quoted = (...texts) => ({ type: "blockquote", content: texts.map(paragraph) });
const called = (...texts) => ({ type: "callout", attrs: { emoji: "🧭", color: "blue-bg" }, content: texts.map(paragraph) });
const CALLOUT = "callout{color=blue-bg emoji=🧭}";
const listed = (list, item, attrs) => ({ type: list, content: [{ type: item, ...(attrs && { attrs }), content: [paragraph("Alpha")] }] });
for (const [title, block, presses, lines] of [
  ["a quote", quoted("Alpha"), 2, ["blockquote", "  paragraph: Alpha", "paragraph: typed"]],
  ["a quote, between two lines", quoted("Alpha", "Omega"), 2, ["blockquote", "  paragraph: Alpha", "blockquote", "  paragraph: typed", "  paragraph: Omega"]],
  [
    "a quote, between two lines, once more",
    quoted("Alpha", "Omega"),
    3,
    ["blockquote", "  paragraph: Alpha", "paragraph: typed", "blockquote", "  paragraph: Omega"],
  ],
  ["a callout", called("Alpha"), 2, [CALLOUT, "  paragraph: Alpha", "paragraph: typed"]],
  ["a callout, between two lines", called("Alpha", "Omega"), 2, [CALLOUT, "  paragraph: Alpha", CALLOUT, "  paragraph: typed", "  paragraph: Omega"]],
  ["a callout, between two lines, once more", called("Alpha", "Omega"), 3, [CALLOUT, "  paragraph: Alpha", "paragraph: typed", CALLOUT, "  paragraph: Omega"]],
  ["a bulleted list", listed("bulletList", "listItem"), 2, ["bulletList", "  listItem", "    paragraph: Alpha", "paragraph: typed"]],
  ["a numbered list", listed("orderedList", "listItem"), 2, ["orderedList{start=1}", "  listItem", "    paragraph: Alpha", "paragraph: typed"]],
  ["to-dos", listed("taskList", "taskItem", { checked: false }), 2, ["taskList", "  taskItem{checked=false}", "    paragraph: Alpha", "paragraph: typed"]],
])
  it(`parity with the web: Enter ${presses} times in ${title}, then typing`, () => {
    const all = [...lines, "paragraph: End"];
    return parity({
      content: { type: "doc", content: [block, paragraph("End")] },
      needle: "Alpha",
      atStart: false,
      edit: thenType(...Array.from({ length: presses }, () => enterAt("Alpha"))),
      web: async (tab) => {
        for (let press = 0; press < presses; press++) await tab.page.keyboard.press("Enter");
        await type(tab);
      },
      check: (result) => expect(result).toEqual({ ipad: all, web: all }),
    });
  });

// In code the keys write plain text into the block, and the third Enter at its end, or Shift-Enter, goes on below it.
const coded = (text) => ({ type: "codeBlock", attrs: { language: "python" }, content: [{ type: "text", text }] });
const CODE = "codeBlock{language=python}";
const caretAt = (p, needle, caret) => ({ from: caret ?? at(p, needle), to: caret ?? at(p, needle) });
const lineIn = (text) => ({ type: "bulletList", content: [{ type: "listItem", content: [paragraph("Item"), coded(text)] }] });
const pastedLines = "one\n\ttwo";
for (const [title, content, needle, atStart, edits, web, lines] of [
  ["Enter in the middle of a line of code", [coded("Alpha beta")], "Alpha", false, [enterAt("Alpha")], keys("Enter"), [`${CODE}: Alpha\ntyped beta`]],
  [
    "Enter at the start of code",
    [coded("Alpha")],
    "Alpha",
    true,
    [(p) => ({ type: "split", at: at(p, "Alpha", 0) })],
    keys("Enter"),
    [`${CODE}: \ntypedAlpha`],
  ],
  ["Enter twice at the end of code", [coded("Alpha")], "Alpha", false, Array(2).fill(enterAt("Alpha")), keys("Enter", "Enter"), [`${CODE}: Alpha\n\ntyped`]],
  ...[
    ["", [coded("Alpha")], [`${CODE}: Alpha`, "paragraph: typed"]],
    [
      " in a callout",
      [{ type: "callout", attrs: { emoji: "🧭", color: "blue-bg" }, content: [coded("Alpha")] }],
      [CALLOUT, `  ${CODE}: Alpha`, "  paragraph: typed"],
    ],
    [
      " in a quote",
      [{ type: "blockquote", content: [coded("Alpha"), paragraph("Last")] }],
      ["blockquote", `  ${CODE}: Alpha`, "  paragraph: typed", "  paragraph: Last"],
    ],
    [" in a list item", [lineIn("Alpha")], ["bulletList", "  listItem", "    paragraph: Item", `    ${CODE}: Alpha`, "    paragraph: typed"]],
  ].map(([where, content, lines]) => [
    `Enter three times at the end of code${where}`,
    content,
    "Alpha",
    false,
    Array(3).fill(enterAt("Alpha")),
    keys("Enter", "Enter", "Enter"),
    lines,
  ]),
  [
    "Shift-Enter in code",
    [coded("Alpha beta\n\n")],
    "Alpha",
    false,
    [(p) => ({ type: "exitCode", at: at(p, "Alpha") })],
    keys("Shift+Enter"),
    [`${CODE}: Alpha beta\n\n`, "paragraph: typed"],
  ],
  [
    "Tab in code",
    [coded("Alpha beta")],
    "Alpha",
    false,
    [(p) => ({ type: "indentCode", range: caretAt(p, "Alpha") })],
    keys("Tab"),
    [`${CODE}: Alpha  typed beta`],
  ],
  [
    "Tab and Shift-Tab in code in a list item",
    [lineIn("one\n    Alpha beta")],
    "Alpha",
    false,
    [(p) => ({ type: "outdentCode", range: caretAt(p, "Alpha") }), (p, caret) => ({ type: "indentCode", range: caretAt(p, "Alpha", caret) })],
    keys("Shift+Tab", "Tab"),
    ["bulletList", "  listItem", "    paragraph: Item", `    ${CODE}: one\n  Alpha  typed beta`],
  ],
  [
    "Backspace at the start of code below a line",
    [paragraph("Above"), coded("Alpha")],
    "Alpha",
    true,
    [(p) => ({ type: "joinBackward", at: at(p, "Alpha", 0) })],
    keys("Backspace"),
    ["paragraph: AbovetypedAlpha"],
  ],
  [
    "Backspace at the start of code at the top of the page",
    [coded("Alpha")],
    "Alpha",
    true,
    [(p) => ({ type: "joinBackward", at: at(p, "Alpha", 0) })],
    keys("Backspace"),
    ["paragraph: typedAlpha"],
  ],
  [
    "Backspace at the start of a line below code",
    [coded("Alpha"), { type: "paragraph", content: [{ type: "text", text: "Beta", marks: [{ type: "bold" }] }] }],
    "Beta",
    true,
    [(p) => ({ type: "joinBackward", at: at(p, "Beta", 0) })],
    keys("Backspace"),
    [`${CODE}: AlphatypedBeta`],
  ],
  [
    "two lines pasted into code",
    [coded("Alpha beta")],
    "Alpha",
    false,
    [(p) => ({ type: "paste", range: caretAt(p, "Alpha"), text: pastedLines })],
    (tab) => tab.paste(pastedLines, "<p><strong>one</strong></p><p>two</p>"),
    [`${CODE}: Alphaone\n\ttwotyped beta`],
  ],
  [
    "Code block on a line of text",
    [paragraph("Alpha beta")],
    "Alpha",
    false,
    [(p) => ({ type: "setBlockType", at: at(p, "Alpha"), blockType: "codeBlock" })],
    async (tab) => expect(await tab.command("toggleCodeBlock")).toBe(true),
    ["codeBlock: Alphatyped beta"],
  ],
  [
    "Text on code",
    [coded("Alpha beta")],
    "Alpha",
    false,
    [(p) => ({ type: "setBlockType", at: at(p, "Alpha"), blockType: "paragraph" })],
    async (tab) => expect(await tab.command("setParagraph")).toBe(true),
    ["paragraph: Alphatyped beta"],
  ],
])
  it(`parity with the web: ${title}, then typing`, () => {
    const all = [...lines, "paragraph: End"];
    return parity({
      content: { type: "doc", content: [...content, paragraph("End")] },
      needle,
      atStart,
      edit: thenType(...edits),
      web: async (tab) => {
        await web(tab);
        await type(tab);
      },
      check: (result) => expect(result).toEqual({ ipad: all, web: all }),
    });
  });
// The first line is indented where the selection starts, on both sides.
it.each([
  ["Tab", "indentCode", "o  ne\n    two\n  three\nfour"],
  ["Shift+Tab", "outdentCode", "one\ntwo\nthree\nfour"],
])("parity with the web: %s over lines of code", (press, type, text) => {
  const lines = [`${CODE}: ${text}`, "paragraph: End"];
  return parity({
    content: { type: "doc", content: [coded("one\n  two\nthree\nfour"), paragraph("End")] },
    needle: "one",
    atStart: true,
    edit: (p) => [{ type, range: { from: at(p, "o", 1), to: at(p, "three") } }],
    web: async (tab) => {
      await tab.selectText("ne", "three");
      await tab.press(press);
    },
    check: (result) => expect(result).toEqual({ ipad: lines, web: lines }),
  });
});
// The web leaves newline characters in the line of text it makes of code, which it draws as line breaks and no other
// command of its own writes; the iPad writes the web's line break.
it('known difference (README, Known differences from the web: "Code"): code of several lines made a line of text', () =>
  parity({
    content: { type: "doc", content: [coded("Alpha\nbeta"), paragraph("End")] },
    needle: "Alpha",
    atStart: true,
    edit: (p) => [{ type: "joinBackward", at: at(p, "Alpha", 0) }],
    web: keys("Backspace"),
    check: (result) =>
      expect(result).toEqual({
        ipad: ["paragraph: Alpha\u2028beta", "paragraph: End"],
        web: ["paragraph: Alpha\nbeta", "paragraph: End"],
      }),
  }));

// Toggles, open or closed on both sides: Enter never divides a title, and Backspace at its start takes the toggle away.
const folded = (title, ...held) => ({
  type: "details",
  content: [
    { type: "detailsSummary", ...(title && { content: [{ type: "text", text: title }] }) },
    { type: "detailsContent", content: held.map((text) => (text ? paragraph(text) : { type: "paragraph" })) },
  ],
});
const unfolded = (title, ...held) => ["details", `  detailsSummary: ${title}`, "  detailsContent", ...held.map((text) => `    paragraph: ${text}`)];
const backspaceAt = (needle) => (p, caret) => ({ type: "joinBackward", at: caret ?? at(p, needle, 0) });
for (const [title, content, open, needle, atStart, edits, web, lines] of [
  ...[
    ["in the middle of the title of an open toggle", folded("Alpha beta", "Held"), true, unfolded("Alpha beta", "typed", "Held")],
    ["in the title of an open toggle with nothing in it", folded("Alpha", ""), true, unfolded("Alpha", "typed")],
    ["in the middle of the title of a closed toggle", folded("Alpha beta", "Held"), false, [...unfolded("Alpha beta", "Held"), "paragraph: typed"]],
  ].map(([where, toggle, open, lines]) => [`Enter ${where}`, [toggle], open, "Alpha", false, [enterAt("Alpha")], keys("Enter"), lines]),
  ...[true, false].map((open) => [
    `Backspace at the start of the title of ${open ? "an open" : "a closed"} toggle`,
    [paragraph("Above"), folded("Alpha beta", "Held")],
    open,
    "Alpha",
    true,
    [backspaceAt("Alpha")],
    keys("Backspace"),
    ["paragraph: Above", "paragraph: typedAlpha beta", "paragraph: Held"],
  ]),
  [
    "Backspace on the empty line that Enter in a title made",
    [folded("Alpha", "Held")],
    true,
    "Alpha",
    false,
    [enterAt("Alpha"), backspaceAt()],
    keys("Enter", "Backspace"),
    unfolded("Alphatyped", "Held"),
  ],
  [
    "Backspace on an empty line below a closed toggle",
    [folded("Alpha", "Held")],
    false,
    "Alpha",
    false,
    [enterAt("Alpha"), backspaceAt()],
    keys("Enter", "Backspace"),
    unfolded("Alphatyped", "Held"),
  ],
])
  it(`parity with the web: ${title}, then typing`, () => {
    const all = [...lines, "paragraph: End"];
    return parity({
      content: { type: "doc", content: [...content, paragraph("End")] },
      needle,
      atStart,
      open,
      edit: thenType(...edits),
      web: async (tab) => {
        await web(tab);
        await type(tab);
      },
      check: (result) => expect(result).toEqual({ ipad: all, web: all }),
    });
  });
// The web's own rule is the iPad's, as its extension alone shows (documentModelToggle.test.ts in apps/web). But that takes a
// line for an empty one only until the app has written on it who made it, a moment after the first Enter. From then on
// Enter stays in the toggle: a fault of the web, issue 164.
it('known difference (README, Known differences from the web: "Toggles"): Enter twice at the end of a toggle, then typing', () =>
  parity({
    content: { type: "doc", content: [folded("Alpha", "Held"), paragraph("End")] },
    needle: "Held",
    atStart: false,
    open: true,
    edit: thenType(enterAt("Held"), enterAt("Held")),
    web: async (tab) => {
      await tab.press("Enter");
      await tab.page.waitForFunction(() => {
        const { doc } = document.querySelector(".ProseMirror").editor.state;
        let stamped = false;
        doc.descendants((node) => void (stamped ||= node.type.name === "paragraph" && !node.content.size && !!node.attrs.editedBy));
        return stamped;
      });
      await tab.press("Enter");
      await type(tab);
    },
    check: (result) =>
      expect(result).toEqual({
        ipad: [...unfolded("Alpha", "Held"), "paragraph: typed", "paragraph: End"],
        web: ["details", "  detailsSummary: Alpha", "  detailsContent", "    paragraph: Held", "    paragraph", "    paragraph: typed", "paragraph: End"],
      }),
  }));

// Quote takes the caret's line in, one with text or the empty one that Enter made, and takes a quoted line out. Divider
// takes the place of an empty line. In a list or a quote, the iPad puts it below the whole list or quote instead.
const insertAt = (blockType, needle) => (p, caret) => ({ type: "insertBlock", at: caret ?? at(p, needle), blockType });
const MENU = 'known difference (README, Known differences from the web: "Divider in the block type menu")';
const inQuote = ["blockquote", "  paragraph: Abovetyped", "paragraph: Below"];
for (const [title, content, emptyLine, blockType, ipad, web = ipad] of [
  [
    "Quote on an empty line",
    [paragraph("Above"), paragraph("Below")],
    true,
    "quote",
    ["paragraph: Above", "blockquote", "  paragraph: typed", "paragraph: Below"],
  ],
  ["Quote on the empty last line", [paragraph("Above")], true, "quote", ["paragraph: Above", "blockquote", "  paragraph: typed", "paragraph"]],
  ["Quote on a line with text", [paragraph("Above"), paragraph("Below")], false, "quote", inQuote],
  ["Quote on a quoted line", [quoted("Above"), paragraph("Below")], false, "quote", ["paragraph: Abovetyped", "paragraph: Below"]],
  [
    "Quote on the first of two quoted lines",
    [quoted("Above", "Below")],
    false,
    "quote",
    ["paragraph: Abovetyped", "blockquote", "  paragraph: Below", "paragraph"],
  ],
  ["Divider on an empty line", [paragraph("Above"), paragraph("Below")], true, "divider", ["paragraph: Above", "horizontalRule", "paragraph: typedBelow"]],
  ["Divider on the empty last line", [paragraph("Above")], true, "divider", ["paragraph: Above", "horizontalRule", "paragraph: typed"]],
  [
    `${MENU}: Divider on an empty line of a quote`,
    [quoted("Above", "Below"), paragraph("After")],
    true,
    "divider",
    ["blockquote", "  paragraph: Above", "  paragraph", "  paragraph: Below", "horizontalRule", "paragraph: typedAfter"],
    ["blockquote", "  paragraph: Above", "  horizontalRule", "  paragraph: typedBelow", "paragraph: After"],
  ],
])
  it(`${web === ipad ? "parity with the web: " : ""}${title}, then typing`, () =>
    parity({
      content: { type: "doc", content },
      needle: "Above",
      atStart: false,
      edit: thenType(...(emptyLine ? [enterAt("Above")] : []), insertAt(blockType, "Above")),
      web: async (tab) => {
        if (emptyLine) await tab.page.keyboard.press("Enter");
        expect(await tab.command(blockType === "quote" ? "toggleBlockquote" : "setHorizontalRule")).toBe(true);
        await type(tab);
      },
      check: (result) => expect(result).toEqual({ ipad, web }),
    }));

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

// Another list kind chosen in a list changes the whole list the caret is in, its nested lists too when to-dos are made or
// unmade, and it joins a list of the new kind beside it.
const listOf = (list, ...items) => ({ type: list, content: items });
const itemOf = (text, ...content) => ({ type: "listItem", content: [paragraph(text), ...content] });
const todoOf = (checked, text, ...content) => ({ type: "taskItem", attrs: { checked }, content: [paragraph(text), ...content] });
const nestedBullets = listOf("bulletList", itemOf("Alpha"), itemOf("Beta", listOf("bulletList", itemOf("Deep"))));
const nestedTodos = listOf("taskList", todoOf(true, "Alpha"), todoOf(false, "Beta", listOf("taskList", todoOf(true, "Deep"))));
for (const [title, content, blockType, command, lines] of [
  [
    "bullets made numbers",
    [nestedBullets],
    "ordered",
    "toggleOrderedList",
    [
      "orderedList{start=1}",
      "  listItem",
      "    paragraph: Alpha",
      "  listItem",
      "    paragraph: Betatyped",
      "    bulletList",
      "      listItem",
      "        paragraph: Deep",
    ],
  ],
  [
    "bullets made to-dos",
    [nestedBullets],
    "task",
    "toggleTaskList",
    [
      "taskList",
      "  taskItem{checked=false}",
      "    paragraph: Alpha",
      "  taskItem{checked=false}",
      "    paragraph: Betatyped",
      "    taskList",
      "      taskItem{checked=false}",
      "        paragraph: Deep",
    ],
  ],
  [
    "to-dos made bullets",
    [nestedTodos],
    "bullet",
    "toggleBulletList",
    [
      "bulletList",
      "  listItem",
      "    paragraph: Alpha",
      "  listItem",
      "    paragraph: Betatyped",
      "    bulletList",
      "      listItem",
      "        paragraph: Deep",
    ],
  ],
  [
    "bullets below numbers made numbers",
    [listOf("orderedList", itemOf("Alpha")), listOf("bulletList", itemOf("Beta"))],
    "ordered",
    "toggleOrderedList",
    ["orderedList{start=1}", "  listItem", "    paragraph: Alpha", "  listItem", "    paragraph: Betatyped"],
  ],
])
  it(`parity with the web: ${title}, then typing`, () => {
    const all = [...lines, "paragraph: End"];
    return parity({
      content: { type: "doc", content: [...content, paragraph("End")] },
      needle: "Beta",
      atStart: false,
      edit: thenType((p) => ({ type: "setBlockType", at: at(p, "Beta"), blockType })),
      web: async (tab) => {
        expect(await tab.command(command)).toBe(true);
        await type(tab);
      },
      check: (result) => expect(result).toEqual({ ipad: all, web: all }),
    });
  });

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

// Backspace at the start of a line beside a quote. TipTap's quote handles the key itself; the iPad joins as ProseMirror's
// own command does, which is what the model's comparison tests call. No text is lost on either side.
const DIFFERS = 'known difference (README, Known differences from the web: "Backspace beside a quote")';
it(`${DIFFERS}: at the start of a later line of a quote, the iPad joins it to the line above, and the web takes it out of the quote`, () =>
  parity({
    content: { type: "doc", content: [quoted("Quoted", "Second"), paragraph("After")] },
    needle: "Second",
    atStart: true,
    edit: (p) => [{ type: "joinBackward", at: at(p, "Second", 0) }],
    web: keys("Backspace"),
    check: (result) =>
      expect(result).toEqual({
        ipad: ["blockquote", "  paragraph: QuotedSecond", "paragraph: After"],
        web: ["blockquote", "  paragraph: Quoted", "paragraph: Second", "paragraph: After"],
      }),
  }));
it(`${DIFFERS}: at the start of the paragraph after a quote, the iPad takes it into the quote as a line of its own, and the web joins it to the quote's last line`, () =>
  parity({
    content: { type: "doc", content: [quoted("Quoted"), paragraph("After"), paragraph("Last")] },
    needle: "After",
    atStart: true,
    edit: (p) => [{ type: "joinBackward", at: at(p, "After", 0) }],
    web: keys("Backspace"),
    check: (result) =>
      expect(result).toEqual({
        ipad: ["blockquote", "  paragraph: Quoted", "  paragraph: After", "paragraph: Last"],
        web: ["blockquote", "  paragraph: QuotedAfter", "paragraph: Last"],
      }),
  }));

// What the iPad does not do, and what the browser makes of it: it takes a list item's first line out of the list as a
// heading, and takes one level off a nested item. (The browser alone changes the last list's kind here.)
it("the iPad refuses to make a list item's first line a heading and a nested item a paragraph, and changes nothing", async () => {
  const item = (...content) => ({ type: "listItem", content });
  const bullets = (...items) => ({ type: "bulletList", content: items });
  const world = await onePage([
    ...[bullets(item(paragraph("headone")), item(paragraph("headtwo"))), paragraph("between")],
    ...[bullets(item(paragraph("nestone"), bullets(item(paragraph("nesttwo"))))), paragraph("beside")],
    ...[bullets(item(paragraph("kindone")), item(paragraph("kindtwo"))), paragraph("last")],
  ]);
  const { w, ipad, pageId, pane, tab } = world;
  const before = shown(pane.blocks());
  for (const [needle, blockType] of [
    ["headtwo", "heading2"],
    ["nesttwo", "paragraph"],
  ])
    expect(statuses(onIpad.setType(pane, needle, blockType)), `${needle}: ${blockType}`).toEqual(["refused:unsupported"]);
  await expectSame(world, before);
  await onWeb.command(tab, "headtwo", "toggleHeading", { level: 2 });
  await onWeb.command(tab, "nesttwo", "toggleBulletList");
  await onWeb.command(tab, "kindtwo", "toggleOrderedList");
  await w.converge(pageId, ipad, tab);
  await expectSame(world, [
    "bullet @0 •: headone",
    "heading2: headtwo",
    "paragraph: between",
    "bullet @0 •: nestone",
    "bullet @0 •: nesttwo",
    "paragraph: beside",
    "ordered @0 1.: kindone",
    "ordered @0 2.: kindtwo",
    "paragraph: last",
  ]);
});
