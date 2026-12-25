import { expect, it } from "vitest";
import { at, body, written } from "./families.mjs";
import { mixedWorld, paragraph } from "./harness.mjs";
import { shown } from "./model.mjs";
import { applied, expectSame, family, onePage, PYTHON, rangeNames } from "./together.mjs";

// Copied and cut content between the browser and the iPad, for every block family: what each puts on its pasteboard is
// pasted in the other's editor, with the web's own `copy`, `cut` and `paste` events and the iPad's `copy` question and
// `paste` edit, as its view sends them (that view's own part is in `InputKeysTests.swift`). What a paste does while the
// other side edits the same blocks is in `together.text` and `together.ranges`.

/** Lines of a group, and of one with dividers between them and one with several families. */
const NAMES = ["alpha", "beta", "gamma", "delta"];
const divided = (lines) => lines.flatMap((line, n) => (n ? [{ type: "horizontalRule" }, line] : [line]));
const MIXED = [
  ["heb", 1],
  ["bul", 2],
  ["nes", 2],
  ["cod", 1],
  ["cal", 2],
  ["par", 1],
  ["num", 2],
  ["quo", 2],
  ["tod", 2],
  ["par", 1],
];
const codeBlock = (text) => ({ type: "codeBlock", attrs: PYTHON, content: [{ type: "text", text }] });
const groupOf = {
  cod: (k, line) => NAMES.map((name) => codeBlock(line(name).replace(" ", " = 1\n\n\tif x:\n"))),
  div: (k, line) => divided(NAMES.map((name) => paragraph(line(name)))),
  mix: (k, line) =>
    MIXED.flatMap(([name, count], n) =>
      family(name).group(
        NAMES.slice(0, count).map((word) => line(`${word}${n}`)),
        `${n}${k}`,
      ),
    ),
};
const chosen = process.env.NIBLOFT_MIXED_FAMILY?.split(",");
const keys = [...rangeNames, ...Object.keys(groupOf).filter((k) => !rangeNames.includes(k) && (!chosen || chosen.includes(k)))];

/** The group of a family, each of its lines but code with all that a line can hold. */
const group = (k, inline) => {
  const line = (name) => `${name}-${k} end-${name}-${k}`;
  const fill = (node) => {
    if (node.type === "codeBlock" || !node.content) return node;
    return {
      ...node,
      content: node.content.flatMap((child) => {
        const words = child.text?.split(" ");
        return words?.length === 2 ? [{ type: "text", text: `${words[0]} ` }, ...inline, { type: "text", text: ` ${words[1]}` }] : [fill(child)];
      }),
    };
  };
  return (groupOf[k]?.(k, line) ?? family(k).group(NAMES.map(line), k)).map(fill);
};
/** Bold, a link, a mention, a link chip, a page link and a hard break, with someone and a page of this server. */
async function everythingInline(w) {
  const pageId = await w.page([], undefined, "Plans");
  return [
    { type: "text", text: "bold", marks: [{ type: "bold" }] },
    { type: "text", text: " and " },
    { type: "text", text: "site", marks: [{ type: "link", attrs: { href: "https://example.com/site" } }] },
    { type: "userMention", attrs: { id: "mention", userId: w.ownerId, name: "Owner", by: w.ownerId } },
    { type: "linkChip", attrs: { href: "https://example.com/chip", title: "Chip" } },
    { type: "pageLink", attrs: { pageId, title: "Plans" } },
    { type: "hardBreak" },
  ];
}

/** The first and the last text of a group. */
const edges = (pane, k) => {
  const texts = pane.text().filter((text) => /^(?!after)\S+?-(\S+)/.exec(text)?.[1] === k);
  return [texts[0], texts.at(-1)];
};
const endOf = (line) => line.split(/[\s\u2028]/).at(-1);
const startOf = (line) => line.split(/[\s\u2028]/)[0];

