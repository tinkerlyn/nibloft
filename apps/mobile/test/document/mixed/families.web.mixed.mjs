import { expect, it } from "vitest";
import { arrange, knownFault } from "./expect.mjs";
import { at, atomsJson, fixtureJson, futureContent, script, settled, span, statuses, webAuthored, webOpens, whole } from "./families.mjs";
import { mixedWorld } from "./harness.mjs";
import { count, fingerprint, shown } from "./model.mjs";

// Block-family fixtures written on the web: the browser writes each family through its own editor, the iPad shows the
// editor's golden display of it, runs its edit script, and the browser shows the expected document; then a browser
// that never had the page opens the result without writing anything.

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
    (p) => [{ type: "insertBlock", at: at(p, "Item with a quote", 0), blockType: "quote" }],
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

it("blocks the iPad shows as cards, written on the web: kept byte for byte, Enter after a card, deletes refused", async () => {
  const w = await mixedWorld();
  // The fixture's block of a newer web version is left out (today's web cannot write it; see the next scenarios), and
  // the embedded database points at a page of this server.
  const target = await w.page([], undefined, "Birds");
  const json = fixtureJson("opaque");
  json.content = json.content
    .filter((node) => node.type !== "futureBlock")
    .map((node) => (node.type === "databaseBlock" ? { ...node, attrs: { ...node.attrs, pageId: target } } : node));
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
    "card (Highlighted block: Remember the boots.\nAnd the map.)",
    "card (Toggle: More readings\nHidden line)",
    "card (Code block: let a = 1;\nlet b = 2;\nlet c = 3;)",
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
    "callout",
    "  paragraph: Remember the boots.",
    "  paragraph: And the map.",
    "details",
    "  detailsSummary: More readings",
    "  detailsContent",
    "    paragraph: Hidden line",
    "codeBlock: let a = 1;\nlet b = 2;\n\nlet c = 3;\nlet d = 4;",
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

it("content of a newer web version: the iPad types around it, its edits on it are refused, and the server keeps it byte for byte", async () => {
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
// does not fit the schema), not the iPad: the iPad and the server kept it byte for byte in the scenario above.
it.fails(
  "content of a newer web version: today's web opens the iPad's result without changing it",
  knownFault(async () => {
    const { w, ipad, pageId, pane, kept } = await arrange(async () => {
      const context = await futureContent();
      expect(statuses(context.pane.batch([{ type: "insert", at: at(context.pane, "clean item"), text: " iclean" }]))).toEqual(["applied"]);
      await context.ipad.flush();
      return context;
    });
    const before = kept();
    const person = await w.freshWeb();
    const tab = await person.open(pageId);
    expect(await tab.wrote()).toBe(false);
    await w.converge(pageId, ipad, tab);
    expect(pane.text()).toContain("clean item iclean");
    expect(kept()).toEqual(before);
  }),
);
