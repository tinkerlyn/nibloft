import { expect, it } from "vitest";
import { at, blockAfter, ipadAuthored, paste, webOpensFirst, whole } from "./families.mjs";
import { shown } from "./model.mjs";

// Block-family fixtures written on the iPad: the iPad writes each family into an empty Document with its own edit
// intents, and the first browser to open it shows the expected document without writing anything. The model has no
// intent that makes an inline atom or content it protects, so those two families have only their web-written fixture; that
// text which looks like such a block stays text is held here.

it("paragraphs written on the iPad: paste, replace, split and join, opened by the web", async () => {
  const world = await ipadAuthored("ipad-paragraphs", [
    paste("First line\nSecond line\nThird line"),
    (p) => [{ type: "replace", range: whole(p, "Second"), text: "Middle" }],
    (p) => [{ type: "split", at: at(p, "Third line", 5) }],
    (p) => [{ type: "joinBackward", at: at(p, "Middle line", 0) }],
    (p) => [{ type: "insert", at: { block: p.blocks().at(-1).ref, offset: " line".length }, text: " iend" }],
  ]);
  expect(world.acks).toEqual([["applied"], ["applied"], ["applied"], ["applied"], ["applied"]]);
  expect(shown(world.pane.blocks())).toEqual(["paragraph: First lineMiddle line", "paragraph: Third", "paragraph:  line iend"]);
  await webOpensFirst(world, ["paragraph: First lineMiddle line", "paragraph: Third", "paragraph:  line iend"]);
});

it("headings written on the iPad: type changes both ways and Enter at start and end, opened by the web", async () => {
  const world = await ipadAuthored("ipad-headings", [
    paste("Title\nSubtitle\nSmall print\nBody text"),
    (p) => [{ type: "setBlockType", at: at(p, "Title", 0), blockType: "heading1" }],
    (p) => [{ type: "setBlockType", at: at(p, "Subtitle", 0), blockType: "heading2" }],
    (p) => [{ type: "setBlockType", at: at(p, "Small print", 0), blockType: "heading3" }],
    (p) => [{ type: "setBlockType", at: at(p, "Subtitle", 0), blockType: "paragraph" }],
    (p) => [{ type: "setBlockType", at: at(p, "Subtitle", 0), blockType: "heading2" }],
    (p) => [{ type: "split", at: at(p, "Title") }],
    (p) => [{ type: "insert", at: { block: blockAfter(p, "Title"), offset: 0 }, text: "iundertitle" }],
    (p) => [{ type: "split", at: at(p, "Small print", 0) }],
  ]);
  expect(world.acks).toEqual([["applied"], ["applied"], ["applied"], ["applied"], ["applied"], ["applied"], ["applied"], ["applied"], ["applied"]]);
  expect(shown(world.pane.blocks())).toEqual([
    "heading1: Title",
    "paragraph: iundertitle",
    "heading2: Subtitle",
    "paragraph",
    "heading3: Small print",
    "paragraph: Body text",
  ]);
  await webOpensFirst(world, [
    "heading{level=1}: Title",
    "paragraph: iundertitle",
    "heading{level=2}: Subtitle",
    "paragraph",
    "heading{level=3}: Small print",
    "paragraph: Body text",
  ]);
});

it("lists written on the iPad: bullets, numbers, to-dos, indent, check and Enter on an empty item, opened by the web", async () => {
  const world = await ipadAuthored("ipad-lists", [
    paste("Alpha\nGamma\nEpsilon\nZeta"),
    (p) => [{ type: "setBlockType", at: at(p, "Alpha", 0), blockType: "bullet" }],
    (p) => [{ type: "split", at: at(p, "Alpha") }],
    (p) => [{ type: "insert", at: { block: blockAfter(p, "Alpha"), offset: 0 }, text: "Beta" }],
    (p) => [{ type: "indent", at: at(p, "Beta", 0) }],
    (p) => [{ type: "setBlockType", at: at(p, "Gamma", 0), blockType: "ordered" }],
    (p) => [{ type: "split", at: at(p, "Gamma") }],
    (p) => [{ type: "insert", at: { block: blockAfter(p, "Gamma"), offset: 0 }, text: "Delta" }],
    (p) => [{ type: "setBlockType", at: at(p, "Epsilon", 0), blockType: "task" }],
    (p) => [{ type: "toggleTask", at: at(p, "Epsilon", 0) }],
    (p) => [{ type: "split", at: at(p, "Epsilon") }],
    (p) => [{ type: "split", at: { block: blockAfter(p, "Epsilon"), offset: 0 } }],
    (p) => [{ type: "insert", at: { block: blockAfter(p, "Epsilon"), offset: 0 }, text: "iafterlist" }],
  ]);
  expect(world.acks).toEqual([
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
  ]);
  expect(shown(world.pane.blocks())).toEqual([
    "bullet @0 •: Alpha",
    "bullet @1 •: Beta",
    "ordered @0 1.: Gamma",
    "ordered @0 2.: Delta",
    "task @0 [x]: Epsilon",
    "paragraph: iafterlist",
    "paragraph: Zeta",
  ]);
  await webOpensFirst(world, [
    "bulletList",
    "  listItem",
    "    paragraph: Alpha",
    "    bulletList",
    "      listItem",
    "        paragraph: Beta",
    "orderedList{start=1}",
    "  listItem",
    "    paragraph: Gamma",
    "  listItem",
    "    paragraph: Delta",
    "taskList",
    "  taskItem{checked=true}",
    "    paragraph: Epsilon",
    "paragraph: iafterlist",
    "paragraph: Zeta",
  ]);
});