/** The stored body without who made a mention and its own ID, which no copy carries: the server tells the person of one with an ID. */
const stored = (w, pageId) => {
  const strip = (parts) =>
    parts.map((part) =>
      Array.isArray(part) ? [part[0], part[1].filter(([name]) => part[0] !== "userMention" || !["id", "by"].includes(name)), strip(part[2])] : part,
    );
  return strip(written(body(w.serverDoc(pageId))));
};
const above = (pane, needle) => ({ block: pane.blocks()[pane.find(needle).index - 1].ref, offset: 0 });

it("every family copied in the browser and pasted on the iPad, and copied there and pasted in the browser, is the same Document", async () => {
  const w = await mixedWorld();
  const world = { w, ipad: await w.device() };
  const inline = await everythingInline(w);
  const source = await onePage(
    keys.flatMap((k) => [...group(k, inline), paragraph(`after-${k}`)]),
    { world },
  );
  const slots = keys.flatMap((k) => [paragraph(""), paragraph(`after-${k}`)]);
  const [onIpad, onWeb] = [await onePage(slots, { world }), await onePage(slots, { world })];
  const lines = shown(source.pane.blocks());

  for (const k of keys) {
    const [first, last] = edges(source.pane, k);
    await source.tab.selectText(startOf(first), endOf(last));
    const copied = await source.tab.copy();
    const place = above(onIpad.pane, `after-${k}`);
    applied(onIpad.pane.batch([{ type: "paste", range: { from: place, to: place }, ...copied }]));
  }
  await w.converge(onIpad.pageId, world.ipad, onIpad.tab);
  expect(shown(onIpad.pane.blocks())).toEqual(lines);
  expect(stored(w, onIpad.pageId)).toEqual(stored(w, source.pageId));

  for (const k of keys) {
    const [first, last] = edges(onIpad.pane, k);
    const { text, html } = onIpad.pane.copy({ from: at(onIpad.pane, first, 0), to: at(onIpad.pane, last) });
    await onWeb.tab.caretAbove(`after-${k}`);
    await onWeb.tab.paste(text, html);
  }
  await w.converge(onWeb.pageId, world.ipad, onWeb.tab);
  expect(shown(onWeb.pane.blocks())).toEqual(lines);
  expect(stored(w, onWeb.pageId)).toEqual(stored(w, source.pageId));
  expect(w.web.errors).toEqual([]);
});

it("a toggle copied in the browser, whole or from its title on, is an open toggle on the iPad, and copied there it is one in the browser", async () => {
  const w = await mixedWorld();
  const world = { w, ipad: await w.device() };
  const toggle = (k) => ({
    type: "details",
    attrs: { level: 2 },
    content: [
      { type: "detailsSummary", content: [{ type: "text", text: `title-${k} endtitle-${k}` }] },
      { type: "detailsContent", content: [paragraph(`held-${k}`), ...family("bul").group([`item-${k}`], k)] },
    ],
  });
  const source = await onePage(
    ["a", "b"].flatMap((k) => [paragraph(`before-${k}`), toggle(k), paragraph(`below-${k}`)]),
    { world },
  );
  const slots = ["a", "b"].flatMap((k) => [paragraph(""), paragraph(`after-${k}`)]);
  const [onIpad, onWeb] = [await onePage(slots, { world }), await onePage(slots, { world })];
  const copies = [
    ["a", "before-a"],
    ["b", "endtitle-b"],
  ];
  for (const [k, from] of copies) {
    await source.tab.selectText(from, `below-${k}`);
    const copied = await source.tab.copy();
    expect(copied.html).toContain("detailsContent");
    const place = above(onIpad.pane, `after-${k}`);
    applied(onIpad.pane.batch([{ type: "paste", range: { from: place, to: place }, ...copied }]));
  }
  await w.converge(onIpad.pageId, world.ipad, onIpad.tab);
  const lines = [
    "paragraph: before-a",
    "heading2 ▾: title-a endtitle-a",
    "paragraph ^: held-a",
    "bullet @0 ^ •: item-a",
    "paragraph: below-a",
    "paragraph: after-a",
    "heading2 ▾: endtitle-b",
    "paragraph ^: held-b",
    "bullet @0 ^ •: item-b",
    "paragraph: below-b",
    "paragraph: after-b",
  ];
  const once = ["a", "b"].flatMap((k) => [`endtitle-${k}`, `held-${k}`, `item-${k}`, `below-${k}`, `after-${k}`]);
  await expectSame(onIpad, lines, { once });

  for (const [k, from] of copies) {
    const { text, html } = onIpad.pane.copy({ from: at(onIpad.pane, from, 0), to: at(onIpad.pane, `below-${k}`) });
    await onWeb.tab.caretAbove(`after-${k}`);
    await onWeb.tab.paste(text, html);
  }
  await w.converge(onWeb.pageId, world.ipad, onWeb.tab);
  expect(stored(w, onWeb.pageId)).toEqual(stored(w, onIpad.pageId));
  // Which toggles are open is each reader's own: one that came from the browser is closed on the iPad.
  expect(shown(onWeb.pane.blocks()).filter((line) => line.startsWith("heading2"))).toEqual(["heading2 ▸: title-a endtitle-a", "heading2 ▸: endtitle-b"]);
  onWeb.pane.openToggles();
  await expectSame(onWeb, lines, { once });
});

