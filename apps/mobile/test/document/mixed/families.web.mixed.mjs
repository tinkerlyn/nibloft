import { expect, it } from "vitest";
import * as Y from "yjs";
import { pinnedFault } from "./expect.mjs";
import {
  at,
  atomsJson,
  blockAfter,
  cardElements,
  fixtureJson,
  futureContent,
  golden,
  mentionsJson,
  opaqueJson,
  script,
  settled,
  span,
  statuses,
  storedJson,
  webAuthored,
  webOpens,
  whole,
} from "./families.mjs";
import { mixedWorld } from "./harness.mjs";
import { count, elementsNamed, fingerprint, outline, sameSeen, seen, shown } from "./model.mjs";
import { applied } from "./together.mjs";

// Block-family fixtures written on the web: the browser writes each family through its own editor, the iPad shows the
// editor's golden display of it, runs its edit script, and the browser shows the expected document; then a browser
// that never had the page opens the result without writing anything.

/** Edits of the callouts the web wrote, in all their forms. */
const CALLOUT_EDITS = [
  (p) => [{ type: "insert", at: { block: blockAfter(p, "Follow the river."), offset: 0 }, text: "ifilledempty" }],
  (p) => [{ type: "split", at: at(p, "rocks.") }],
  (p) => [{ type: "insert", at: { block: blockAfter(p, "Mind the wet rocks."), offset: 0 }, text: "ibelowrocks" }],
  (p) => [{ type: "setBlockType", at: at(p, "No picture", 0), blockType: "heading2" }],
  (p) => [{ type: "split", at: at(p, "Lamp") }],
  (p) => [{ type: "insert", at: { block: blockAfter(p, "Lamp"), offset: 0 }, text: "ilantern" }],
  (p) => [{ type: "insert", at: at(p, "the lake"), text: " ilake" }],
  (p) => [{ type: "toggleCallout", at: at(p, "stay at", 0) }],
  (p) => [{ type: "joinBackward", at: at(p, "and wait.", 0) }],
  (p) => [{ type: "toggleCallout", at: at(p, "after the callouts", 0) }],
];

/** Edits of the toggles the web wrote, all open on the iPad but one. */
const TOGGLE_EDITS = [
  (p) => [{ type: "insert", at: at(p, "Birds"), text: " ititle" }],
  (p) => [{ type: "split", at: at(p, "Heron") }],
  (p) => [{ type: "insert", at: { block: blockAfter(p, "Heron"), offset: 0 }, text: "ibelowheron" }],
  (p) => [{ type: "setBlockType", at: at(p, "Coot", 0), blockType: "bullet" }],
  (p) => [{ type: "split", at: at(p, "Ducks", 2) }],
  (p) => [{ type: "insert", at: { block: blockAfter(p, "Ducks"), offset: 0 }, text: "ifirst" }],
  (p) => [{ type: "joinBackward", at: at(p, "Nothing inside", 0) }],
  // On an open title it is a line again, and so is what the toggle held; nested, both stay in the outer one.
  (p) => [{ type: "toggleDetails", at: at(p, "Inner", 0) }],
  (p) => [{ type: "insert", at: at(p, "Bridge"), text: " ibridge" }],
  (p) => [{ type: "toggleMark", range: whole(p, "See"), mark: { type: "italic" } }],
  // Closed: Enter in its title goes on below it.
  (p) => {
    p.disclose("Outer", false);
    return [{ type: "split", at: at(p, "Outer") }];
  },
  (p) => [{ type: "insert", at: { block: blockAfter(p, "Outer"), offset: 0 }, text: "ibelowouter" }],
  (p) => [{ type: "toggleDetails", at: at(p, "after the toggles", 0) }],
  (p) => [{ type: "insert", at: { block: blockAfter(p, "after the toggles"), offset: 0 }, text: "iheld" }],
];

/** Edits of the code the web wrote: as many as it has blocks, and one of a line of text. */
const CODE_EDITS = [
  (p) => [{ type: "insert", at: at(p, "plain words"), text: ' "iquoted"' }],
  (p) => [{ type: "split", at: at(p, "that wraps") }],
  (p) => [{ type: "insert", at: { block: blockAfter(p, "empty"), offset: 0 }, text: "print()" }],
  // The text ends in an empty line: Enter adds one more, and the next Enter leaves the code.
  (p) => [{ type: "split", at: at(p, "third\u2028") }],
  (p) => [{ type: "split", at: at(p, "third\u2028\u2028") }],
  (p) => [{ type: "insert", at: { block: blockAfter(p, "first\u2028\u2028third"), offset: 0 }, text: "ibelowcode" }],
  (p) => [{ type: "indentCode", range: whole(p, "if ok {\u2028\tgo()") }],
  (p) => [{ type: "paste", range: { from: at(p, "row 240"), to: at(p, "row 240") }, text: "\n\trow 241\r\nrow 242" }],
  (p) => [{ type: "setBlockType", at: at(p, "after the code", 0), blockType: "codeBlock" }],
];

