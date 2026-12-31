import { readFileSync } from "node:fs";
import * as Y from "yjs";
import { expect } from "vitest";
import { bytes, editorFamilies, goldenDescriber } from "../edit/helpers";
import { mixedWorld } from "./harness.mjs";
import { fingerprint, outline, seen, shown, toJson } from "./model.mjs";

// Shared by the block-family fixtures (families.*.mixed.mjs) and the parity checks (parity.mixed.mjs).

export const golden = (name) => JSON.parse(readFileSync(new URL(`../edit/golden/${name}.json`, import.meta.url), "utf8"));
export const fixtureJson = (name) => {
  const doc = new Y.Doc();
  doc.getXmlFragment("default");
  Y.applyUpdate(doc, bytes(editorFamilies[name]));
  return toJson(doc.getXmlFragment("default"));
};
export const statuses = (acks) => acks.map(({ status, reason }) => (reason ? `${status}:${reason}` : status));

/** A point in the iPad's display: `offset` units into the block holding `needle`, or right after `needle`. */
export function at(pane, needle, offset) {
  const { block, offset: after } = pane.find(needle);
  return { block: block.ref, offset: offset ?? after };
}
export function span(pane, needle, from, to) {
  const { block, offset } = pane.find(needle, true);
  return { from: { block: block.ref, offset: offset + from }, to: { block: block.ref, offset: offset + to } };
}
export const whole = (pane, needle) => span(pane, needle, 0, needle.length);

/**
 * The browser writes the family through its own editor; the iPad opens the page and shows the family's golden display
 * (the editor's adapter snapshot of the same content generated with the web's extensions).
 */
export async function webAuthored(name, { json = fixtureJson(name), trailing = false, world, without = [] } = {}) {
  const w = world ?? (await mixedWorld());
  const ipad = await w.device(undefined, { describer: goldenDescriber });
  const pageId = await w.page([], ipad, name);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  await tab.setContent(json);
  await w.converge(pageId, ipad, tab);
  // The golden display has its toggles open.
  pane.openToggles();
  const expected = shown(golden(name)).filter((line) => !without.includes(line));
  expect(shown(pane.blocks())).toEqual([...expected, ...(trailing ? ["paragraph"] : [])]);
  return { w, ipad, pageId, pane, tab };
}

/** Each step is one batch; returns the acknowledgment statuses of each. */
export function script(pane, steps) {
  return steps.map((step) => statuses(pane.batch(step(pane))));
}

/** After the edits: every side converges, and the browser shows the expected document. */
export async function settled({ w, ipad, pageId, pane, tab }) {
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  expect(texts.browser).toBe(texts.server);
  expect(texts.ipadModel).toBe(texts.server);
  expect(texts.replica).toBe(texts.server);
  expect(await tab.xml()).toBe(w.serverDoc(pageId).getXmlFragment("default").toString());
  const lines = outline(await tab.json());
  return lines;
}

/** A browser that never had the page opens the iPad's result: it shows it and writes nothing, nor deletes anything. */
export async function webOpens(w, pageId, lines) {
  const before = seen(w.serverDoc(pageId));
  const person = await w.freshWeb();
  const tab = await person.open(pageId);
  expect(await tab.wrote()).toBe(false);
  expect(outline(await tab.json())).toEqual(lines);
  expect(seen(w.serverDoc(pageId))).toEqual(before);
  // A write after the first sync (a normalization on a timer, the edit attribution's own transaction) comes after
  // `ready`: watch for three more seconds of the browser's own time, on its own timer queue (so that a timer the page
  // set earlier for that window has run), then let anything it wrote reach the server before calling the page unchanged.
  await tab.page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 3_000)));
  await tab.ready();
  expect(await tab.wrote()).toBe(false);
  expect(seen(w.serverDoc(pageId))).toEqual(before);
  expect(person.errors).toEqual([]);
  return tab;
}

/**
 * A fixture with page and person IDs that exist on this server, so that the web can store it. Its links to pages were
 * written when they still held the page's title: without it here, as the web writes them now.
 */
async function withRealIds(w, name) {
  const page = await w.page([], undefined, "Page");
  const untitled = await w.page([], undefined, "");
  const ids = { "page-id": page, "page-untitled": untitled, reader: w.writerId, writer: w.ownerId };
  const swap = (node) => {
    if (node.attrs)
      for (const key of ["pageId", "userId", "remindUser", "by"]) if (node.attrs[key] in ids) node.attrs = { ...node.attrs, [key]: ids[node.attrs[key]] };
    if (node.type === "pageLink") node.attrs = { pageId: node.attrs.pageId };
    node.content?.forEach(swap);
    return node;
  };
  return swap(fixtureJson(name));
}
export const atomsJson = (w) => withRealIds(w, "atoms");
/** Mentions of a group beside one of a person. The group is none of this server's, as after someone deleted it. */
export const mentionsJson = (w) => withRealIds(w, "mentions");

/**
 * The fixture of blocks the iPad shows as cards, without its block of a newer web version (today's web cannot write
 * it) and with the embedded database pointing at a database of this server. Pointing at anything else, the browser is
 * refused it and loads its whole page a second time (`faults.mixed.mjs`, the last scenario): whoever looks in between
 * finds no editor.
 */