/** Who cuts, who pastes it back, and by which form: the iPad's own, or the HTML both write. */
const BACK = {
  "on the iPad": { cut: "ipad", paste: "ipad", forms: ["fragment", "html"] },
  "on the iPad, from its HTML alone": { cut: "ipad", paste: "ipad", forms: ["html"] },
  "on the iPad after the browser cut them": { cut: "web", paste: "ipad", forms: ["html"] },
  "in the browser after the iPad cut them": { cut: "ipad", paste: "web", forms: ["html"] },
};
it.each(Object.entries(BACK))("four lines of every family cut and pasted back %s are the same Document", async (_, { cut, paste, forms }) => {
  const w = await mixedWorld();
  const inline = await everythingInline(w);
  const world = await onePage(
    keys.flatMap((k) => [...group(k, inline), paragraph(`after-${k}`)]),
    { world: { w, ipad: await w.device() } },
  );
  const { pane, tab, ipad, pageId } = world;
  const lines = shown(pane.blocks());
  const before = stored(w, pageId);
  for (const k of keys) {
    // From after the first word of the first line to before the last word of the last one. In code, of one block: what is
    // pasted into code is its text, so further blocks do not come back, as on the web.
    const [first, end] = edges(pane, k);
    const last = k === "cod" ? first : end;
    const [head, tail] = [startOf(first), endOf(last)];
    let copied;
    if (cut === "ipad") {
      const range = { from: at(pane, head), to: { ...at(pane, tail), offset: pane.find(tail, true).offset } };
      copied = pane.copy(range);
      applied(pane.batch([{ type: "delete", range }]));
    } else {
      await tab.selectBetween(head, tail);
      copied = await tab.copy({ cut: true });
    }
    await w.converge(pageId, ipad, tab);
    const { block, offset } = pane.find(head);
    expect(pane.text()[pane.find(head).index]).toContain(head + tail);
    if (paste === "ipad") {
      const place = { block: block.ref, offset };
      applied(
        pane.batch([{ type: "paste", range: { from: place, to: place }, text: copied.text, ...Object.fromEntries(forms.map((form) => [form, copied[form]])) }]),
      );
    } else {
      await tab.caret(head);
      await tab.paste(copied.text, copied.html);
    }
    await w.converge(pageId, ipad, tab);
  }
  expect(shown(pane.blocks())).toEqual(lines);
  expect(stored(w, pageId)).toEqual(before);
  await expectSame(world, lines, { once: keys.map((k) => `after-${k}`) });
});
