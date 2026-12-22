import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import type { Edit } from "../../../src/document/input/protocol";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch, type World } from "./session-fixture";

/**
 * Text moved into a paragraph the server then loses, together with the paragraph. The iPad holds the move in stored
 * rows: its deletion applies, its insertion waits for the paragraph (the README, "Set-aside rows"). The deletion alone
 * must never leave: the page stays incomplete, the server keeps the text, and it shows once when the paragraph returns.
 */
vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const p = (value: string) => content.paragraph(null, value);
const text = (w: World) => paragraphs(w.server.doc("p"));
const failing = () => refuse(500, "internal");
const textAt = (doc: Y.Doc, index: number) => (doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement).get(0) as Y.XmlText;

for (const mover of ["a browser", "a browser, cut and paste,", "the iPad", "the iPad, cut and paste,"] as const) {
  for (const strict of [false, true]) {
    for (const reader of ["the editor opens", "the editor opens and the person types elsewhere"] as const) {
      it(`${mover} moves "bravo" into a paragraph the server loses with it (strict ${strict}): ${reader}`, async () => {
        const w = await world(cleanup, undefined, { strict });
        const peer = new Y.Doc();
        writeContent(peer.getXmlFragment(DOCUMENT_FIELD), [p("alpha"), p("bravo")] as ContentNode[]);
        w.server.web("p", Y.encodeStateAsUpdate(peer));
        peer.destroy();
        const d = await w.launch();
        await d.download();
        let a = d.open();
        await d.settle();
        const before = w.server.snapshot("p").update;
        // 1. A browser adds a paragraph; the iPad downloads the page with it.
        const web = author();
        cleanup.push(async () => web.destroy());
        web.receive(before);
        w.server.web("p", web.append("unsaved"));
        await d.download();
        await d.settle();
        // 2. "bravo" is moved to the end of that paragraph, in one update, and the iPad has the server's copy of it.
        if (mover === "a browser, cut and paste,") {
          for (const change of [() => textAt(web.doc, 1).delete(0, "bravo".length), () => textAt(web.doc, 2).insert("unsaved".length, " bravo")]) {
            const vector = Y.encodeStateVector(web.doc);
            web.doc.transact(change);
            w.server.web("p", Y.encodeStateAsUpdate(web.doc, vector));
            await w.time.advance(PROBE_INTERVAL);
            await d.settle();
          }
        } else if (mover === "a browser") {
          const vector = Y.encodeStateVector(web.doc);
          web.doc.transact(() => {
            textAt(web.doc, 1).delete(0, "bravo".length);
            textAt(web.doc, 2).insert("unsaved".length, " bravo");
          });
          w.server.web("p", Y.encodeStateAsUpdate(web.doc, vector));
          await w.time.advance(PROBE_INTERVAL);
          await d.settle();
        } else {
          expect(a.remove(1, 0, "bravo".length).status).toBe("applied");
          if (mover.includes("cut")) {
            await d.settle();
            await d.send();
          }
          expect(a.type(" bravo", 2).status).toBe("applied");
          await d.settle();
          await d.send();
        }
        expect(a.text()).toEqual(["alpha", "", "unsaved bravo"]);
        expect(text(w)).toEqual(a.text());
        // 3. The server loses both; the iPad gets the page without them while it cannot ask for changes, and is closed.
        w.fault.changes = w.fault.snapshot = failing;
        w.server.restore("p", before);
        await d.download();
        await d.settle();
        a.close();
        await d.settle();
        w.fault.changes = w.fault.snapshot = undefined;
        expect(text(w)).toEqual(["alpha", "bravo"]);
        // 4. The page is opened again.
        a = d.open();
        await d.settle();
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
        if (reader.includes("types")) expect(a.type(" more", 0).status).toBe("refused");
        for (let i = 0; i < 5; i++) {
          await d.send();
          await w.time.advance(PROBE_INTERVAL);
          await d.settle();
        }
        expect(text(w)).toEqual(["alpha", "bravo"]);
        expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "incomplete" });
        // 5. The browser that still has everything sends it back.
        w.server.web("p", Y.encodeStateAsUpdate(web.doc));
        for (let i = 0; i < 5; i++) {
          await w.time.advance(PROBE_INTERVAL);
          await d.settle();
          await d.send();
        }
        expect(a.text()).toEqual(["alpha", "", "unsaved bravo"]);
        expect(text(w)).toEqual(a.text());
        expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
      });
    }
  }
}