it("paragraphs written on the web: typing, replace, split and join on the iPad keep alignment and colour", async () => {
  const world = await webAuthored("prose");
  const { pane } = world;
  const acks = script(pane, [
    (p) => [{ type: "insert", at: at(p, "Centered"), text: " itypedcenter" }],
    (p) => [{ type: "replace", range: whole(p, "Green"), text: "Verdant" }],
    (p) => [{ type: "split", at: at(p, "Right", 2) }],
    (p) => [{ type: "joinBackward", at: at(p, "Left is the default", 0) }],
    (p) => [{ type: "insert", at: { block: p.blocks()[4].ref, offset: 0 }, text: "ifilledempty" }],
  ]);
  expect(acks).toEqual([["applied"], ["applied"], ["applied"], ["applied"], ["applied"]]);
  const lines = await settled(world);
  expect(shown(world.pane.blocks())).toEqual([
    "heading1: Heading one",
    "heading2: Heading two",
    "heading3: Heading three",
    "paragraph: Plain paragraph with é, 😀 and 雨.",
    "paragraph: ifilledempty",
    "paragraph |center: Centered itypedcenter",
    "paragraph |right: Ri",
    "paragraph |right: ght",
    "paragraph |justify: JustifiedLeft is the default",
    "paragraph #green: Verdant text",
    "paragraph: A background colour the input does not draw",
    "paragraph: line one\u2028line two\u2028\u2028after an empty line\u2028",
    "divider",
    "paragraph: after the divider",
  ]);
  expect(lines).toEqual([
    "heading{level=1}: Heading one",
    "heading{level=2}: Heading two",
    "heading{level=3}: Heading three",
    "paragraph: Plain paragraph with é, 😀 and 雨.",
    "paragraph: ifilledempty",
    "paragraph{textAlign=center}: Centered itypedcenter",
    "paragraph{textAlign=right}: Ri",
    "paragraph{textAlign=right}: ght",
    "paragraph{textAlign=justify}: JustifiedLeft is the default",
    "paragraph{color=green}: Verdant text",
    "paragraph{color=red-bg}: A background colour the input does not draw",
    "paragraph: line one\u2028line two\u2028\u2028after an empty line\u2028",
    "horizontalRule",
    "paragraph: after the divider",
  ]);
  await webOpens(world.w, world.pageId, lines);
});

it("headings written on the web: type changes both ways and Enter at start and end on the iPad", async () => {
  const world = await webAuthored("prose");
  const acks = script(world.pane, [
    (p) => [{ type: "setBlockType", at: at(p, "Heading one", 0), blockType: "paragraph" }],
    (p) => [{ type: "setBlockType", at: at(p, "Plain paragraph", 0), blockType: "heading2" }],
    (p) => [{ type: "setBlockType", at: at(p, "Heading three", 0), blockType: "heading1" }],
    (p) => [{ type: "split", at: at(p, "Heading two", 0) }],
    (p) => [{ type: "split", at: at(p, "Heading three") }],
    (p) => [{ type: "insert", at: { block: p.blocks()[p.text().indexOf("Heading three") + 1].ref, offset: 0 }, text: "iafterheading" }],
  ]);
  expect(acks).toEqual([["applied"], ["applied"], ["applied"], ["applied"], ["applied"], ["applied"]]);
  const lines = await settled(world);
  expect(shown(world.pane.blocks())).toEqual([
    "paragraph: Heading one",
    "paragraph",
    "heading2: Heading two",
    "heading1: Heading three",
    "paragraph: iafterheading",
    "heading2: Plain paragraph with é, 😀 and 雨.",
    "paragraph",
    "paragraph |center: Centered",
    "paragraph |right: Right",
    "paragraph |justify: Justified",
    "paragraph: Left is the default",
    "paragraph #green: Green text",
    "paragraph: A background colour the input does not draw",
    "paragraph: line one\u2028line two\u2028\u2028after an empty line\u2028",
    "divider",
    "paragraph: after the divider",
  ]);
  expect(lines).toEqual([
    "paragraph: Heading one",
    "paragraph",
    "heading{level=2}: Heading two",
    "heading{level=1}: Heading three",
    "paragraph: iafterheading",
    "heading{level=2}: Plain paragraph with é, 😀 and 雨.",
    "paragraph",
    "paragraph{textAlign=center}: Centered",
    "paragraph{textAlign=right}: Right",
    "paragraph{textAlign=justify}: Justified",
    "paragraph: Left is the default",
    "paragraph{color=green}: Green text",
    "paragraph{color=red-bg}: A background colour the input does not draw",
    "paragraph: line one\u2028line two\u2028\u2028after an empty line\u2028",
    "horizontalRule",
    "paragraph: after the divider",
  ]);
  await webOpens(world.w, world.pageId, lines);
});

it("lists written on the web: check, indent, outdent, Enter on an empty item and Backspace at the start on the iPad", async () => {
  const world = await webAuthored("lists", { trailing: true });
  const acks = script(world.pane, [
    (p) => [{ type: "toggleTask", at: at(p, "Open", 0) }],
    (p) => [{ type: "indent", at: at(p, "beta", 0) }],
    (p) => [{ type: "outdent", at: at(p, "Nested to-do", 0) }],
    (p) => [{ type: "split", at: at(p, "twenty-seven") }],
    (p) => [{ type: "split", at: { block: p.blocks()[p.text().indexOf("twenty-seven") + 1].ref, offset: 0 } }],
    (p) => [{ type: "insert", at: { block: p.blocks()[p.text().indexOf("twenty-seven") + 1].ref, offset: 0 }, text: "iafterlist" }],
    (p) => [{ type: "joinBackward", at: at(p, "five", 0) }],
    (p) => [{ type: "insert", at: at(p, "One, continued"), text: " icontinued" }],
  ]);
  expect(acks).toEqual([["applied"], ["applied"], ["applied"], ["applied"], ["applied"], ["applied"], ["applied"], ["applied"]]);
  const lines = await settled(world);
  expect(shown(world.pane.blocks())).toEqual([
    "bullet @0 •: One",
    "paragraph @0 +: One, continued icontinued",
    "bullet @1 •: One.a",
    "ordered @2 3.: Deep",
    "bullet @1 •: One.b",
    "bullet @0 •: Two",
    "heading3 @0 +: A heading inside two",
    "bullet @0 • #red: Three in red",
    "ordered @0 a.: alpha",
    "ordered @1 1.: beta",
    "ordered @0 b.: gamma",
    "ordered @0 IV.: four",
    "paragraph: five",
    "ordered @0 Z.: twenty-six",
    "ordered @0 AA.: twenty-seven",
    "paragraph: iafterlist",
    "task @0 [x]: Done",
    "task @0 [ ]: Nested to-do",
    "task @0 [x]: Open",
    "paragraph @0 +: Open, continued",
    "bullet @0 •: A bullet",
    "task @1 [x]: A to-do inside a bullet",
    "paragraph",
  ]);
  expect(lines).toEqual([
    "bulletList",
    "  listItem",
    "    paragraph: One",
    "    paragraph: One, continued icontinued",
    "    bulletList",
    "      listItem",
    "        paragraph: One.a",
    "        orderedList{start=3}",
    "          listItem",
    "            paragraph: Deep",
    "      listItem",
    "        paragraph: One.b",
    "  listItem",
    "    paragraph: Two",
    "    heading{level=3}: A heading inside two",
    "  listItem{color=red}",
    "    paragraph: Three in red",
    "orderedList{start=1 type=a}",
    "  listItem",
    "    paragraph: alpha",
    "    orderedList{start=1}",
    "      listItem",
    "        paragraph: beta",
    "  listItem",
    "    paragraph: gamma",
    "orderedList{start=4 type=I}",
    "  listItem",
    "    paragraph: four",
    "paragraph: five",
    "orderedList{start=26 type=A}",
    "  listItem",
    "    paragraph: twenty-six",
    "  listItem",
    "    paragraph: twenty-seven",
    "paragraph: iafterlist",
    "taskList",
    "  taskItem{checked=true}",
    "    paragraph: Done",
    "  taskItem{checked=false}",
    "    paragraph: Nested to-do",
    "  taskItem{checked=true}",
    "    paragraph: Open",
    "    paragraph: Open, continued",
    "bulletList",
    "  listItem",
    "    paragraph: A bullet",
    "    taskList",
    "      taskItem{checked=true}",
    "        paragraph: A to-do inside a bullet",
    "paragraph",
  ]);
  await webOpens(world.w, world.pageId, lines);
});