const CALLOUTS = [
  paste("Before callout\nBoots\nMap\nLamp\nAfter callout"),
  (p) => [{ type: "toggleCallout", at: at(p, "Boots", 2) }],
  // Backspace on the line below a callout takes it in.
  (p) => [{ type: "joinBackward", at: at(p, "Map", 0) }],
  (p) => [{ type: "joinBackward", at: at(p, "Lamp", 0) }],
  (p) => [{ type: "split", at: at(p, "Lamp") }],
  (p) => [{ type: "insert", at: { block: blockAfter(p, "Lamp"), offset: 0 }, text: "ibatteries" }],
  (p) => [{ type: "setBlockType", at: at(p, "ibatteries", 0), blockType: "task" }],
  (p) => [{ type: "toggleCallout", at: at(p, "Map", 0) }],
];

it("quotes written on the iPad: a line put in a quote, Enter inside it and a list in it, opened by the web", async () => {
  const world = await ipadAuthored("ipad-quotes", [
    paste("Before quote\niquoted\nAfter quote"),
    (p) => [{ type: "insertBlock", at: at(p, "iquoted", 0), blockType: "quote" }],
    (p) => [{ type: "split", at: at(p, "iquoted") }],
    (p) => [{ type: "insert", at: { block: blockAfter(p, "iquoted"), offset: 0 }, text: "isecond" }],
    (p) => [{ type: "setBlockType", at: at(p, "isecond", 0), blockType: "bullet" }],
  ]);
  expect(world.acks).toEqual([["applied"], ["applied"], ["applied"], ["applied"], ["applied"]]);
  expect(shown(world.pane.blocks())).toEqual(["paragraph: Before quote", "paragraph >1: iquoted", "bullet @0 >1 •: isecond", "paragraph: After quote"]);
  await webOpensFirst(world, [
    "paragraph: Before quote",
    "blockquote",
    "  paragraph: iquoted",
    "  bulletList",
    "    listItem",
    "      paragraph: isecond",
    "paragraph: After quote",
  ]);
});

it("callouts written on the iPad: a line put in one, more lines and a list in it, and a line taken out of its middle, opened by the web", async () => {
  const world = await ipadAuthored("ipad-callouts", CALLOUTS);
  expect(world.acks).toEqual(CALLOUTS.map(() => ["applied"]));
  expect(shown(world.pane.blocks())).toEqual([
    "paragraph: Before callout",
    "paragraph ~💡: Boots",
    "paragraph: Map",
    "paragraph ~💡: Lamp",
    "task @0 ~💡 [ ]: ibatteries",
    "paragraph: After callout",
  ]);
  await webOpensFirst(world, [
    "paragraph: Before callout",
    "callout{emoji=💡}",
    "  paragraph: Boots",
    "paragraph: Map",
    "callout{emoji=💡}",
    "  paragraph: Lamp",
    "  taskList",
    "    taskItem{checked=false}",
    "      paragraph: ibatteries",
    "paragraph: After callout",
  ]);
});

