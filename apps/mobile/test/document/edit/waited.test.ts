import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Edit } from "../../../src/document/input/protocol";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, paragraphs, world, type Launch, type TestPane, type World } from "./session-fixture";

/**
 * A build that opened waiting for something (the edit README, "Storing a read", step 5): signed in again as an ordinary
 * read is written, the read is left out, and what the person typed beside its text in that moment waits for it. The
 * read that brings it makes the page whole and editable. From then on the page is compared with the server and repaired
 * like any other: ordinary edits made later, with no sign-in near them, end as they do on a page nobody signed in on.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});
const count = (value: string, piece: string) => value.split(piece).length - 1;
const text = (w: World) => paragraphs(w.server.doc("p")).join("|");

function browser(w: World) {
  const web = author(2);
  cleanup.push(async () => web.destroy());
  const textAt = (index: number) => (web.doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement).get(0) as Y.XmlText;
  const save = (change: () => void) => {
    web.receive(Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(web.doc)));
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(change);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  return {
    type: (index: number, value: string) => save(() => textAt(index).insert(textAt(index).length, value)),
    join: (index: number) =>
      save(() => {
        textAt(index - 1).insert(textAt(index - 1).length, textAt(index).toString());
        web.doc.getXmlFragment(DOCUMENT_FIELD).delete(index, 1);
      }),
  };
}
type Web = ReturnType<typeof browser>;

/** Signs in again as the session writes its next read, and types beside that read's text in the same turn. */
function signInAtTheRead(d: Launch, type: () => void) {
  const { journal } = d.drafts;
  const queueRead = journal.queueRead.bind(journal);
  let changing: Promise<unknown> | undefined;
  journal.queueRead = (...args) => {
    journal.queueRead = queueRead;
    changing = d.publish({ session: "session-2" });
    const done = queueRead(...args);
    type();
    return done;
  };
  return async () => {
    expect(changing).toBeDefined();
    await changing;
  };
}

const joinBeta = (a: TestPane): Edit => ({ type: "joinBackward", at: { block: a.view!.blocks[1]!.ref, offset: 0 } });
const later: [string, (a: TestPane, web: Web) => void, string[]][] = [
  [
    "types in a paragraph the browser joins away",
    (a, web) => {
      expect(a.type(" qkept", 1).status).toBe("applied");
      web.join(1);
    },
    ["qkept"],
  ],
  [
    "joins a paragraph the browser types in",
    (a, web) => {
      expect(a.edit(joinBeta(a)).status).toBe("applied");
      web.type(1, " wbrowser");
    },
    ["wbrowser"],
  ],
  [
    "joins a paragraph the browser joins too",
    (a, web) => {
      expect(a.edit(joinBeta(a)).status).toBe("applied");
      web.join(1);
    },
    [],
  ],
];

for (const strict of [false, true])
  describe(`a page that waited for a read left out at a sign-in, whole again${strict ? " (strict)" : ""}`, { timeout: 30_000 }, () => {
    async function start() {
      const w = await world(cleanup, undefined, { strict });
      const peer = new Y.Doc();
      writeContent(
        peer.getXmlFragment(DOCUMENT_FIELD),
        ["Alpha line", "Beta line", "Gamma line"].map((line) => content.paragraph(null, line)),
      );
      w.server.web("p", Y.encodeStateAsUpdate(peer));
      peer.destroy();
      const d = await w.launch();
      await d.download();
      const a = d.open();
      await d.settle();
      const web = browser(w);
      web.type(0, " wfirst");
      const signedIn = signInAtTheRead(d, () => expect(a.type(" qfirst", 0).status).toBe("applied"));
      await w.time.advance(30_000);
      await signedIn();
      await d.settle();
      await rounds(w, d, 3);
      expect(await d.rows()).toEqual([]);
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
      expect(text(w)).toBe("Alpha line wfirst qfirst|Beta line|Gamma line");
      return { w, d, a, web };
    }
    async function rounds(w: World, d: Launch, times: number) {
      for (let i = 0; i < times; i++) {
        await d.send();
        await w.time.advance(30_000);
        await d.settle();
      }
    }

    for (const [what, act, words] of later)
      it(`the person ${what}: every word is on the page or in the recovery text once`, async () => {
        const { w, d, a, web } = await start();
        d.setOnline(() => false);
        d.sendContext.online = () => false;
        act(a, web);
        await d.settle();
        d.setOnline(() => true);
        await w.time.advance(30_000);
        await d.settle();
        d.sendContext.online = () => true;
        await rounds(w, d, 5);
        const shown = text(w);
        const recovered = (await d.recovered()) ?? "";
        for (const word of ["Alpha", "Beta line", "Gamma", "wfirst", "qfirst", ...words])
          expect(count(shown, word) + count(recovered, word), JSON.stringify({ word, shown, recovered })).toBe(1);
        expect(a.text().join("|")).toBe(shown);
        expect(await d.rows()).toEqual([]);
      });

    it("the server loses a browser's typing the page showed: it is sent back", async () => {
      const { w, d, a, web } = await start();
      const before = w.server.snapshot("p").update;
      web.type(2, " wlost");
      await w.time.advance(30_000);
      await d.settle();
      expect(a.text()[2]).toBe("Gamma line wlost");
      w.server.restore("p", before);
      await rounds(w, d, 4);
      expect(text(w)).toBe("Alpha line wfirst qfirst|Beta line|Gamma line wlost");
    });
  });