it("quotes written on the web: Enter, Backspace lift, a new quote and typing in a quoted list on the iPad", async () => {
  const world = await webAuthored("quotes", { trailing: true });
  const acks = script(world.pane, [
    (p) => [{ type: "split", at: at(p, "Outer") }],
    (p) => [{ type: "insert", at: { block: p.blocks()[p.text().indexOf("Outer") + 1].ref, offset: 0 }, text: "iquotedline" }],
    (p) => [{ type: "joinBackward", at: at(p, "Quote inside an item", 0) }],
    (p) => [{ type: "insertBlock", at: { block: p.blocks().at(-1).ref, offset: 0 }, blockType: "quote" }],
    (p) => {
      const after = p.text().indexOf("Quote inside an item");
      const index = p.blocks().findIndex((block, i) => i > after && block.quote === 1 && block.runs.length === 0);
      return [{ type: "insert", at: { block: p.blocks()[index].ref, offset: 0 }, text: "inewquote" }];
    },
    (p) => [{ type: "insert", at: at(p, "Quoted item"), text: " iquoteditem" }],
  ]);
  expect(acks).toEqual([["applied"], ["applied"], ["applied"], ["applied"], ["applied"], ["applied"]]);
  const lines = await settled(world);
  expect(shown(world.pane.blocks())).toEqual([
    "paragraph >1: Outer",
    "paragraph >1: iquotedline",
    "paragraph >2: Inner",
    "paragraph >3: Innermost",
    "paragraph >1: Outer again",
    "bullet @0 >1 • #blue: Quoted item iquoteditem",
    "paragraph @0 >1 + #blue: Quoted continuation",
    "divider >1",
    "bullet @0 •: Item with a quote",
    "paragraph @0 +: Quote inside an item",
    "paragraph >1: inewquote",
    "paragraph",
  ]);
  expect(lines).toEqual([
    "blockquote",
    "  paragraph: Outer",
    "  paragraph: iquotedline",
    "  blockquote",
    "    paragraph: Inner",
    "    blockquote",
    "      paragraph: Innermost",
    "  paragraph: Outer again",
    "blockquote{color=blue}",
    "  bulletList",
    "    listItem",
    "      paragraph: Quoted item iquoteditem",
    "      paragraph: Quoted continuation",
    "  horizontalRule",
    "bulletList",
    "  listItem",
    "    paragraph: Item with a quote",
    "    paragraph: Quote inside an item",
    "blockquote",
    "  paragraph: inewquote",
    "paragraph",
  ]);
  await webOpens(world.w, world.pageId, lines);
});

it("callouts written on the web: typing, Enter, Backspace, another type and a list in them, and lines put in and taken out on the iPad, keep each emoji and colour", async () => {
  const world = await webAuthored("callouts");
  const acks = script(world.pane, CALLOUT_EDITS);
  expect(acks).toEqual(CALLOUT_EDITS.map(() => ["applied"]));
  const lines = await settled(world);
  expect(shown(world.pane.blocks())).toEqual([
    "paragraph: background colour",
    "paragraph ~🧭/blue: Follow the river.",
    "paragraph ~🧭/blue: ifilledempty",
    "paragraph: text colour",
    "paragraph ~🥾 #red: Mind the [wet]{bold} rocks.",
    "paragraph ~🥾 #red: ibelowrocks",
    "paragraph: without emoji",
    "heading2 ~: No picture on this one.",
    "paragraph: holding a list",
    "heading3 ~🎒: To pack",
    "bullet @0 ~🎒 •: Rope",
    "ordered @1 ~🎒 2.: Long",
    "ordered @1 ~🎒 3.: Short",
    "bullet @0 ~🎒 •: Lamp",
    "bullet @0 ~🎒 •: ilantern",
    "task @0 ~🎒 [x]: Water",
    "task @0 ~🎒 [ ]: Bread",
    "paragraph: inside a list item",
    "bullet @0 •: Second day",
    "paragraph @0 ~⛺ +: Camp by the lake ilake.",
    "bullet @0 •: Third day",
    "paragraph: two nested",
    "paragraph ~🌧️: If it rains",
    "paragraph ~🌧️: stay at the hutand wait.",
    "paragraph ~~💡: after the callouts",
    "paragraph",
  ]);
  expect(lines).toEqual([
    "paragraph: background colour",
    "callout{color=blue-bg emoji=🧭}",
    "  paragraph: Follow the river.",
    "  paragraph: ifilledempty",
    "paragraph: text colour",
    "callout{color=red emoji=🥾}",
    "  paragraph: Mind the [wet]{bold} rocks.",
    "  paragraph: ibelowrocks",
    "paragraph: without emoji",
    "callout",
    "  heading{level=2}: No picture on this one.",
    "paragraph: holding a list",
    "callout{emoji=🎒}",
    "  heading{level=3}: To pack",
    "  bulletList",
    "    listItem",
    "      paragraph: Rope",
    "      orderedList{start=2}",
    "        listItem",
    "          paragraph: Long",
    "        listItem",
    "          paragraph: Short",
    "    listItem",
    "      paragraph: Lamp",
    "    listItem",
    "      paragraph: ilantern",
    "  taskList",
    "    taskItem{checked=true}",
    "      paragraph: Water",
    "    taskItem{checked=false}",
    "      paragraph: Bread",
    "paragraph: inside a list item",
    "bulletList",
    "  listItem",
    "    paragraph: Second day",
    "    callout{emoji=⛺}",
    "      paragraph: Camp by the lake ilake.",
    "  listItem",
    "    paragraph: Third day",
    "paragraph: two nested",
    "callout{emoji=🌧️}",
    "  paragraph: If it rains",
    "  paragraph: stay at the hutand wait.",
    "callout{emoji=💡}",
    "  paragraph: after the callouts",
    "paragraph",
  ]);
  await webOpens(world.w, world.pageId, lines);
});

