import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Edit } from "../../../src/document/input/protocol";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, world, type TestPane, type World } from "./session-fixture";

/**
 * Seed 143 of the closed-page walk, reduced (the edit README, "A body stored under unsent rows"): the person types in a
 * paragraph offline and closes the page; a browser joins that paragraph into the block before, and the iPad hears of
 * it, in a body stored with the page closed or in a read with it open, and the typing follows into the browser's copy;
 * the browser then deletes the block the typing followed into, before the iPad sends, and the iPad hears of that too.
 * Only after a read of the join, then a body (and, with strict updates, a second read), is the typing kept; in every
 * other order both modes lose it. Without the follow's row it would have become recovery text; `main` loses it earlier,
 * at the join's body. To be fixed with the record of what was typed and what was copied, before the Document editor is
 * switched on (the README, "Not yet supported").
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const { paragraph, node } = content;
const p = (value: string) => paragraph(null, value);
const li = (value: string) => node("listItem", {}, p(value));
const ul = (...items: ContentNode[]) => node("bulletList", {}, ...items);

function seed(w: World, body: readonly ContentNode[]) {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

/** A browser that reads the server before each save. */
function browser(w: World) {
  const web = author(2);
  cleanup.push(async () => web.destroy());
  web.receive(w.server.snapshot("p").update);
  const save = (change: (fragment: Y.XmlFragment) => void) => {
    web.receive(Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(web.doc)));
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(() => change(web.doc.getXmlFragment(DOCUMENT_FIELD)));
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  return { save, remove: (index: number) => save((fragment) => fragment.delete(index, 1)) };
}
type Web = ReturnType<typeof browser>;

const textAt = (element: Y.XmlElement) => element.get(0) as Y.XmlText;

/** Every text block, lists included, depth first. */
function blocks(doc: Y.Doc) {
  const out: string[] = [];
  const visit = (node: Y.XmlElement | Y.XmlFragment) => {
    const children = node.toArray();
    if (node instanceof Y.XmlElement && (!children.length || children.some((child) => child instanceof Y.XmlText)))
      out.push(children.map((child) => (child instanceof Y.XmlText ? child.toString() : "")).join(""));
    else for (const child of children) if (child instanceof Y.XmlElement) visit(child);
  };
  visit(doc.getXmlFragment(DOCUMENT_FIELD));
  return out;
}
const count = (value: string, piece: string) => value.split(piece).length - 1;
const split = (a: TestPane, index: number, offset: number): Edit => ({ type: "split", at: { block: a.view!.blocks[index]!.ref, offset } });

const typings: Record<string, (a: TestPane, at: number) => void> = {
  typing: (a, at) => expect(a.type(" qtyped", at).status).toBe("applied"),
  "typing, then Enter before it": (a, at) => {
    expect(a.insert(at, 0, " qtyped").status).toBe("applied");
    expect(a.edit(split(a, at, 0)).status).toBe("applied");
  },
};

/** The browser joins "Beta line" into the block before it. */
const targets: Record<string, { body: readonly ContentNode[]; join: (web: Web) => void }> = {
  "a paragraph": {
    body: [p("Alpha line"), p("Beta line"), p("Gamma line")],
    join: (web) =>
      web.save((fragment) => {
        const into = textAt(fragment.get(0) as Y.XmlElement);
        into.insert(into.length, textAt(fragment.get(1) as Y.XmlElement).toString());
        fragment.delete(1, 1);
      }),
  },
  "a list": {
    body: [ul(li("Alpha line")), p("Beta line"), p("Gamma line")],
    join: (web) =>
      web.save((fragment) => {
        const item = ((fragment.get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement;
        textAt(item).insert(textAt(item).length, "Beta line");
        fragment.delete(1, 1);
      }),
  },
};

/** How the iPad hears of the join, then of the deletion: "body" with the page closed, "read" with it open. */
const orders = ["body, body", "body, read", "read, body", "read, read", "read + body, body"];
/** The orders that keep the typing, per mode. */
const keeps = { plain: ["read, body"], strict: ["read, body", "read, read"] };

describe("typing followed into a browser's copy of its paragraph, then the browser deletes that copy (closed-page walk seed 143)", () => {
  for (const strict of [false, true])
    for (const [how, type] of Object.entries(typings))
      for (const [into, { body, join }] of Object.entries(targets))
        for (const order of orders) {
          const kept = keeps[strict ? "strict" : "plain"].includes(order);
          (kept ? it : it.fails)(
            `${kept ? "" : "FAULT: "}${how}; joined into ${into}, then that is deleted; heard as ${order}${strict ? " (strict)" : ""}`,
            async () => {
              const w = await world(cleanup, undefined, { strict });
              seed(w, body);
              const d = await w.launch();
              await d.download();
              const a = d.open();
              await d.settle();
              let online = false;
              d.setOnline(() => online);
              d.sendContext.online = () => false;
              type(a, 1);
              await d.settle();
              a.close();
              await d.settle();
              const web = browser(w);
              const hear = async (kind: string) => {
                if (kind === "body") await d.download();
                else {
                  const pane = d.open();
                  online = true;
                  await d.settle();
                  await w.time.advance(30_000);
                  await d.settle();
                  online = false;
                  pane.close();
                }
                await d.settle();
              };
              const [first, second] = order.split(", ") as [string, string];
              join(web);
              for (const kind of first.split(" + ")) await hear(kind);
              web.remove(0);
              await hear(second);
              online = true;
              d.sendContext.online = () => true;
              const b = d.open();
              for (let i = 0; i < 4; i++) {
                await d.send();
                await w.time.advance(30_000);
                await d.settle();
              }
              b.close();
              const page = blocks(w.server.doc("p")).join("|");
              const recovered = (await d.recovered()) ?? "";
              expect(count(page, "qtyped") + count(recovered, "qtyped"), JSON.stringify({ page, recovered })).toBe(1);
              expect(await d.rows()).toEqual([]);
            },
            60_000,
          );
        }
});