export async function opaqueJson(w) {
  const target = await w.database("Birds");
  const json = fixtureJson("opaque");
  json.content = json.content
    .filter((node) => node.type !== "futureBlock")
    .map((node) => (node.type === "databaseBlock" ? { ...node, attrs: { ...node.attrs, pageId: target } } : node));
  return json;
}

/** Who edited a block last, and when: these change with any edit. */
export const ATTRIBUTION = ["editedBy", "editedByName", "editedAt"];

/** A body as ProseMirror JSON with every attribute it stores, but for who edited a block last. */
export function storedJson(root) {
  const strip = ({ attrs, content, ...node }) => {
    const kept = Object.entries(attrs ?? {}).filter(([name]) => !ATTRIBUTION.includes(name));
    return { ...node, ...(kept.length && { attrs: Object.fromEntries(kept) }), ...(content && { content: content.map(strip) }) };
  };
  return strip(toJson(root)).content;
}

/**
 * The body's elements, attributes and formatted text. How the text is spread over text nodes and runs is left out: both
 * editors may merge and split those.
 */
export function written(root) {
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
export const body = (doc) => doc.getXmlFragment("default");

const LEAVES = ["paragraph", "heading", "codeBlock", "horizontalRule", "detailsSummary"];
const HOLDERS = ["bulletList", "orderedList", "listItem", "taskList", "taskItem", "blockquote", "callout", "details", "detailsContent"];
/** The blocks of a body the iPad shows as cards, wherever they are: every block that is none it edits. */
export function cardElements(root) {
  return root.toArray().flatMap((node) => {
    if (!(node instanceof Y.XmlElement) || LEAVES.includes(node.nodeName)) return [];
    return HOLDERS.includes(node.nodeName) ? cardElements(node) : [node];
  });
}

/** Content of a newer web version: an unknown inline node, mark, attribute and block (the editor's protected fixture). */
export async function futureContent(options) {
  const w = await mixedWorld();
  const ipad = await w.device(undefined, { describer: goldenDescriber, ...options });
  const pageId = await w.page([], ipad, "Future");
  w.installBody(pageId, bytes(editorFamilies.protected));
  const pane = ipad.open(pageId);
  await ipad.settle();
  await ipad.poll();
  expect(shown(pane.blocks())).toEqual(shown(golden("protected")));
  const kept = () => {
    const doc = w.storedDoc(pageId);
    try {
      const body = doc.getXmlFragment("default").toArray();
      // The unknown inline node, the paragraph of unknown marks, the paragraph and list item with an unknown
      // attribute, the unknown block.
      return [body[0].get(1), body[1], body[2], body[3].get(0), body[4]].map(fingerprint);
    } finally {
      doc.destroy();
    }
  };
  return { w, ipad, pageId, pane, kept };
}

/** The iPad writes the family into an empty Document; the server stores what it sends. */
export async function ipadAuthored(name, steps) {
  const w = await mixedWorld();
  const ipad = await w.device(undefined, { describer: goldenDescriber });
  const pageId = await w.page([], ipad, name);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const acks = script(pane, steps);
  await ipad.flush();
  await ipad.poll();
  expect(ipad.modelText(pageId)).toBe(w.storedText(pageId));
  return { w, ipad, pageId, pane, acks };
}
export const paste = (text) => (p) => {
  const point = { block: p.blocks()[0].ref, offset: 0 };
  return [{ type: "paste", range: { from: point, to: point }, text }];
};
export const blockAfter = (p, needle) => p.blocks()[p.text().indexOf(needle) + 1].ref;

/** The first browser to open the iPad's Document shows it as the web's own blocks and writes nothing. */
export async function webOpensFirst(world, lines) {
  const tab = await webOpens(world.w, world.pageId, lines);
  expect(await tab.plain()).toBe(world.w.serverText(world.pageId));
  return tab;
}

/**
 * The iPad's structural intents leave the Document the web's own keys or commands leave: each case runs once on the
 * iPad and once in the browser, on two pages the browser wrote alike.
 */
/**
 * The iPad's edit and the web's keys, each on its own page holding `content`, give the same outline. With `check`, the
 * two outlines go to it as `{ ipad, web }` instead of being compared (for a pinned known difference). With `open`, every
 * toggle is open on both sides before the edit; otherwise they are closed.
 */
export async function parity({ content, needle, atStart, open = false, edit, web, check }) {
  const w = await mixedWorld();
  const ipad = await w.device(undefined, { describer: goldenDescriber });
  const onIpad = await w.page([], ipad, "On the iPad");
  const pane = ipad.open(onIpad);
  await ipad.settle();
  const tab = await w.web.open(onIpad);
  await tab.setContent(content);
  await w.converge(onIpad, ipad, tab);
  if (open) pane.openToggles();
  expect(statuses(pane.batch(edit(pane)))).toEqual(["applied"]);
  await w.converge(onIpad, ipad, tab);
  const ipadResult = outline(await tab.json());

  const onWeb = await w.page([], undefined, "In the browser");
  const other = await w.web.open(onWeb);
  await other.setContent(content);
  await other.ready();
  if (open) await other.openToggles();
  await other.caret(needle, atStart);
  await web(other);
  await other.ready();
  const webResult = outline(await other.json());
  expect(w.web.errors).toEqual([]);
  if (check) check({ ipad: ipadResult, web: webResult });
  else expect(ipadResult).toEqual(webResult);
}
export const keys =
  (...names) =>
  async (tab) => {
    for (const name of names) await tab.press(name);
  };
