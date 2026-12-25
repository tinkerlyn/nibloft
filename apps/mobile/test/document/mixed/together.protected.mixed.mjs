import { expect, it } from "vitest";
import * as Y from "yjs";
import { futureContent, statuses } from "./families.mjs";
import { paragraph } from "./harness.mjs";
import { anchoredText, elementsNamed, fingerprint, plainText, shown } from "./model.mjs";
import { applied, atOnce, expectSame, onePage, onIpad, ORDERS, onWeb } from "./together.mjs";

// Blocks the iPad does not know how to edit, and passages somebody commented on, while both sides edit at the same
// moment: the browser inside such a block and the iPad around it, and both sides in and around the commented passage.

const cell = (type, text) => ({ type, content: [paragraph(text)] });
const table = {
  type: "table",
  content: [
    { type: "tableRow", content: [cell("tableHeader", "headone"), cell("tableHeader", "headtwo")] },
    { type: "tableRow", content: [cell("tableCell", "cellone"), cell("tableCell", "celltwo")] },
  ],
};
const callout = (word) => ({
  type: "callout",
  attrs: { emoji: "💡" },
  content: [paragraph(word), { type: "bulletList", content: [{ type: "listItem", content: [paragraph(`${word}item`)] }] }],
});
/** Beside the callout, which the iPad is meant to edit in place one day, a block that stays a card. */
const tabs = (word) => ({ type: "tabsBlock", content: [{ type: "tabsPanel", attrs: { title: `${word} title`, id: word }, content: callout(word).content }] });
const place = (name) => ({ data: JSON.stringify({ place: name }) });
const PROTECTED = ["refused:protected"];