const editable = (d: Launch) => {
  const state = d.sessions.session("p")?.state;
  return state?.status === "open" && state.readOnly === null;
};
const INCOMPLETE = { status: "open", readOnly: "incomplete" };

/** A browser types behind "alpha". */
function elsewhere(w: World) {
  const browser = author();
  browser.receive(w.server.snapshot("p").update);
  const update = browser.insert(0, "alpha".length, " more");
  browser.destroy();
  return update;
}

/**
 * "bravo" and "unsaved" are paragraphs of two browsers' and the server's; "bravo" is moved behind "unsaved", in one row
 * or in two (cut, then pasted). The server loses all of it, and the iPad gets the page without it while it cannot ask
 * for changes, with the page closed. `stored`: the iPad has the paragraph "bravo" in a row of its own, and keeps it.
 */
async function lostMove(rows: "one row" | "two rows", strict: boolean, stored = false) {
  const w = await world(cleanup, undefined, { strict });
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), [p("alpha")]);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
  const before = w.server.snapshot("p").update;
  const [web, other] = [author(), author()];
  cleanup.push(async () => [web, other].forEach((browser) => browser.destroy()));
  for (const browser of [web, other]) browser.receive(before);
  const [source, target] = [web.append("bravo"), other.append("unsaved")];
  w.server.web("p", target);
  if (!stored) w.server.web("p", source);
  const d = await w.launch();
  await d.download();
  const first = d.open();
  await d.settle();
  const pull = async () => {
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  };
  if (stored) {
    w.server.web("p", source);
    await pull();
  }
  other.receive(source);
  const at = (value: string) => paragraphs(other.doc).indexOf(value);
  const [from, to] = [at("bravo"), at("unsaved")];
  const cut = () => textAt(other.doc, from).delete(0, "bravo".length);
  const paste = () => textAt(other.doc, to).insert("unsaved".length, " bravo");
  const move = () => {
    cut();
    paste();
  };
  for (const change of rows === "one row" ? [move] : [cut, paste]) {
    const vector = Y.encodeStateVector(other.doc);
    other.doc.transact(change);
    w.server.web("p", Y.encodeStateAsUpdate(other.doc, vector));
    await pull();
  }
  const whole = first.text();
  expect(whole).toEqual(paragraphs(other.doc));
  expect(whole).toContain("unsaved bravo");
  w.fault.changes = w.fault.snapshot = failing;
  w.server.restore("p", before);
  await d.download();
  await d.settle();
  first.close();
  await d.settle();
  const online = (value: boolean) => (w.fault.changes = w.fault.snapshot = value ? undefined : failing);
  online(true);
  const pane = d.open();
  // In no turn does the page take edits while it hides text the server shows.
  const hiding: string[] = [];
  d.sessions.session("p")!.subscribe(() => {
    if (editable(d) && text(w).includes("bravo") && !pane.text().join("|").includes("bravo")) hiding.push(pane.text().join("|"));
  });
  await d.settle();
  return {
    w,
    d,
    pane,
    hiding,
    pull,
    online,
    whole,
    /** A replica that has the paragraph "bravo", and neither "unsaved" nor the move, sends what it has. */
    sendSource: () => w.server.web("p", source),
    sendAll: () => w.server.web("p", Y.encodeStateAsUpdate(other.doc)),
    /** The same browser deletes the text "bravo". */
    deleteText() {
      const vector = Y.encodeStateVector(web.doc);
      const index = paragraphs(web.doc).indexOf("bravo");
      textAt(web.doc, index).delete(0, "bravo".length);
      w.server.web("p", Y.encodeStateAsUpdate(web.doc, vector));
    },
    async rounds(count = 5) {
      for (let i = 0; i < count; i++) {
        await d.send();
        await pull();
      }
    },
  };
}