it("toggles written on the iPad: a line made one, lines in it, one inside it, a line that leaves it and one taken away, opened by the web", async () => {
  const steps = [
    paste("Before toggle\nBirds\nDucks\nOtters\nAfter toggle"),
    (p) => [{ type: "toggleDetails", at: at(p, "Birds", 2) }],
    (p) => [{ type: "insert", at: { block: blockAfter(p, "Birds"), offset: 0 }, text: "iheron" }],
    (p) => [{ type: "split", at: at(p, "iheron") }],
    (p) => [{ type: "insert", at: { block: blockAfter(p, "iheron"), offset: 0 }, text: "inested" }],
    (p) => [{ type: "toggleDetails", at: at(p, "inested") }],
    (p) => [{ type: "paste", range: { from: at(p, "inested"), to: at(p, "inested") }, text: "\nione\nitwo" }],
    // Enter on the empty last line of the inner one goes on in the outer one, and once more below that.
    (p) => [{ type: "split", at: at(p, "itwo") }],
    (p) => [{ type: "split", at: { block: blockAfter(p, "itwo"), offset: 0 } }],
    (p) => [{ type: "split", at: { block: blockAfter(p, "itwo"), offset: 0 } }],
    (p) => [{ type: "insert", at: { block: blockAfter(p, "itwo"), offset: 0 }, text: "ileft" }],
    (p) => [{ type: "toggleDetails", at: at(p, "Otters", 0) }],
    (p) => [{ type: "toggleDetails", at: at(p, "Otters", 0) }],
    (p) => [{ type: "setBlockType", at: at(p, "ione", 0), blockType: "task" }],
  ];
  const world = await ipadAuthored("ipad-toggles", steps);
  expect(world.acks).toEqual(steps.map(() => ["applied"]));
  expect(shown(world.pane.blocks())).toEqual([
    "paragraph: Before toggle",
    "paragraph ▾: Birds",
    "paragraph ^: iheron",
    "paragraph ^▾: inested",
    "task @0 ^^ [ ]: ione",
    "paragraph ^^: itwo",
    "paragraph: ileft",
    "paragraph: Ducks",
    "paragraph: Otters",
    "paragraph: After toggle",
  ]);
  await webOpensFirst(world, [
    ...["paragraph: Before toggle", "details", "  detailsSummary: Birds", "  detailsContent", "    paragraph: iheron"],
    ...["    details", "      detailsSummary: inested", "      detailsContent"],
    ...["        taskList", "          taskItem{checked=false}", "            paragraph: ione", "        paragraph: itwo"],
    ...["paragraph: ileft", "paragraph: Ducks", "paragraph: Otters", "paragraph: After toggle"],
  ]);
});

it("code written on the iPad: a line made code, more lines, a tab and a paste in it, leaving it, and code in a callout, opened by the web", async () => {
  const steps = [
    paste("Before code\ndef heron():\nBoots\nAfter code"),
    (p) => [{ type: "setBlockType", at: at(p, "def heron():", 4), blockType: "codeBlock" }],
    (p) => [{ type: "split", at: at(p, "def heron():") }],
    (p) => [{ type: "indentCode", range: { from: at(p, "heron():\u2028"), to: at(p, "heron():\u2028") } }],
    (p) => [{ type: "insert", at: at(p, "heron():\u2028  "), text: "return" }],
    (p) => [{ type: "paste", range: { from: at(p, "return"), to: at(p, "return") }, text: ' "\\"\n\n# <b>&\n' }],
    (p) => [{ type: "split", at: at(p, "<b>&\u2028") }],
    (p) => [{ type: "split", at: at(p, "<b>&\u2028\u2028") }],
    (p) => [{ type: "insert", at: { block: p.blocks()[2].ref, offset: 0 }, text: "ibelow" }],
    (p) => [{ type: "toggleCallout", at: at(p, "Boots", 0) }],
    (p) => [{ type: "setBlockType", at: at(p, "Boots", 0), blockType: "codeBlock" }],
    (p) => [{ type: "exitCode", at: at(p, "Boo") }],
    (p) => [{ type: "insert", at: { block: blockAfter(p, "Boots"), offset: 0 }, text: "ihat" }],
  ];
  const world = await ipadAuthored("ipad-code", steps);
  expect(world.acks).toEqual(steps.map(() => ["applied"]));
  const code = 'def heron():\n  return "\\"\n\n# <b>&';
  expect(shown(world.pane.blocks())).toEqual([
    "paragraph: Before code",
    `codeBlock: ${code.replaceAll("\n", "\u2028")}`,
    "paragraph: ibelow",
    "codeBlock ~💡: Boots",
    "paragraph ~💡: ihat",
    "paragraph: After code",
  ]);
  await webOpensFirst(world, [
    ...["paragraph: Before code", `codeBlock: ${code}`, "paragraph: ibelow"],
    ...["callout{emoji=💡}", "  codeBlock: Boots", "  paragraph: ihat", "paragraph: After code"],
  ]);
});