for (const order of ORDERS) {
  it(`the browser edits inside a callout, tabs, a table, a plugin block, and a callout and tabs in list items while the iPad edits around them: ${order}`, async () => {
    const world = await onePage([
      paragraph("leadone leadtwo"),
      callout("calloutwords"),
      paragraph("midone midtwo"),
      table,
      paragraph("under words"),
      paragraph("joined words"),
      { type: "plugin_map__map", attrs: place("harbour") },
      paragraph("typed words"),
      callout("untouched"),
      {
        type: "bulletList",
        content: [
          { type: "listItem", content: [paragraph("itemone")] },
          { type: "listItem", content: [paragraph("itemtwo words"), callout("nestedwords")] },
          { type: "listItem", content: [paragraph("itemthree words"), tabs("nestedtab")] },
        ],
      },
      paragraph("tableadone tableadtwo"),
      tabs("tabwords"),
      paragraph("tabmidone tabmidtwo"),
      tabs("quiettabs"),
      paragraph("tail words"),
    ]);
    const { w, pageId, pane, tab } = world;
    const untouched = () =>
      ["callout", "tabsBlock"]
        .flatMap((name) => elementsNamed(w.serverDoc(pageId), name))
        .filter((node) => /untouched|quiettabs/.test(plainText(node)))
        .map(fingerprint);
    const before = untouched();
    expect(before).toHaveLength(2);
    await atOnce(world, order, {
      onIpad: () => {
        applied(pane.typeAt("leadone", " ilead"));
        applied(pane.splitAt("midone"));
        applied(pane.typeAt("under", " iunder"));
        applied(pane.joinBackward("joined"));
        applied(onIpad.setType(pane, "typed", "heading2"));
        applied(pane.typeAt("itemtwo", " iitem"));
        applied(pane.typeAt("tableadone", " itablead"));
        applied(pane.splitAt("tabmidone"));
        applied(pane.typeAt("itemthree", " ithird"));
        // What would move, delete or join such a block is refused, and changes nothing.
        for (const label of ["Highlighted block", "Tabs"]) {
          for (const { ref } of pane.blocks().filter((block) => block.label === label))
            expect(statuses(pane.batch([{ type: "deleteBlock", block: ref }]))).toEqual(PROTECTED);
        }
        expect(statuses(pane.joinBackward("midone"))).toEqual(PROTECTED);
        expect(statuses(pane.joinBackward("tabmidone"))).toEqual(PROTECTED);
        expect(statuses(pane.joinBackward("under"))).toEqual(PROTECTED);
        for (const item of ["itemtwo", "itemthree"]) {
          expect(statuses(pane.splitAt(item))).toEqual(PROTECTED);
          expect(statuses(onIpad.item(pane, item, "indent"))).toEqual(PROTECTED);
          expect(statuses(onIpad.setType(pane, item, "paragraph"))).toEqual(PROTECTED);
        }
      },
      onWeb: async () => {
        await tab.typeAt("calloutwords", " winside");
        await onWeb.press(tab, "Enter", "calloutwordsitem");
        await tab.page.keyboard.type("wnewitem");
        await tab.setAttributes("callout", "calloutwords", { emoji: "🧭" });
        await tab.typeAt("cellone", " wcell");
        await tab.setAttributes("plugin_map__map", "", place("lighthouse"));
        await tab.typeAt("nestedwords", " wnested");
        await tab.typeAt("tabwords", " wtab");
        await onWeb.press(tab, "Enter", "tabwordsitem");
        await tab.page.keyboard.type("wtabitem");
        await tab.setAttributes("tabsPanel", "tabwords", { title: "wtitle" });
        await tab.typeAt("nestedtab", " wdeep");
        await tab.typeAt("leadtwo", " wlead");
        await tab.typeAt("tail", " wtail");
      },
    });
    // The previews on the cards are drawn again on a timer.
    await w.advance(5_000);
    await expectSame(
      world,
      [
        "paragraph: leadone ilead leadtwo wlead",
        "card (Highlighted block: calloutwords winside\ncalloutwordsitem\nwnewitem)",
        "paragraph: midone",
        "paragraph:  midtwo",
        "card (Table: headone · headtwo\ncellone wcell · celltwo)",
        "paragraph: under iunder wordsjoined words",
        "card (plugin_map__map)",
        "heading2: typed words",
        "card (Highlighted block: untouched\nuntoucheditem)",
        "bullet @0 •: itemone",
        "bullet @0 •: itemtwo iitem words",
        "card @0 + (Highlighted block: nestedwords wnested\nnestedwordsitem)",
        "bullet @0 •: itemthree ithird words",
        "card @0 + (Tabs: nestedtab title\nnestedtab wdeep\nnestedtabitem)",
        "paragraph: tableadone itablead tableadtwo",
        "card (Tabs: wtitle\ntabwords wtab\ntabwordsitem)",
        "paragraph: tabmidone",
        "paragraph:  tabmidtwo",
        "card (Tabs: quiettabs title\nquiettabs\nquiettabsitem)",
        "paragraph: tail wtail words",
      ],
      {
        once: ["ilead", "iunder", "iitem", "itablead", "ithird", "wlead", "wtail"],
        inCards: [
          ...["winside", "wnewitem", "wcell", "wnested", "headone", "headtwo", "celltwo", "untoucheditem"],
          ...["wtabitem", "wdeep", "nestedtabitem", "quiettabsitem"],
        ],
      },
    );
    expect(untouched()).toEqual(before);
    const server = w.serverDoc(pageId);
    expect(elementsNamed(server, "callout").map((node) => node.getAttribute("emoji"))).toEqual(["🧭", "💡", "💡"]);
    expect(elementsNamed(server, "tabsPanel").map((node) => node.getAttribute("title"))).toEqual(["nestedtab title", "wtitle", "quiettabs title"]);
    expect(elementsNamed(server, "plugin_map__map").map((node) => node.getAttribute("data"))).toEqual([place("lighthouse").data]);
  });
}