for (const strict of [false, true]) {
  for (const rows of ["one row", "two rows"] as const) {
    describe(`text moved in ${rows}, with ${strict ? "strict" : "plain"} sends`, () => {
      it("is not hidden on a page that takes edits when only its old paragraph comes back", async () => {
        const { w, d, pane, hiding, pull, whole, sendSource, sendAll, rounds } = await lostMove(rows, strict);
        await pull();
        expect(pane.text()).toEqual(["alpha"]);
        expect(editable(d)).toBe(true);
        sendSource();
        await pull();
        expect(pane.text()).toEqual(["alpha", ""]);
        expect(d.sessions.session("p")?.state).toEqual(INCOMPLETE);
        // Backspace on the line that looks empty would delete the paragraph, and "bravo" with it, for everyone.
        const join: Edit = { type: "joinBackward", at: { block: pane.view!.blocks[1]!.ref, offset: 0 } };
        expect(pane.edit(join).status).toBe("refused");
        // Another change is no reason to open it: the next read compares again.
        w.server.web("p", elsewhere(w));
        await rounds();
        expect(d.sessions.session("p")?.state).toEqual(INCOMPLETE);
        expect(text(w)).toEqual(["alpha more", "bravo"]);
        expect(hiding).toEqual([]);
        sendAll();
        await rounds();
        expect(pane.text()).toEqual(["alpha more", ...whole.slice(1)]);
        expect(text(w)).toEqual(pane.text());
        expect(editable(d)).toBe(true);
      });

      it("keeps the page read-only when a downloaded body brings the old paragraph back, before the next read", async () => {
        const { w, d, pane, hiding, online, sendSource, rounds } = await lostMove(rows, strict);
        await rounds(1);
        expect(editable(d)).toBe(true);
        online(false);
        sendSource();
        await d.download();
        await d.settle();
        expect(pane.text()).toEqual(["alpha", ""]);
        expect(d.sessions.session("p")?.state).toEqual(INCOMPLETE);
        online(true);
        await rounds();
        expect(d.sessions.session("p")?.state).toEqual(INCOMPLETE);
        expect(text(w)).toEqual(["alpha", "bravo"]);
        expect(hiding).toEqual([]);
      });

      it("lets the page take edits at once when a downloaded body gives the move its place, before the next read", async () => {
        const { w, d, pane, pull, online, whole, sendSource, sendAll, rounds } = await lostMove(rows, strict);
        sendSource();
        await pull();
        expect(d.sessions.session("p")?.state).toEqual(INCOMPLETE);
        online(false);
        sendAll();
        await d.download();
        await d.settle();
        expect(pane.text()).toEqual(whole);
        expect(editable(d)).toBe(true);
        online(true);
        await rounds();
        expect(text(w)).toEqual(whole);
        expect(pane.text()).toEqual(whole);
      });

      it("is forgotten with the rows when the server is restored from a backup: a newer body then leaves the page open for edits", async () => {
        const { w, d, pane, pull, online, sendSource, rounds } = await lostMove(rows, strict);
        sendSource();
        await pull();
        expect(d.sessions.session("p")?.state).toEqual(INCOMPLETE);
        online(false);
        w.server.restoreGeneration("restored");
        await d.publish({ generation: "restored" });
        await d.download();
        await d.settle();
        expect(pane.text()).toEqual(["alpha", "bravo"]);
        expect(editable(d)).toBe(true);
        w.server.web("p", elsewhere(w));
        await d.download();
        await d.settle();
        expect(pane.text()).toEqual(["alpha more", "bravo"]);
        expect(editable(d)).toBe(true);
        online(true);
        await rounds();
        expect(text(w)).toEqual(["alpha more", "bravo"]);
        expect(pane.text()).toEqual(text(w));
      });

      it("lets the page take edits again once the server has deleted the text too", async () => {
        const { w, d, pane, pull, sendSource, deleteText, rounds } = await lostMove(rows, strict);
        sendSource();
        await pull();
        expect(d.sessions.session("p")?.state).toEqual(INCOMPLETE);
        deleteText();
        await pull();
        expect(editable(d)).toBe(true);
        expect(pane.type(" more", 0).status).toBe("applied");
        await d.settle();
        await rounds();
        expect(text(w)).toEqual(["alpha more", ""]);
        expect(pane.text()).toEqual(text(w));
      });

      it("is not deleted by the iPad when the server lacks its old paragraph as well, and a replica from before the move has it", async () => {
        const { w, d, hiding, sendSource, rounds } = await lostMove(rows, strict, true);
        await rounds();
        sendSource();
        await rounds();
        expect(text(w)).toEqual(["alpha", "bravo"]);
        expect(d.sessions.session("p")?.state).toEqual(INCOMPLETE);
        expect(hiding).toEqual([]);
      });
    });
  }
}