it("dividers written on the iPad: inserted, with Enter on one, opened by the web", async () => {
  const world = await ipadAuthored("ipad-dividers", [
    paste("Above\nBelow"),
    (p) => [{ type: "insertBlock", at: at(p, "Above", 0), blockType: "divider" }],
    (p) => [{ type: "split", at: { block: blockAfter(p, "Above"), offset: 0 } }],
    (p) => [{ type: "insert", at: { block: p.blocks()[p.text().indexOf("Above") + 2].ref, offset: 0 }, text: "irulefollow" }],
    (p) => [{ type: "insertBlock", at: at(p, "Below", 0), blockType: "divider" }],
  ]);
  expect(world.acks).toEqual([["applied"], ["applied"], ["applied"], ["applied"], ["applied"]]);
  expect(shown(world.pane.blocks())).toEqual(["paragraph: Above", "divider", "paragraph: irulefollow", "paragraph: Below", "divider", "paragraph"]);
  await webOpensFirst(world, ["paragraph: Above", "horizontalRule", "paragraph: irulefollow", "paragraph: Below", "horizontalRule", "paragraph"]);
});

it("marks and a hard break written on the iPad, overlapping, opened by the web", async () => {
  const world = await ipadAuthored("ipad-marks", [
    paste("Bold italic underline strike code link red highlight mixed"),
    (p) => [{ type: "toggleMark", range: whole(p, "Bold"), mark: { type: "bold" } }],
    (p) => [{ type: "toggleMark", range: whole(p, "italic"), mark: { type: "italic" } }],
    (p) => [{ type: "toggleMark", range: whole(p, "underline"), mark: { type: "underline" } }],
    (p) => [{ type: "toggleMark", range: whole(p, "strike"), mark: { type: "strike" } }],
    (p) => [{ type: "toggleMark", range: whole(p, "code"), mark: { type: "code" } }],
    (p) => [{ type: "setLink", range: whole(p, "link"), href: "https://example.com/ipad" }],
    (p) => [{ type: "toggleMark", range: whole(p, "red"), mark: { type: "color", color: "red" } }],
    (p) => [{ type: "toggleMark", range: whole(p, "highlight"), mark: { type: "highlight", color: "yellow" } }],
    (p) => [{ type: "toggleMark", range: whole(p, "highlight mixed"), mark: { type: "bold" } }],
    (p) => [{ type: "insert", at: at(p, "underline"), text: "\u2028" }],
    (p) => ["e", "r"].map((char, index) => ({ type: "insert", at: at(p, "Bold", 4 + index), text: char })),
  ]);
  expect(world.acks).toEqual([
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied"],
    ["applied", "applied"],
  ]);
  expect(shown(world.pane.blocks())).toEqual([
    "paragraph: [Bold]{bold}[er]{bold} [italic]{italic} [underline]{underline}\u2028 [strike]{strike} [code]{code} [link]{link(https://example.com/ipad)} [red]{color(red)} [highlight]{bold,highlight(yellow)}[ mixed]{bold}",
  ]);
  await webOpensFirst(world, [
    "paragraph: [Bolder]{bold} [italic]{italic} [underline]{underline}\u2028 [strike]{strike} [code]{code} [link]{link{href=https://example.com/ipad}} [red]{textColor{color=red}} [highlight]{bold,highlight{color=yellow}}[ mixed]{bold}",
  ]);
});

it("callouts, toggles, code, a table of contents, tabs and link cards pasted as text on the iPad stay lines of text, opened by the web", async () => {
  const lines = [
    "> [!NOTE]",
    "> Mind the wet rocks",
    ":::toggle Birds",
    "<details><summary>Ducks</summary>Teal</details>",
    "```ts",
    "\tlet a = 1;",
    "```",
    "[TOC]",
    "https://example.com/card",
    "@Field team",
  ];
  const world = await ipadAuthored("ipad-looks-like-blocks", [paste(lines.join("\n"))]);
  expect(world.acks).toEqual([["applied"]]);
  const paragraphs = lines.map((line) => `paragraph: ${line}`);
  expect(shown(world.pane.blocks())).toEqual(paragraphs);
  await webOpensFirst(world, paragraphs);
});