it("toggles written on the web: typing, Enter, Backspace, another type, a list and a mark in titles and in what they hold, and lines put in and taken out on the iPad, keep each level", async () => {
  const world = await webAuthored("toggles");
  const acks = script(world.pane, TOGGLE_EDITS);
  expect(acks).toEqual(TOGGLE_EDITS.map(() => ["applied"]));
  const lines = await settled(world);
  expect(shown(world.pane.blocks())).toEqual([
    "paragraph: heading level 1",
    "heading1 ▾: Birds ititle",
    "paragraph ^: Heron",
    "paragraph ^: ibelowheron",
    "paragraph: heading level 2",
    "heading2 ▾ #green: Water birds",
    "paragraph ^ #green: Grebe",
    "bullet @0 ^ • #green: Coot",
    "paragraph: heading level 3",
    "heading3 ▾: Ducks",
    "paragraph ^: ifirst",
    "paragraph ^: Teal",
    "paragraph: empty title",
    "paragraph ▾",
    "paragraph ^: Under no title",
    "paragraph: empty content",
    "paragraph: Nothing inside",
    "paragraph",
    "paragraph: nested",
    "paragraph ▸: Outer",
    "paragraph: ibelowouter",
    "paragraph: in a list item",
    "ordered @0 1.: First stop",
    "paragraph @0 ▾ +: Details of the stop",
    "paragraph @0 ^ +: Bridge ibridge",
    "ordered @0 2.: Second stop",
    "paragraph: title with bold and a link",
    "paragraph ▾: [See]{italic} [all]{bold} the [maps]{link(https://example.com/maps)}",
    "paragraph ^: Folded",
    "paragraph ▾: after the toggles",
    "paragraph ^: iheld",
    "paragraph",
  ]);
  expect(lines).toEqual([
    "paragraph: heading level 1",
    "details{level=1}",
    "  detailsSummary: Birds ititle",
    "  detailsContent",
    "    paragraph: Heron",
    "    paragraph: ibelowheron",
    "paragraph: heading level 2",
    "details{color=green level=2}",
    "  detailsSummary: Water birds",
    "  detailsContent",
    "    paragraph: Grebe",
    "    bulletList",
    "      listItem",
    "        paragraph: Coot",
    "paragraph: heading level 3",
    "details{level=3}",
    "  detailsSummary: Ducks",
    "  detailsContent",
    "    paragraph: ifirst",
    "    paragraph: Teal",
    "paragraph: empty title",
    "details",
    "  detailsSummary",
    "  detailsContent",
    "    paragraph: Under no title",
    "paragraph: empty content",
    "paragraph: Nothing inside",
    "paragraph",
    "paragraph: nested",
    "details",
    "  detailsSummary: Outer",
    "  detailsContent",
    "    paragraph: Before the inner one",
    "    paragraph: Inner",
    "    paragraph: Innermost line",
    "    paragraph: After the inner one",
    "paragraph: ibelowouter",
    "paragraph: in a list item",
    "orderedList{start=1}",
    "  listItem",
    "    paragraph: First stop",
    "    details",
    "      detailsSummary: Details of the stop",
    "      detailsContent",
    "        paragraph: Bridge ibridge",
    "  listItem",
    "    paragraph: Second stop",
    "paragraph: title with bold and a link",
    "details",
    "  detailsSummary: [See]{italic} [all]{bold} the [maps]{link{href=https://example.com/maps}}",
    "  detailsContent",
    "    paragraph: Folded",
    "details",
    "  detailsSummary: after the toggles",
    "  detailsContent",
    "    paragraph: iheld",
    "paragraph",
  ]);
  await webOpens(world.w, world.pageId, lines);
});

it("code written on the web: typing, Enter, Tab and a paste in it, leaving it, and a line made code on the iPad, keep each language and wrapping", async () => {
  const world = await webAuthored("code");
  const { w, pageId, pane } = world;
  const stored = () => elementsNamed(w.serverDoc(pageId), "codeBlock").map((node) => [node.getAttribute("language"), node.getAttribute("wrap")]);
  const before = stored();
  expect(before).toHaveLength(6);
  const acks = script(pane, CODE_EDITS);
  expect(acks).toEqual(CODE_EDITS.map(() => ["applied"]));
  const lines = await settled(world);
  const rows = [...Array.from({ length: 240 }, (_, index) => `row ${index + 1}`), "\trow 241", "row 242"];
  const code = [
    ["paragraph: no language"],
    ["codeBlock", "", 'plain words "iquoted", no language'],
    ["paragraph: wrap on"],
    ["codeBlock", "bash", "a long line that wraps\n on the screen"],
    ["paragraph: empty"],
    ["codeBlock", "python", "print()"],
    ["paragraph: blank last line"],
    ["codeBlock", "ts", "first\n\nthird"],
    ["paragraph: ibelowcode"],
    ["paragraph: tabs"],
    ["codeBlock", "go", "  if ok {\n  \tgo()\n\t\treturn\n}\t// end"],
    ["paragraph: more than 200 lines"],
    ["codeBlock", "plaintext", rows.join("\n")],
    ["codeBlock", "", "after the code"],
    // A page that ends in code gets an empty line after it.
    ["paragraph"],
  ];
  const names = { bash: "Bash / Shell", python: "Python", ts: "ts", go: "Go" };
  expect(shown(pane.blocks())).toEqual(
    code.map(([kind, language, text]) =>
      text === undefined ? kind : `${kind}${names[language] ? ` (${names[language]})` : ""}: ${text.replaceAll("\n", "\u2028")}`,
    ),
  );
  expect(lines).toEqual(code.map(([kind, language, text]) => (text === undefined ? kind : `${kind}${language && `{language=${language}}`}: ${text}`)));
  expect(stored()).toEqual([...before, [undefined, false]]);
  await webOpens(w, pageId, lines);
});