// The other half waits here: the new place is there, and the deletion in the lost paragraph has nothing to delete yet.
it.each([false, true])("text moved out of a lost paragraph is sent, and shows once when the paragraph comes back (strict %s)", async (strict) => {
  const w = await world(cleanup, undefined, { strict });
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), [p("alpha")]);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
  const before = w.server.snapshot("p").update;
  // Two browsers: an edit of the one that wrote the lost paragraph waits for that paragraph whole.
  const [web, other] = [author(), author()];
  cleanup.push(async () => [web, other].forEach((browser) => browser.destroy()));
  for (const browser of [web, other]) browser.receive(before);
  const source = web.append("bravo");
  w.server.web("p", source);
  const d = await w.launch();
  await d.download();
  const first = d.open();
  await d.settle();
  other.receive(source);
  const vector = Y.encodeStateVector(other.doc);
  other.doc.transact(() => {
    textAt(other.doc, 1).delete(0, "bravo".length);
    textAt(other.doc, 0).insert("alpha".length, " bravo");
  });
  w.server.web("p", Y.encodeStateAsUpdate(other.doc, vector));
  const rounds = async (count: number) => {
    for (let i = 0; i < count; i++) {
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      await d.send();
    }
  };
  await rounds(1);
  expect(first.text()).toEqual(["alpha bravo", ""]);
  w.fault.changes = w.fault.snapshot = failing;
  w.server.restore("p", before);
  await d.download();
  await d.settle();
  first.close();
  await d.settle();
  w.fault.changes = w.fault.snapshot = undefined;
  const pane = d.open();
  await d.settle();
  await rounds(3);
  expect(editable(d)).toBe(true);
  expect(text(w)).toEqual(["alpha bravo"]);
  w.server.web("p", source);
  await rounds(4);
  expect(text(w)).toEqual(["alpha bravo", ""]);
  expect(pane.text()).toEqual(text(w));
  expect(editable(d)).toBe(true);
});

// Known fault (the README, "Not yet supported"), on `main` too and to fix before the editor is switched on: the person had
// typed into the lost paragraph, the server refuses that row, and the sender's repair (`storedBeyond`) sends what the
// iPad's stored copy holds beyond the server's, the deletion without the insertion that waits.
for (const strict of [false, true]) {
  for (const open of [false, true]) {
    it.fails(
      `FAULT: text moved into a lost paragraph stays when typing there is refused (strict ${strict}, editor ${open ? "opened again" : "closed"})`,
      async () => {
        const w = await world(cleanup, undefined, { strict });
        const peer = new Y.Doc();
        writeContent(peer.getXmlFragment(DOCUMENT_FIELD), [p("alpha"), p("bravo")]);
        w.server.web("p", Y.encodeStateAsUpdate(peer));
        peer.destroy();
        const d = await w.launch();
        await d.download();
        const pane = d.open();
        await d.settle();
        const before = w.server.snapshot("p").update;
        const web = author();
        cleanup.push(async () => web.destroy());
        web.receive(before);
        w.server.web("p", web.append("unsaved"));
        await d.download();
        await d.settle();
        const vector = Y.encodeStateVector(web.doc);
        web.doc.transact(() => {
          textAt(web.doc, 1).delete(0, "bravo".length);
          textAt(web.doc, 2).insert("unsaved".length, " bravo");
        });
        w.server.web("p", Y.encodeStateAsUpdate(web.doc, vector));
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
        expect(pane.text()).toEqual(["alpha", "", "unsaved bravo"]);
        // Typed, and not sent before the server loses the paragraph.
        w.fault.changes = w.fault.snapshot = w.fault.send = failing;
        expect(pane.insert(2, 0, "mine ").status).toBe("applied");
        await d.settle();
        w.server.restore("p", before);
        await d.download();
        await d.settle();
        pane.close();
        await d.settle();
        w.fault.changes = w.fault.snapshot = w.fault.send = undefined;
        if (open) d.open();
        for (let i = 0; i < 8; i++) {
          await d.send();
          await w.time.advance(PROBE_INTERVAL);
          await d.settle();
        }
        expect(await d.rows()).toEqual([]);
        expect(await d.recovered()).toBe("mine ");
        expect(text(w)).toEqual(["alpha", "bravo"]);
      },
    );
  }
}