// Today's browser deletes what its own schema lacks (pinned in `families.web`), so the other side is a client of a newer
// version here, whose saves the server stores: no browser takes part.
it("a newer client edits inside a block, a mark and attributes the iPad does not know while the iPad edits around them", async () => {
  // Without live rooms (MIXED_LIVE): the newer client's save is stored while the page's room is closed, and the iPad's would keep it open.
  const { w, ipad, pageId, pane } = await futureContent({ live: false });
  w.network.holdUpdates = true;
  applied(pane.typeAt("left", " ileft"));
  applied(pane.typeAt("clean", " iclean"));
  applied(pane.splitAt("item"));
  await ipad.drafts.journal.settled();
  expect(statuses(pane.typeAt("marked", "x"))).toEqual(PROTECTED);

  const newer = w.storedDoc(pageId);
  const before = Y.encodeStateVector(newer);
  const body = newer.getXmlFragment("default");
  newer.transact(() => {
    body.get(0).get(1).setAttribute("payload", "changed");
    // The paragraph the iPad types in gets an attribute, and the block around the iPad's new item one too.
    body.get(0).setAttribute("futureLine", "added");
    body.get(1).get(0).insert(6, " pmarked", { futureMark: {} });
    body.get(2).setAttribute("futureData", "changed");
    body.get(4).get(0).get(0).insert(0, "pinside ");
    const added = new Y.XmlElement("futureBlock");
    added.setAttribute("futureData", "new");
    const line = new Y.XmlElement("paragraph");
    line.insert(0, [new Y.XmlText("paddedblock")]);
    added.insert(0, [line]);
    body.insert(5, [added]);
  });
  w.installBody(pageId, Y.encodeStateAsUpdate(newer, before));
  // Item for item; of a deleted item (an attribute's value before) each side may or may not still hold the content.
  const unknown = (doc) => {
    const root = doc.getXmlFragment("default");
    return [root.get(0).get(1), root.get(1), root.get(2), root.get(3).get(0), root.get(4), root.get(5)].map((node) =>
      JSON.parse(fingerprint(node)).map((entry) => (entry[5] ? entry.slice(0, 6) : entry)),
    );
  };
  const expected = unknown(newer);

  w.network.holdUpdates = false;
  await ipad.sendHeld();
  await ipad.poll();
  await w.advance(5_000);
  const stored = w.storedDoc(pageId);
  expect(unknown(stored)).toEqual(expected);
  expect(unknown(ipad.documents.get(pageId)())).toEqual(expected);
  expect(stored.getXmlFragment("default").get(0).getAttribute("futureLine")).toBe("added");
  expect(ipad.modelText(pageId)).toBe(w.storedText(pageId));
  for (const token of ["ileft", "iclean", "pmarked", "pinside", "paddedblock"]) expect(w.storedText(pageId).split(token), token).toHaveLength(2);
  expect((await ipad.rows(pageId)).filter((row) => row.origin === "local" && row.acknowledged === 0)).toEqual([]);
  expect(await ipad.recovered(pageId)).toBeUndefined();
  // A line that got an attribute the iPad does not know becomes a card, with the iPad's typing in it.
  expect(shown(pane.blocks())).toEqual([
    "card (Text: left ileft  right)",
    "paragraph !0-32: marked pmarked plain [marked bold]{bold}",
    "card (Text: unknown attribute)",
    "card (Bulleted list: item with an unknown attribute)",
    "bullet @0 •: clean iclean item",
    "bullet @0 •",
    "card (Block not shown on iPad)",
    "card (Block not shown on iPad)",
  ]);
  newer.destroy();
  stored.destroy();
});