it("dividers written on the web: Enter on a divider, insertion and deletion on the iPad", async () => {
  const world = await webAuthored("prose");
  const acks = script(world.pane, [
    (p) => [{ type: "split", at: { block: p.blocks().find((block) => block.kind === "divider").ref, offset: 0 } }],
    (p) => [{ type: "insert", at: { block: p.blocks()[p.blocks().findIndex((block) => block.kind === "divider") + 1].ref, offset: 0 }, text: "iafterrule" }],
    (p) => [{ type: "insertBlock", at: at(p, "Heading one", 0), blockType: "divider" }],
    (p) => [{ type: "deleteBlock", block: p.blocks()[p.text().indexOf("iafterrule") - 1].ref }],
  ]);
  expect(acks).toEqual([["applied"], ["applied"], ["applied"], ["applied"]]);
  const lines = await settled(world);
  expect(shown(world.pane.blocks())).toEqual([
    "heading1: Heading one",
    "divider",
    "heading2: Heading two",
    "heading3: Heading three",
    "paragraph: Plain paragraph with é, 😀 and 雨.",
    "paragraph",
    "paragraph |center: Centered",
    "paragraph |right: Right",
    "paragraph |justify: Justified",
    "paragraph: Left is the default",
    "paragraph #green: Green text",
    "paragraph: A background colour the input does not draw",
    "paragraph: line one\u2028line two\u2028\u2028after an empty line\u2028",
    "paragraph: iafterrule",
    "paragraph: after the divider",
  ]);
  expect(lines).toEqual([
    "heading{level=1}: Heading one",
    "horizontalRule",
    "heading{level=2}: Heading two",
    "heading{level=3}: Heading three",
    "paragraph: Plain paragraph with é, 😀 and 雨.",
    "paragraph",
    "paragraph{textAlign=center}: Centered",
    "paragraph{textAlign=right}: Right",
    "paragraph{textAlign=justify}: Justified",
    "paragraph: Left is the default",
    "paragraph{color=green}: Green text",
    "paragraph{color=red-bg}: A background colour the input does not draw",
    "paragraph: line one\u2028line two\u2028\u2028after an empty line\u2028",
    "paragraph: iafterrule",
    "paragraph: after the divider",
  ]);
  await webOpens(world.w, world.pageId, lines);
});

it("marks written on the web: toggles, overlapping marks, links, colour, a hard break and typing in a mark on the iPad", async () => {
  const world = await webAuthored("marks");
  const acks = script(world.pane, [
    (p) => [{ type: "toggleMark", range: whole(p, "unsafe"), mark: { type: "bold" } }],
    (p) => [{ type: "toggleMark", range: { from: at(p, "bold", 2), to: at(p, "bold italic", 8) }, mark: { type: "italic" } }],
    (p) => [{ type: "setLink", range: whole(p, "mail"), href: "https://example.com/new" }],
    (p) => [{ type: "setLink", range: whole(p, "link"), href: null }],
    (p) => [{ type: "toggleMark", range: whole(p, " then é"), mark: { type: "color", color: "blue" } }],
    (p) => [{ type: "insert", at: at(p, "red"), text: "\u2028" }],
    (p) => [...["e", "r"].map((char, index) => ({ type: "insert", at: at(p, "bold", 4 + index), text: char }))],
  ]);
  expect(acks).toEqual([["applied"], ["applied"], ["applied"], ["applied"], ["applied"], ["applied"], ["applied", "applied"]]);
  const lines = await settled(world);
  expect(shown(world.pane.blocks())).toEqual([
    "paragraph: [bo]{bold}[ld]{bold,italic}[er]{bold,italic}[ ]{italic}[italic]{italic} [underline]{underline} [strike]{strike} [code]{code} [all four]{bold,italic,strike,underline}",
    "paragraph: link [mail]{link(https://example.com/new)} [unsafe]{bold} [bold link]{link(https://example.com),bold}",
    "paragraph: [red]{color(red)}\u2028 [highlight]{highlight(yellow)} [green highlight]{highlight(green)} [purple on yellow]{color(purple),highlight(yellow)}",
    "paragraph: [😀 bold emoji]{bold}[ then é]{italic,color(blue)}",
  ]);
  expect(lines).toEqual([
    "paragraph: [bo]{bold}[lder]{bold,italic}[ italic]{italic} [underline]{underline} [strike]{strike} [code]{code} [all four]{bold,italic,strike,underline}",
    "paragraph: link [mail]{link{href=https://example.com/new}} [unsafe]{link{href=javascript:alert(1)},bold} [bold link]{link{href=https://example.com},bold}",
    "paragraph: [red]{textColor{color=red}}\u2028 [highlight]{highlight{color=yellow}} [green highlight]{highlight{color=green}} [purple on yellow]{textColor{color=purple},highlight{color=yellow}}",
    "paragraph: [😀 bold emoji]{bold}[ then é]{italic,textColor{color=blue}}",
  ]);
  await webOpens(world.w, world.pageId, lines);
});

