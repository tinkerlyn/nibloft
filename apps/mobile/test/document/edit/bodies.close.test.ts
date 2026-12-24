import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Edit } from "../../../src/document/input/protocol";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, world, type TestPane, type World } from "./session-fixture";

/**
 * An open session applies a newer body itself and repairs in a write of its own (`refreshBody`): the queue's write that
 * stores the body commits, and before the session's repair the page closes, or the person signs in again (the edit
 * README, "What remains", "A body an open session applies"). Closing the page there leaves a join the browser made too
 * twice, as a kill does. Typing in a paragraph the browser deleted is lost when nothing happens in between, as on
 * `main` ("A deletion that reaches an editing session in a body"). Each pinned as a `FAULT:` test; from the second
 * review's probe.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const { paragraph } = content;
const p = (value: string) => paragraph(null, value);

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
  const textOf = (fragment: Y.XmlFragment, i: number) => (fragment.get(i) as Y.XmlElement).get(0) as Y.XmlText;
  return {
    extend: (i: number, value: string) => save((fragment) => textOf(fragment, i).insert(textOf(fragment, i).length, value)),
    remove: (i: number) => save((fragment) => fragment.delete(i, 1)),
    join: (i: number) =>
      save((fragment) => {
        textOf(fragment, i - 1).insert(textOf(fragment, i - 1).length, textOf(fragment, i).toString());
        fragment.delete(i, 1);
      }),
  };
}
type Web = ReturnType<typeof browser>;

/** Every text block, depth first. */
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
const join = (a: TestPane, index: number): Edit => ({ type: "joinBackward", at: { block: a.view!.blocks[index]!.ref, offset: 0 } });

const repairs: Record<string, { act: (a: TestPane, web: Web) => void; words: string[] }> = {
  "typing follows the browser's join": {
    act: (a, web) => {
      expect(a.type(" qtyped", 1).status).toBe("applied");
      web.join(1);
    },
    words: ["Beta", "qtyped"],
  },
  "a join the browser made too settles": {
    act: (a, web) => {
      expect(a.edit(join(a, 1)).status).toBe("applied");
      web.join(1);
    },
    words: ["Beta"],
  },
  "the browser's typing in a paragraph the iPad joined is rescued": {
    act: (a, web) => {
      expect(a.edit(join(a, 1)).status).toBe("applied");
      web.extend(1, " wbrowser");
    },
    words: ["Beta", "wbrowser"],
  },
  "typing in a paragraph the browser deleted": {
    act: (a, web) => {
      expect(a.type(" qtyped", 1).status).toBe("applied");
      web.remove(1);
    },
    words: ["qtyped"],
  },
};
const thens = ["nothing happens", "the page closes", "signed in again"] as const;
const faults: Record<string, readonly (typeof thens)[number][]> = {
  "a join the browser made too settles": ["the page closes"],
  "typing in a paragraph the browser deleted": ["nothing happens"],
};

describe("a newer body an open session repairs itself, and between the queue's write and that repair", () => {
  for (const strict of [false, true])
    for (const [name, { act, words }] of Object.entries(repairs))
      for (const then of thens) {
        const fault = faults[name]?.includes(then) ?? false;
        (fault ? it.fails : it)(
          `${fault ? "FAULT: " : ""}${name}; ${then}${strict ? " (strict)" : ""}`,
          async () => {
            const w = await world(cleanup, undefined, { strict });
            seed(w, [p("Alpha line"), p("Beta line"), p("Gamma line")]);
            const d = await w.launch();
            await d.download();
            let armed = false;
            let changing: Promise<unknown> | undefined;
            const pane = d.open();
            // As soon as the queue's write stores the newer body, before the session's own repair.
            const stop = d.replica.subscribe(({ changes }) => {
              if (!armed || !changes.some(({ table }) => table === "download_pages")) return;
              armed = false;
              if (then === "the page closes") pane.close();
              if (then === "signed in again") changing = d.publish({ session: "session-2" });
            });
            cleanup.push(async () => stop());
            await d.settle();
            let online = false;
            d.setOnline(() => online);
            d.sendContext.online = () => false;
            act(pane, browser(w));
            await d.settle();
            armed = true;
            await d.download();
            await changing;
            await d.settle();
            expect(armed).toBe(false);
            online = true;
            d.sendContext.online = () => true;
            const b = d.open();
            for (let i = 0; i < 5; i++) {
              await d.send();
              await w.time.advance(30_000);
              await d.settle();
            }
            b.close();
            const page = blocks(w.server.doc("p")).join("|");
            const recovered = (await d.recovered()) ?? "";
            const wrong = ["Alpha", "Gamma", ...words]
              .map((word) => [word, count(page, word) + count(recovered, word)] as const)
              .filter(([, total]) => total !== 1)
              .map(([word, total]) => `${word} x${total}`);
            if (count(recovered, "wbrowser")) wrong.push("wbrowser recovered");
            expect(wrong, JSON.stringify({ page, recovered })).toEqual([]);
            expect(await d.rows()).toEqual([]);
          },
          60_000,
        );
      }
});
