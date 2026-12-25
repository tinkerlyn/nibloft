import { expect, it } from "vitest";
import * as Y from "yjs";
import {
  ATTRIBUTION,
  at,
  atomsJson,
  cardElements,
  fixtureJson,
  ipadAuthored,
  mentionsJson,
  opaqueJson,
  paste,
  statuses,
  storedJson,
  webAuthored,
  webOpens,
  whole,
} from "./families.mjs";
import { mixedWorld } from "./harness.mjs";
import { fingerprint, merged, outline, seen, shown } from "./model.mjs";
import { applied, onIpad, onWeb } from "./together.mjs";

// Block-family fixtures there and back: one side writes a family, the other opens it, which writes nothing, and then
// rewrites every block of it with edits that cancel out. The Document is as it was, with every attribute and mark, by
// the parity rule of the model's own tests (`normalizedWire` in apps/web/test/documentModelHarness.ts). The model has no
// intent that makes an inline atom, a card or unknown content, so those have only their web-written fixture.

/**
 * The body's elements, attributes and formatted text. How the text is spread over text nodes and runs is left out: both
 * editors may merge and split those.
 */
function written(root) {
  const sorted = (attributes) => Object.entries(attributes ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const out = [];
  for (const child of root.toArray()) {
    if (!(child instanceof Y.XmlText)) {
      out.push([child.nodeName, sorted(child.getAttributes()).filter(([name]) => !ATTRIBUTION.includes(name)), written(child)]);
      continue;
    }
    for (const { insert, attributes } of child.toDelta()) {
      const last = out.at(-1);
      const marks = sorted(attributes);
      if (last?.text !== undefined && JSON.stringify(last.marks) === JSON.stringify(marks)) last.text += insert;
      else if (insert) out.push({ text: insert, marks });
    }
  }
  return out;
}
const body = (doc) => doc.getXmlFragment("default");

const editable = (block) => block.kind !== "card" && block.kind !== "divider";
const text = (block) => block.runs.map((run) => run.text ?? "\ufffc").join("");
/** A place inside a block's text that is not in the middle of a character. */
const middle = (value) => [...value].slice(0, Math.ceil([...value].length / 2)).join("").length;

/**
 * The iPad types and deletes a word at the end of every block, and presses Enter in the middle of it, then Backspace. In
 * a list or a quote, where Backspace can take the new line out instead of joining it, it undoes the Enter. `refused` has
 * the lines, by their text, where Enter is refused. Edits within half a second are one undo step: `ends` ends the step,
 * so that an undo takes back the edits of its own line alone.
 */
function rewriteOnIpad(pane, ends, refused = []) {
  const display = () => merged(shown(pane.blocks()));
  const before = display();
  for (let index = 0; index < before.length; index++) {
    const block = () => pane.blocks()[index];
    if (!editable(block())) continue;
    ends();
    const value = text(block());
    const end = value.length;
    applied(pane.typeEnd(index, " there"));
    applied(pane.batch([{ type: "delete", range: { from: { block: block().ref, offset: end }, to: { block: block().ref, offset: end + " there".length } } }]));
    if (end < 2) continue;
    const undone = block().depth !== undefined || block().quote;
    const enter = pane.batch([{ type: "split", at: { block: block().ref, offset: middle(value) } }]);
    if (refused.includes(value)) {
      expect(statuses(enter)).toEqual(["refused:protected"]);
      continue;
    }
    applied(enter);
    // In code Enter adds a line to the block, and Backspace deletes that line break as any character.
    const code = block().kind === "codeBlock";
    expect(pane.blocks()).toHaveLength(before.length + (code ? 0 : 1));
    const added = { from: { block: block().ref, offset: middle(value) }, to: { block: block().ref, offset: middle(value) + 1 } };
    if (code) applied(pane.batch([{ type: "delete", range: added }]));
    else applied(undone ? onIpad.undo(pane) : pane.batch([{ type: "joinBackward", at: { block: pane.blocks()[index + 1].ref, offset: 0 } }]));
    expect(display()).toEqual(before);
  }
}

const FIXTURES = {
  prose: {},
  // The web ends a page that ends in a list or a quote with an empty paragraph.
  lists: { trailing: true },
  quotes: { trailing: true },
  marks: {},
  atoms: { json: atomsJson },
  opaque: { json: opaqueJson, without: ["card (Block not shown on iPad)"] },
  callouts: {},
  // Enter in an item that holds a card would copy the item, and the card with it.
  toggles: { refused: ["First stop"] },
  code: {},
  linkCards: {},
  contents: {},
  mentions: { json: mentionsJson },
};
it.each(Object.entries(FIXTURES))(
  "%s written on the web: the iPad reads them item for item, writes nothing by opening them, and rewrites every block without changing the Document",
  async (name, { json: made, refused, ...options }) => {
    const w = await mixedWorld();
    const json = (await made?.(w)) ?? fixtureJson(name);
    const { ipad, pageId, pane, tab } = await webAuthored(name, { world: w, json, ...options });
    const server = () => body(w.serverDoc(pageId));
    const local = async () => (await ipad.rows(pageId)).filter((row) => row.origin === "local");
    expect(fingerprint(body(ipad.documents.get(pageId)()))).toBe(fingerprint(server()));
    expect(await local()).toEqual([]);
    const before = written(server());
    // The browser stores what the fixture holds, attribute for attribute.
    expect(storedJson(server())).toEqual([...json.content, ...(options.trailing ? [{ type: "paragraph" }] : [])]);
    const cards = () => cardElements(server()).map(fingerprint);
    const untouched = cards();
    expect(untouched).toHaveLength(pane.blocks().filter((block) => block.kind === "card").length);

    rewriteOnIpad(pane, () => ipad.sessions.sessions.get(pageId).context.undoManager.stopCapturing(), refused);
    await w.converge(pageId, ipad, tab);
    expect((await local()).length).toBeGreaterThan(0);
    expect(written(server())).toEqual(before);
    expect(cards()).toEqual(untouched);
    expect(w.web.errors).toEqual([]);
    await webOpens(w, pageId, outline(await tab.json()));
  },
);

/** What the iPad's own edits can make of each family, in one Document; every line starts with a word of its own. */
const LINES = [
  "Plain text",
  "Title here",
  "Subtitle here",
  "Small print",
  "Alpha item",
  "Beta item",
  "Gamma item",
  "Delta item",
  "Epsilon item",
  "Zeta item",
  "Quoted line",
  "Marked bold italic under struck code link red yellow",
  "Broken line",
  "Highlighted line",
  "Program line",
  "Last line",
];
const type = (needle, blockType) => (p) => [{ type: "setBlockType", at: at(p, needle, 0), blockType }];
const item = (needle, kind) => (p) => [{ type: kind, at: at(p, needle, 0) }];
const mark = (needle, mark) => (p) => [{ type: "toggleMark", range: whole(p, needle), mark }];
const STEPS = [
  paste(LINES.join("\n")),
  type("Title", "heading1"),
  type("Subtitle", "heading2"),
  type("Small", "heading3"),
  type("Alpha", "bullet"),
  type("Beta", "bullet"),
  item("Beta", "indent"),
  type("Gamma", "ordered"),
  type("Delta", "ordered"),
  type("Epsilon", "task"),
  type("Zeta", "task"),
  item("Epsilon", "toggleTask"),
  (p) => [{ type: "insertBlock", at: at(p, "Quoted", 0), blockType: "quote" }],
  mark("bold", { type: "bold" }),
  mark("italic", { type: "italic" }),
  mark("under", { type: "underline" }),
  mark("struck", { type: "strike" }),
  mark("code", { type: "code" }),
  (p) => [{ type: "setLink", range: whole(p, "link"), href: "https://example.com/ipad" }],
  mark("red", { type: "color", color: "red" }),
  mark("yellow", { type: "highlight", color: "yellow" }),
  (p) => [{ type: "insert", at: at(p, "Broken"), text: "\u2028" }],
  (p) => [{ type: "insertBlock", at: at(p, "Broken", 0), blockType: "divider" }],
  item("Highlighted", "toggleCallout"),
  type("Program", "codeBlock"),
];

it("every family the iPad can write: as the browser writes the same content, and the browser rewrites every block without changing the Document", async () => {
  const world = await ipadAuthored("ipad-every-family", STEPS);
  const { w, ipad, pageId, pane } = world;
  expect(world.acks).toEqual(STEPS.map(() => ["applied"]));
  const display = shown(pane.blocks());
  expect(display).toEqual([
    "paragraph: Plain text",
    "heading1: Title here",
    "heading2: Subtitle here",
    "heading3: Small print",
    "bullet @0 •: Alpha item",
    "bullet @1 •: Beta item",
    "ordered @0 1.: Gamma item",
    "ordered @0 2.: Delta item",
    "task @0 [x]: Epsilon item",
    "task @0 [ ]: Zeta item",
    "paragraph >1: Quoted line",
    "paragraph: Marked [bold]{bold} [italic]{italic} [under]{underline} [struck]{strike} [code]{code} [link]{link(https://example.com/ipad)} [red]{color(red)} [yellow]{highlight(yellow)}",
    "paragraph: Broken\u2028 line",
    "divider",
    "paragraph ~💡: Highlighted line",
    "codeBlock: Program line",
    "paragraph: Last line",
  ]);
  const server = () => body(w.serverDoc(pageId));
  const before = written(server());
  const fresh = seen(w.serverDoc(pageId));
  const tab = await w.web.open(pageId);
  expect(await tab.wrote()).toBe(false);
  expect(seen(w.serverDoc(pageId))).toEqual(fresh);

  const other = await w.page([], ipad, "The same content, written in the browser");
  const web = await w.web.open(other);
  await web.setContent(await tab.json());
  await web.ready();
  expect(before).toEqual(written(body(w.serverDoc(other))));

  const blocks = async () => outline(await tab.json());
  const all = await blocks();
  // As the iPad rewrites the web's: Enter, then Backspace, or undo in a list and a quote.
  for (const line of display) {
    const word = line.match(/: (\w+)/)?.[1];
    if (!word) continue;
    await tab.typeAt(word, "there");
    for (const _ of "there") await tab.press("Backspace");
    await onWeb.press(tab, "Enter", word);
    expect(await blocks(), line).not.toEqual(all);
    if (/^[^:]*[@>]/.test(line)) await onWeb.history(tab, "undo");
    else await tab.press("Backspace");
    expect(await blocks(), line).toEqual(all);
  }
  await w.converge(pageId, ipad, tab);
  expect(await tab.wrote()).toBe(true);
  expect(written(server())).toEqual(before);
  expect(shown(pane.blocks())).toEqual(display);
  expect(w.web.errors).toEqual([]);
});