it("inline atoms written on the web: deleted as a unit, text typed beside them, the others kept", async () => {
  const w = await mixedWorld();
  const world = await webAuthored("atoms", { json: await atomsJson(w), world: w });
  const acks = script(world.pane, [
    (p) => [{ type: "delete", range: span(p, "a\uFFFC", 1, 2) }],
    (p) => [{ type: "insert", at: at(p, "c\uFFFC"), text: "itypedbeside" }],
    (p) => [{ type: "delete", range: span(p, "d\uFFFC", 0, 2) }],
    (p) => [{ type: "insert", at: { block: p.blocks()[1].ref, offset: 0 }, text: "ibeforereader" }],
  ]);
  expect(acks).toEqual([["applied"], ["applied"], ["applied"], ["applied"]]);
  const lines = await settled(world);
  expect(shown(world.pane.blocks())).toEqual([
    "paragraph: ab<example.com/untitled>c<x^2>itypedbesidee<Untitled>f<@date(2026-03-08)>g<date(2026-03-09)>h<@Reader>",
    "paragraph: ibeforereader<@Reader>\u2028<y>",
    "paragraph: 😀<Page>😀",
  ]);
  expect(lines).toEqual([
    "paragraph: ab<linkChip{href=https://example.com/untitled}>c<mathInline{latex=x^2}>itypedbesidee<pageLink>f<dateMention{date=2026-03-08}>g<dateMention{date=2026-03-09}>h<userMention{name=Reader}>",
    "paragraph: ibeforereader<userMention{name=Reader}>\u2028<mathInline{latex=y}>",
    "paragraph: 😀<pageLink{title=Page}>😀",
  ]);
  await webOpens(world.w, world.pageId, lines);
});

it("inline atoms written on the web: Enter between atoms and before a page link on the iPad splits each paragraph once", async () => {
  const w = await mixedWorld();
  const world = await webAuthored("atoms", { json: await atomsJson(w), world: w });
  const acks = script(world.pane, [
    // After the maths atom, in the middle of a paragraph of atoms.
    (p) => [{ type: "split", at: at(p, "c\uFFFC") }],
    // After the first emoji of the last paragraph, right before its page link: the model keeps the right half.
    (p) => [{ type: "split", at: { block: p.blocks().at(-1).ref, offset: 2 } }],
  ]);
  expect(acks).toEqual([["applied"], ["applied"]]);
  const lines = await settled(world);
  expect(shown(world.pane.blocks())).toEqual([
    "paragraph: a<Chip>b<example.com/untitled>c<x^2>",
    "paragraph: d<Page>e<Untitled>f<@date(2026-03-08)>g<date(2026-03-09)>h<@Reader>",
    "paragraph: <@Reader>\u2028<y>",
    "paragraph: 😀",
    "paragraph: <Page>😀",
  ]);
  expect(lines).toEqual([
    "paragraph: a<linkChip{href=https://example.com/page title=Chip}>b<linkChip{href=https://example.com/untitled}>c<mathInline{latex=x^2}>",
    "paragraph: d<pageLink{title=Page}>e<pageLink>f<dateMention{date=2026-03-08}>g<dateMention{date=2026-03-09}>h<userMention{name=Reader}>",
    "paragraph: <userMention{name=Reader}>\u2028<mathInline{latex=y}>",
    "paragraph: 😀",
    "paragraph: <pageLink{title=Page}>😀",
  ]);
  await webOpens(world.w, world.pageId, lines);
});

it("blocks the iPad shows as cards, written on the web: kept item for item, Enter after a card, deletes refused", async () => {
  const w = await mixedWorld();
  const json = await opaqueJson(w);
  const world = await webAuthored("opaque", { json, world: w, without: ["card (Block not shown on iPad)"] });
  const { pageId, pane } = world;
  const cards = () =>
    w
      .serverDoc(pageId)
      .getXmlFragment("default")
      .toArray()
      .filter((node) => node.nodeName !== "paragraph")
      .map(fingerprint);
  const before = cards();
  const acks = script(pane, [
    (p) => [{ type: "insert", at: at(p, "before"), text: " ibeforecards" }],
    (p) => [{ type: "split", at: { block: p.blocks()[1].ref, offset: 0 } }],
    (p) => [{ type: "insert", at: { block: p.blocks()[2].ref, offset: 0 }, text: "iaftertable" }],
    (p) => [{ type: "deleteBlock", block: p.blocks().find((block) => block.label === "Image").ref }],
    (p) => [{ type: "delete", range: { from: at(p, "before", 0), to: at(p, "after", 2) } }],
  ]);
  expect(acks).toEqual([["applied"], ["applied"], ["applied"], ["refused:protected"], ["refused:protected"]]);
  const lines = await settled(world);
  expect(shown(world.pane.blocks())).toEqual([
    "paragraph: before ibeforecards",
    "card (Table: Bird · Count\nHeron · 3\nKingfisher · 1)",
    "paragraph: iaftertable",
    "card (Image: A heron on one leg)",
    "paragraph ~🥾: Remember the boots.",
    "paragraph ~🥾: And the map.",
    "paragraph ▾: More readings",
    "paragraph ^: Hidden line",
    "codeBlock (ts): let a = 1;\u2028let b = 2;\u2028\u2028let c = 3;\u2028let d = 4;",
    "card (Equation: E = mc^2)",
    "card (Columns: Left column\nRight column)",
    "card (Tabs: First tab\nPanel text)",
    "card (Database)",
    "card (Table of contents)",
    "paragraph: after",
  ]);
  expect(lines).toEqual([
    "paragraph: before ibeforecards",
    "table",
    "  tableRow",
    "    tableHeader",
    "      paragraph: Bird",
    "    tableHeader",
    "      paragraph: Count",
    "  tableRow",
    "    tableCell",
    "      paragraph: Heron",
    "    tableCell",
    "      paragraph: 3",
    "  tableRow",
    "    tableCell",
    "      paragraph: Kingfisher",
    "    tableCell",
    "      paragraph: 1",
    "  tableRow",
    "    tableCell",
    "      paragraph: Otter",
    "    tableCell",
    "      paragraph: 2",
    "paragraph: iaftertable",
    "image{title=Heron}",
    "callout{emoji=🥾}",
    "  paragraph: Remember the boots.",
    "  paragraph: And the map.",
    "details",
    "  detailsSummary: More readings",
    "  detailsContent",
    "    paragraph: Hidden line",
    "codeBlock{language=ts}: let a = 1;\nlet b = 2;\n\nlet c = 3;\nlet d = 4;",
    "mathBlock{latex=E = mc^2}",
    "columns",
    "  column",
    "    paragraph: Left column",
    "  column",
    "    paragraph: Right column",
    "tabsBlock",
    "  tabsPanel{title=First tab}",
    "    paragraph: Panel text",
    "databaseBlock",
    "tableOfContents",
    "paragraph: after",
  ]);
  expect(cards()).toEqual(before);
  await webOpens(w, pageId, lines);
});

