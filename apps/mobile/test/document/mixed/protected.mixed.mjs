import { expect, it } from "vitest";
import { blockText } from "../../../src/document/input/protocol";
import { mixedWorld, paragraph } from "./harness.mjs";
import { anchoredText, elementsNamed, fingerprint } from "./model.mjs";
import { expectOnceInOrder } from "./expect.mjs";

/** What the iPad's display shows: each block's kind, and a card's name. */
const shown = (pane) => pane.blocks().map((block) => (block.kind === "card" ? `[${block.label}]` : `${block.kind}: ${blockText(block)}`));
const applied = (acks) => acks.every(({ status }) => status === "applied");

const table = {
  type: "table",
  content: [
    {
      type: "tableRow",
      content: [
        { type: "tableHeader", content: [paragraph("headone")] },
        { type: "tableHeader", content: [paragraph("headtwo")] },
      ],
    },
    {
      type: "tableRow",
      content: [
        { type: "tableCell", content: [paragraph("cellone")] },
        { type: "tableCell", content: [paragraph("celltwo")] },
      ],
    },
  ],
};
const callout = { type: "callout", attrs: { emoji: "💡" }, content: [paragraph("calloutwords")] };
const image = { type: "image", attrs: { src: "/api/files/missing.png", alt: "pictured" } };
const plugin = { type: "plugin_map__map", attrs: { data: JSON.stringify({ place: "harbour" }) } };

it("keeps a table, a callout, an image and a plugin block the web added byte for byte while the iPad edits around them", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Lead words"), paragraph("Middle phrase"), paragraph("Tail ending")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);

  // The web adds the blocks through its own editor and schema.
  await tab.insertAfter("Lead", [table]);
  await tab.insertAfter("Middle", [callout, image]);
  await tab.insertAfter("Tail", [plugin]);
  await tab.ready();
  await w.waitStored(pageId, ["cellone", "calloutwords"]);
  await ipad.poll();
  expect(shown(pane)).toEqual([
    "paragraph: Lead words",
    "[Table]",
    "paragraph: Middle phrase",
    "[Highlighted block]",
    "[Image]",
    "paragraph: Tail ending",
    "[plugin_map__map]",
    "paragraph: ",
  ]);
  const names = ["table", "callout", "image", "plugin_map__map"];
  const prints = () => Object.fromEntries(names.map((name) => [name, elementsNamed(w.serverDoc(pageId), name).map(fingerprint)]));
  const before = prints();
  for (const name of names) expect(before[name], name).toHaveLength(1);

  // The iPad types next to each card, splits and joins beside them, and inserts a paragraph after a card.
  expect(applied(pane.typeAt("Lead words", " ileadword"))).toBe(true);
  expect(applied(pane.typeAt("Middle", " imidword"))).toBe(true);
  expect(applied(pane.splitAt("imidword"))).toBe(true);
  expect(applied(pane.typeAt("phrase", "isplitword ", { before: true }))).toBe(true);
  expect(applied(pane.joinBackward("isplitword"))).toBe(true);
  expect(applied(pane.typeAt("Tail ending", " itailword"))).toBe(true);
  const imageCard = pane.blocks().find((block) => block.label === "Image");
  expect(applied(pane.batch([{ type: "split", at: { block: imageCard.ref, offset: 0 } }]))).toBe(true);
  const fresh = pane.blocks()[pane.blocks().indexOf(pane.blocks().find((block) => block.label === "Image")) + 1];
  expect(blockText(fresh)).toBe("");
  expect(applied(pane.batch([{ type: "insert", at: { block: fresh.ref, offset: 0 }, text: "icardword" }]))).toBe(true);

  // Backspace at the start of the paragraph after the table, a deletion from before the callout to after the image,
  // and deleting the table card: none may change a card.
  pane.joinBackward("Middle");
  const middle = pane.find("Middle");
  const tail = pane.find("Tail");
  const across = pane.batch([{ type: "delete", range: { from: { block: middle.block.ref, offset: 2 }, to: { block: tail.block.ref, offset: 2 } } }]);
  expect(across).toEqual([expect.objectContaining({ status: "refused" })]);
  const tableCard = pane.blocks().find((block) => block.label === "Table");
  const removal = pane.batch([{ type: "deleteBlock", block: tableCard.ref }]);
  expect(removal).toEqual([expect.objectContaining({ status: "refused", reason: "protected" })]);

  await w.converge(pageId, ipad, tab);
  // Every card is still there, item for item and byte for byte, on the server.
  expect(prints()).toEqual(before);
  expect(shown(pane)).toEqual([
    "paragraph: Lead words ileadword",
    "[Table]",
    "paragraph: Middle imidword isplitword phrase",
    "[Highlighted block]",
    "[Image]",
    "paragraph: icardword",
    "paragraph: Tail ending itailword",
    "[plugin_map__map]",
    "paragraph: ",
  ]);
  // The browser still reads and draws each of them.
  expect((await tab.blocks()).map(([name]) => name)).toEqual([
    "paragraph",
    "table",
    "paragraph",
    "callout",
    "image",
    "paragraph",
    "paragraph",
    "plugin_map__map",
    "paragraph",
  ]);
  expect(await tab.page.locator(".ProseMirror table").innerText()).toContain("cellone");
  expect(await tab.page.locator('.ProseMirror img[src="/api/files/missing.png"]').count()).toBe(1);
  expect(await tab.page.locator(".ProseMirror").innerText()).toContain("calloutwords");
  expect(await tab.xml()).toBe(w.serverDoc(pageId).getXmlFragment("default").toString());
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["ileadword"], ["imidword", "isplitword"], ["icardword"], ["itailword"]]);
  expect(w.web.errors).toEqual([]);
});

it("keeps a passage comment anchored while the iPad types before, inside and after it and splits its paragraph after it", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Before quick brown fox jumps over"), paragraph("Second untouched passage here")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  await tab.comment("quick", "fox", "This passage");
  await tab.comment("untouched", "passage", "That passage");
  const threads = JSON.parse((await w.owner.get(`/api/pages/${pageId}/comments`)).body).threads;
  const thread = (quote) => threads.find((item) => item.quote === quote);
  expect(threads.map(({ quote }) => quote).sort()).toEqual(["quick brown fox", "untouched passage"]);
  // Anchors are relative positions: the body is unchanged by commenting.
  expect(await tab.wrote()).toBe(false);

  expect(applied(pane.typeAt("quick", "ibeforeword ", { before: true }))).toBe(true);
  expect(applied(pane.typeAt("brown", " iinsideword"))).toBe(true);
  expect(applied(pane.typeAt("fox", " iafterword"))).toBe(true);
  expect(applied(pane.splitAt("jumps"))).toBe(true);
  await w.converge(pageId, ipad, tab);

  expect(pane.text()).toEqual(["Before ibeforeword quick brown iinsideword fox iafterword jumps", " over", "Second untouched passage here"]);
  const server = w.serverDoc(pageId);
  expect(anchoredText(server, thread("quick brown fox").anchor)).toBe("quick brown iinsideword fox");
  expect(anchoredText(server, thread("untouched passage").anchor)).toBe("untouched passage");
  await tab.page.reload();
  await tab.ready();
  await expect
    .poll(() => tab.highlights(), { timeout: 10_000 })
    .toEqual({
      [thread("quick brown fox").id]: "quick brown iinsideword fox",
      [thread("untouched passage").id]: "untouched passage",
    });
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["ibeforeword", "iinsideword", "iafterword"]]);
  expect(w.web.errors).toEqual([]);
});
