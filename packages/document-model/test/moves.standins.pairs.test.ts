import { expect, test } from "vitest";
import * as Y from "yjs";
import { apply, field, ipad, pull, replica, send } from "./moves-fixture";

/**
 * From the review of pull request 85. A node pairs only with a copy of the same name (`nodePairs` in moves.ts), and that
 * decides whether the iPad's own unsent node in it has a place to follow to.
 */
type Tree = string | { name: string; children: Tree[] };
const tree = (name: string, ...children: Tree[]) => ({ name, children });
function node({ name, children }: Exclude<Tree, string>): Y.XmlElement {
  const made = new Y.XmlElement(name);
  made.insert(
    0,
    children.map((child) => {
      if (typeof child !== "string") return node(child);
      const text = new Y.XmlText();
      text.insert(0, child);
      return text;
    }),
  );
  return made;
}
const shown = (type: Y.XmlFragment | Y.XmlElement): unknown[] =>
  type.toArray().map((child) => (child instanceof Y.XmlText ? child.toString() : [(child as Y.XmlElement).nodeName, ...shown(child as Y.XmlElement)]));

/** The iPad presses Enter at the end of the quote's paragraph and types, unsent; the browser writes the quote anew as `written`. */
function quoteAnew(written: Exclude<Tree, string>) {
  const seed = new Y.Doc();
  seed.clientID = 1;
  seed.getXmlFragment(field).insert(0, [node(tree("blockquote", tree("paragraph", "Call the dentist"))), node(tree("paragraph", "Omega"))]);
  const origin = Y.encodeStateAsUpdate(seed);
  const [server, web] = [replica(origin), replica(origin)];
  const device = ipad(origin);
  pull(device, server);
  const quote = device.model.project().blocks[0]!;
  if (quote.kind !== "block") throw new Error("no quote");
  expect(apply(device.model, { type: "splitBlock", block: quote.children[0]!.ref, offset: 16 })).toMatchObject({ ok: true });
  const made = device.model.project().blocks[0]!;
  if (made.kind !== "block") throw new Error("no quote");
  const caret = { block: made.children[1]!.ref, offset: 0 };
  expect(apply(device.model, { type: "replaceText", range: { from: caret, to: caret }, text: "from the iPad" })).toMatchObject({ ok: true });
  web.transact(() => {
    web.getXmlFragment(field).delete(0, 1);
    web.getXmlFragment(field).insert(0, [node(written)]);
  });
  send(web, server);
  pull(device, server);
  send(device.doc, server);
  pull(device, server);
  expect(shown(device.doc.getXmlFragment(field))).toEqual(shown(server.getXmlFragment(field)));
  return shown(server.getXmlFragment(field))[0];
}

test("a new paragraph in a quote that the browser writes anew follows into it", () => {
  expect(quoteAnew(tree("blockquote", tree("paragraph", "Call the dentist")))).toEqual([
    "blockquote",
    ["paragraph", "Call the dentist"],
    ["paragraph", "from the iPad"],
  ]);
});

test("LIMIT: it is lost where the browser also turns the quote's paragraph into a heading", () => {
  // The paragraph pairs with no node of another name, and so neither does the quote around it: there is no place to follow to.
  expect(quoteAnew(tree("blockquote", tree("heading", "Call the dentist")))).toEqual(["blockquote", ["heading", "Call the dentist"]]);
});