/**
 * What the iPad does beside every card of a page, from the top: it types at the end of the line above, presses Enter on
 * the card and types in the new line. In a list item, Enter on a card is refused.
 */
function editAroundCards(pane) {
  for (let n = 0, index = 0; index < pane.blocks().length; index++) {
    const card = pane.blocks()[index];
    if (card.kind !== "card") continue;
    n++;
    const start = { block: card.ref, offset: 0 };
    applied(pane.typeEnd(index - 1, ` iabove${n}`));
    // Nothing takes the card away, or writes in it.
    expect(statuses(pane.batch([{ type: "deleteBlock", block: card.ref }]))).toEqual(["refused:protected"]);
    expect(statuses(pane.batch([{ type: "insert", at: start, text: "x" }]))).toEqual(["refused:protected"]);
    expect(statuses(pane.batch([{ type: "setBlockType", at: start, blockType: "heading1" }]))).toEqual(["refused:protected"]);
    if (card.depth !== undefined) {
      expect(statuses(pane.batch([{ type: "split", at: start }]))).toEqual(["refused:unsupported"]);
      continue;
    }
    applied(pane.batch([{ type: "split", at: start }]));
    applied(pane.typeEnd(index + 1, `ibelow${n}`));
    const [above, below] = [index - 1, index + 1].map((at) => ({ block: pane.blocks()[at].ref, offset: 0 }));
    expect(statuses(pane.batch([{ type: "joinBackward", at: below }]))).toEqual(["refused:protected"]);
    expect(statuses(pane.batch([{ type: "delete", range: { from: above, to: below } }]))).toEqual(["refused:protected"]);
  }
}
/** The iPad's lines after that. */
function linesAround(lines) {
  const out = [];
  let n = 0;
  for (const line of lines) {
    if (!line.startsWith("card")) {
      out.push(line);
      continue;
    }
    out.push(`${out.pop()} iabove${++n}`, line, ...(line.startsWith("card @") ? [] : [`paragraph: ibelow${n}`]));
  }
  return out;
}
/** The page's content after that. */
function jsonAround(content) {
  let n = 0;
  const line = (text) => ({ type: "paragraph", content: [{ type: "text", text }] });
  const holders = ["bulletList", "orderedList", "listItem"];
  const around = (nodes, inList) => {
    const out = [];
    for (const node of nodes) {
      if (["paragraph", "heading", "details"].includes(node.type)) out.push(node);
      else if (holders.includes(node.type)) out.push({ ...node, content: around(node.content, true) });
      else {
        const above = out.pop();
        const text = above.content.at(-1);
        n++;
        out.push({ ...above, content: [...above.content.slice(0, -1), { ...text, text: `${text.text} iabove${n}` }] }, node);
        if (!inList) out.push(line(`ibelow${n}`));
      }
    }
    return out;
  };
  return around(content, false);
}

// The blocks the iPad shows as cards today and is meant to edit in place, as it does callouts, code and toggles (above): this holds what
// it does with them now.
it.each(["linkCards", "contents"])(
  "%s written on the web: the iPad edits around every one of them, and each stays item for item, with every attribute",
  async (name) => {
    const world = await webAuthored(name);
    const { w, pageId, pane, tab } = world;
    const body = () => w.serverDoc(pageId).getXmlFragment("default");
    const cards = () => cardElements(body()).map(fingerprint);
    const { content } = fixtureJson(name);
    expect(storedJson(body())).toEqual(content);
    const before = cards();
    expect(before).toHaveLength(pane.blocks().filter((block) => block.kind === "card").length);
    editAroundCards(pane);
    const lines = await settled(world);
    // The contents card lists the headings as the iPad's typing left them.
    const listed = (line) => (line.startsWith("card (Table of contents") ? "card (Table of contents: Field notes iabove1\nMorning\nAfternoon)" : line);
    expect(shown(pane.blocks())).toEqual(linesAround(shown(golden(name))).map(listed));
    expect(cards()).toEqual(before);
    expect(storedJson(body())).toEqual(jsonAround(content));
    expect(lines).toEqual(outline({ content: jsonAround(content) }));
    const other = await webOpens(w, pageId, lines);
    if (name !== "contents") return;
    // The browser lists the headings of the page with the iPad's typing, toggle headings among them, and no empty one.
    // The iPad lists the same (../read/block-families.test.ts and ../edit/block-families.test.ts).
    for (const page of [tab.page, other.page])
      expect(await page.locator(".table-of-contents button").allInnerTexts()).toEqual(["Field notes iabove1", "Morning", "Afternoon", "Lunch", "Late evening"]);
  },
);