/** A commented passage in a line of its own: "quick brown fox" after "before" and in front of "jumps". */
const line = (k) => paragraph(`before-${k} quick-${k} brown-${k} fox-${k} jumps-${k}`);
// Edits after which a comment covers nothing any more, on the iPad and in the browser alike (its line joined to the one
// above, another block type, indent), are pinned in together.comments.mixed.mjs.
it.each(ORDERS)(
  "a comment keeps its passage when one side deletes part of it, presses Enter in it, joins the next line, gives its heading another level or checks its to-do, and the other types inside: %s",
  async (order) => {
    const keys = ["i", "w"].flatMap((side) => ["mid", "end", "sta", "ent", "nex", "lev", "chk"].map((kind) => side + kind));
    const blocks = (k) =>
      ({
        nex: [line(k), paragraph(`below-${k}`)],
        lev: [{ ...line(k), type: "heading", attrs: { level: 1 } }],
        chk: [{ type: "taskList", content: [{ type: "taskItem", attrs: { checked: false }, content: [line(k)] }] }],
      })[k.slice(1)] ?? [line(k)];
    const world = await onePage([...keys.flatMap(blocks), paragraph("last")]);
    const { w, tab, pane, pageId } = world;
    for (const k of keys) await tab.comment(`quick-${k}`, `fox-${k}`, `About ${k}`);
    const threads = JSON.parse((await w.owner.get(`/api/pages/${pageId}/comments`)).body).threads;
    const thread = (k) => threads.find(({ quote }) => quote === `quick-${k} brown-${k} fox-${k}`);
    await atOnce(world, order, {
      onIpad: () => {
        applied(onIpad.delete(pane, "brown-imid"));
        applied(onIpad.delete(pane, "fox-iend"));
        applied(onIpad.delete(pane, "quick-ista"));
        applied(pane.splitAt("brown-ient"));
        applied(pane.joinBackward("below-inex"));
        applied(onIpad.setType(pane, "before-ilev", "heading2"));
        applied(onIpad.item(pane, "before-ichk", "toggleTask"));
        for (const k of keys.filter((k) => k.startsWith("w"))) applied(pane.typeAt(k === "wsta" ? "brown-wsta" : `quick-${k}`, ` iin${k}`));
      },
      onWeb: async () => {
        await onWeb.delete(tab, "brown-wmid");
        await onWeb.delete(tab, "fox-wend");
        await onWeb.delete(tab, "quick-wsta");
        await onWeb.press(tab, "Enter", "brown-went");
        await onWeb.press(tab, "Backspace", "below-wnex", { before: true });
        await onWeb.command(tab, "before-wlev", "toggleHeading", { level: 2 });
        await onWeb.toggle(tab, "before-wchk");
        for (const k of keys.filter((k) => k.startsWith("i"))) await tab.typeAt(k === "ista" ? "brown-ista" : `quick-${k}`, ` win${k}`);
      },
    });
    const typed = (k) => `${k.startsWith("i") ? "win" : "iin"}${k}`;
    const passage = (k) =>
      ({
        mid: `quick-${k} ${typed(k)} fox-${k}`,
        end: `quick-${k} ${typed(k)} brown-${k}`,
        sta: `brown-${k} ${typed(k)} fox-${k}`,
        // Enter inside the passage: the comment keeps the part that stayed in place.
        ent: `quick-${k} ${typed(k)} brown-${k}`,
      })[k.slice(1)] ?? `quick-${k} ${typed(k)} brown-${k} fox-${k}`;
    // The spaces on both sides of a deleted word stay.
    const spaces = (text) => text?.replace(/ +/g, " ").trim();
    const passages = Object.fromEntries(keys.map((k) => [thread(k).id, passage(k)]));
    const server = Object.fromEntries(keys.map((k) => [thread(k).id, spaces(anchoredText(w.serverDoc(pageId), thread(k).anchor))]));
    expect(server).toEqual(passages);
    await tab.reload();
    await expect
      .poll(async () => Object.fromEntries(Object.entries(await tab.highlights()).map(([id, text]) => [id, spaces(text)])), { timeout: 10_000 })
      .toEqual(passages);
    const display = shown(pane.blocks());
    for (const side of ["i", "w"])
      expect(display).toEqual(
        expect.arrayContaining([expect.stringMatching(`^heading2: before-${side}lev `), expect.stringMatching(`^task @0 \\[x\\]: before-${side}chk `)]),
      );
    await expectSame(world, display, { once: keys.flatMap((k) => [typed(k), `before-${k}`, `jumps-${k}`]) });
  },
);