it("mentions of a group written on the web: the iPad types beside them, splits, joins and changes their lines, and each keeps every attribute", async () => {
  const w = await mixedWorld();
  const json = await mentionsJson(w);
  const world = await webAuthored("mentions", { json, world: w });
  const { pageId, pane } = world;
  const mentions = () => {
    const found = [];
    const walk = (node) => {
      if (node.type === "userMention") found.push(node.attrs);
      node.content?.forEach(walk);
    };
    storedJson(w.serverDoc(pageId).getXmlFragment("default")).forEach(walk);
    return found;
  };
  const before = mentions();
  expect(before.map(({ id, groupId }) => [id, groupId])).toEqual([
    ["group-mention", "group-id"],
    ["group-first", "group-id"],
    ["person", undefined],
    ["group-last", "group-id"],
    ["group-task", "group-id"],
  ]);
  const acks = script(pane, [
    (p) => [{ type: "insert", at: at(p, "Ask "), text: "ithe " }],
    (p) => [{ type: "split", at: at(p, "ithe ") }],
    (p) => [{ type: "setBlockType", at: at(p, " about the map", 0), blockType: "heading2" }],
    (p) => [{ type: "split", at: at(p, " and ") }],
    (p) => [{ type: "setBlockType", at: at(p, "Carry the tent", 0), blockType: "paragraph" }],
    (p) => [{ type: "joinBackward", at: at(p, "after the mentions", 0) }],
  ]);
  expect(acks).toEqual([["applied"], ["applied"], ["applied"], ["applied"], ["applied"], ["applied"]]);
  const lines = await settled(world);
  expect(shown(pane.blocks())).toEqual([
    "paragraph: Ask ithe ",
    "heading2: <@Field team> about the map",
    "paragraph: <@Field team> and ",
    "paragraph: <@Reader><@Field team>",
    "paragraph: Carry the tent <@Field team>after the mentions",
  ]);
  expect(lines).toEqual([
    "paragraph: Ask ithe ",
    "heading{level=2}: <userMention{name=Field team}> about the map",
    "paragraph: <userMention{name=Field team}> and ",
    "paragraph: <userMention{name=Reader}><userMention{name=Field team}>",
    "paragraph: Carry the tent <userMention{name=Field team}>after the mentions",
  ]);
  expect(mentions()).toEqual(before);
  await webOpens(w, pageId, lines);
});

it("content of a newer web version: the iPad types around it, its edits on it are refused, and the server keeps it item for item", async () => {
  const { w, ipad, pageId, pane, kept } = await futureContent();
  const before = kept();
  const acks = script(pane, [
    (p) => [{ type: "insert", at: at(p, "left", 0), text: "ileft" }],
    (p) => [{ type: "delete", range: span(p, " \uFFFC", 0, 2) }],
    (p) => [{ type: "insert", at: at(p, "marked plain", 7), text: "x" }],
    (p) => [{ type: "insert", at: at(p, "clean item"), text: " iclean" }],
    (p) => [{ type: "deleteBlock", block: p.blocks().find((block) => block.label === "Text").ref }],
    (p) => [{ type: "split", at: { block: p.blocks().at(-1).ref, offset: 0 } }],
    (p) => [{ type: "insert", at: { block: p.blocks().at(-1).ref, offset: 0 }, text: "iafterfuture" }],
  ]);
  expect(acks).toEqual([["applied"], ["refused:protected"], ["refused:protected"], ["applied"], ["refused:protected"], ["applied"], ["applied"]]);
  expect(shown(pane.blocks())).toEqual([
    "paragraph !10-11: ileftleft <?futureInline> right",
    "paragraph !0-24: marked plain [marked bold]{bold}",
    "card (Text: unknown attribute)",
    "card (Bulleted list: item with an unknown attribute)",
    "bullet @0 •: clean item iclean",
    "card (Block not shown on iPad)",
    "paragraph: iafterfuture",
  ]);
  await ipad.flush();
  await ipad.poll();
  expect(kept()).toEqual(before);
  for (const token of ["ileft", "iclean", "iafterfuture"]) expect(count(w.storedText(pageId), token)).toBe(1);
  expect(ipad.modelText(pageId)).toBe(w.storedText(pageId));
});

// Today's web, opening a body that holds content of a newer web version, rewrites it: y-tiptap deletes the nodes and
// marked text its schema lacks (the unknown inline node, the text under the unknown mark, the unknown block) and the
// web's attribution then writes edit attributes. This is the web editor (apps/web, y-tiptap's handling of content that
// does not fit the schema), not the iPad: the iPad and the server kept it item for item in the scenario above.
it.fails(
  "content of a newer web version: today's web opens the iPad's result without changing it",
  pinnedFault(
    {
      what: "today's web rewrites content of a newer web version when it opens it",
      // Whether the web wrote, and what became of the unknown inline node, the paragraph of unknown marks and the
      // unknown block, each found by its Yjs ID in the stored body: "same" (every item below it unchanged), "changed"
      // or "deleted". The paragraph with an unknown attribute is left out: today's web rewrites it in some runs and not
      // in others (once in six), depending on how its first sync arrives; the list item with one it leaves alone.
      correct: { wrote: false, kept: ["same", "same", "same"] },
      observed: { wrote: true, kept: ["deleted", "changed", "deleted"] },
    },
    async (check) => {
      const { w, ipad, pageId, pane, kept } = await futureContent();
      expect(statuses(pane.batch([{ type: "insert", at: at(pane, "clean item"), text: " iclean" }]))).toEqual(["applied"]);
      await ipad.flush();
      const before = kept();
      const ids = keptIds(w.storedDoc(pageId));
      const person = await w.freshWeb();
      const tab = await person.open(pageId);
      const wrote = await tab.wrote();
      // The web's edit attribution is written by a transaction of its own after the rewrite (`EditTracking` in
      // apps/web/src/editor/blockAttrs.ts): observe once the body stops changing.
      for (let quiet = 0, last; quiet < 2;) {
        await w.converge(pageId, ipad, tab);
        const now = seen(w.serverDoc(pageId));
        quiet = last && sameSeen(last, now) ? quiet + 1 : 0;
        last = now;
        if (quiet < 2) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      expect(pane.text()).toContain("clean item iclean");
      const doc = w.storedDoc(pageId);
      try {
        check({
          wrote,
          kept: [0, 1, 4].map((index) => {
            const id = ids[index];
            const struct = Y.getItem(doc.store, id);
            if (!(struct instanceof Y.Item) || !(struct.content instanceof Y.ContentType)) return "deleted";
            if (fingerprint(struct.content.type) === before[index]) return "same";
            return struct.deleted ? "deleted" : "changed";
          }),
        });
      } finally {
        doc.destroy();
      }
    },
  ),
);

/** The Yjs IDs of the five items `futureContent`'s `kept` fingerprints, in the same order. */
function keptIds(doc) {
  try {
    const body = doc.getXmlFragment("default").toArray();
    return [body[0].get(1), body[1], body[2], body[3].get(0), body[4]].map((type) => type._item.id);
  } finally {
    doc.destroy();
  }
}
