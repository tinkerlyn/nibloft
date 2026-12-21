import { expect, it } from "vitest";
import { readCatalogState } from "../../../src/sync/catalog";
import { arrange, expectOnceInOrder, knownFault } from "./expect.mjs";
import { mixedWorld, paragraph } from "./harness.mjs";
import { count, plainText } from "./model.mjs";
import { waitUntil } from "./wait.mjs";

const applied = (acks) => acks.every(({ status }) => status === "applied");
/** The number of text nodes the paragraph at `index` holds in a Yjs document. */
const textNodes = (doc, index = 1) => doc.getXmlFragment("default").get(index).toArray().length;

/**
 * The iPad and the browser type into the same empty paragraph at the same time, so that once both have synced the
 * paragraph holds two text nodes. Yjs orders concurrent inserts by client ID: the node of the larger ID comes second.
 * Until the browser's node comes where `browserSecond` asks, the browser's tab is loaded again and the iPad's pane
 * opened again, in turn: each gets a new random client ID, so neither side's ID being near an end of the range can
 * stall the choice.
 */
async function twoTextNodes(browserSecond) {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Merge before"), paragraph(), paragraph("Merge after")], ipad);
  let pane = ipad.open(pageId);
  await ipad.settle();
  const ipadDoc = () => ipad.documents.get(pageId)();
  const tab = await w.web.open(pageId);
  for (let attempt = 1; (await tab.clientID()) > ipadDoc().clientID !== browserSecond; attempt++) {
    if (attempt === 60) throw new Error("No pair of client IDs in the asked order after 60 new ones");
    if (attempt % 2) await tab.reload();
    else {
      pane.close();
      await ipad.settle();
      pane = ipad.open(pageId);
      await ipad.settle();
    }
  }
  const ipadClient = ipadDoc().clientID;

  w.network.holdUpdates = true;
  expect(applied(pane.typeEnd(1, "iqx"))).toBe(true);
  await ipad.drafts.journal.settled();
  await tab.typeEnd(1, "wqy");
  await w.waitStored(pageId, ["wqy"]);
  // The iPad receives the browser's node while its own is not sent yet.
  await ipad.poll();
  expect(ipadDoc().clientID).toBe(ipadClient);
  expect(textNodes(ipadDoc())).toBe(2);
  expect(pane.text()[1]).toBe(browserSecond ? "iqxwqy" : "wqyiqx");
  w.network.holdUpdates = false;
  return { w, ipad, pageId, pane, tab, ipadDoc };
}

// Known fault (a), README "Not yet supported", "Paragraphs with two text nodes": the iPad's typing is acknowledged by
// the server and then shows nowhere. Smallest sequence:
//   1. An empty paragraph is on the server, in the browser and on the iPad.
//   2. The iPad types x and the browser types y into it at the same time; the browser's client ID is the larger, so
//      once both have synced the paragraph holds two text nodes, x then y, the second one the browser's.
//   3. The iPad receives y, then sends x. The browser draws x and y-tiptap's `mergeNextYText` moves y into the
//      iPad's node and deletes its own (it created the second node).
//   4. Before its next probe, the iPad types z at the end of the paragraph. The model (`replace` in
//      packages/document-model/src/edits.ts) puts it into the last text node, the browser's, now deleted on the
//      server: z is inside a deleted node on every side, and it is not recovery text because the server
//      acknowledged it. The model never joins adjacent text nodes, so the window lasts until the iPad's next probe.
it.fails(
  "keeps what the iPad types into a text node the browser has just merged away",
  knownFault(async () => {
    const { w, ipad, pageId, pane, tab } = await arrange(async () => {
      const context = await twoTextNodes(true);
      const { w, ipad, pageId, ipadDoc } = context;
      await ipad.sendHeld();
      // The browser receives the iPad's node, repairs the paragraph, and the server has the repair; the iPad does not.
      await waitUntil(() => textNodes(w.serverDoc(pageId)) === 1 && w.serverText(pageId).includes("iqxwqy"), {
        what: "the browser's repair of the two-node paragraph to reach the server",
      });
      expect(textNodes(ipadDoc())).toBe(2);
      return context;
    });
    expect(applied(pane.typeEnd(1, "izafter"))).toBe(true);
    await ipad.flush();
    await w.converge(pageId, ipad, tab);
    const texts = await w.observe(pageId, ipad, pane, tab);
    expectOnceInOrder(texts, [["iqx", "wqy", "izafter"]]);
    expect(texts.browser).toBe(texts.server);
    expect(texts.ipadModel).toBe(texts.server);
    expect(w.web.errors).toEqual([]);
  }),
);

// Known fault (a), second form: the README's smallest sequence for paragraphs with two text nodes, with the browser as
// the other device. The README expects the browser's typing to be lost; with the real browser the iPad's text is
// duplicated instead. Smallest sequence:
//   1-2. As above, but the iPad's client ID is the larger: the second node is the iPad's, and no device repairs it.
//   3. The iPad presses Return between the two nodes and does not send yet; the browser types w at the end. The
//      browser's typing rewrites the paragraph: it copies the iPad's x into its own node and deletes the iPad's.
//   4. The iPad's split (`split` and `truncate` in packages/document-model/src/edits.ts) deletes the whole second
//      node and writes a copy of x into the new paragraph. Both copies survive: x shows twice on every side.
it.fails(
  "keeps what the browser types at the end of a two-node paragraph while the iPad splits it",
  knownFault(async () => {
    const { w, ipad, pageId, pane, tab } = await arrange(async () => {
      const context = await twoTextNodes(false);
      const { w, ipad, pageId, pane, tab, ipadDoc } = context;
      await ipad.sendHeld();
      await w.waitStored(pageId, ["iqx"]);
      // Only the creator of the second node repairs, so the paragraph keeps both on every side.
      await ipad.poll();
      expect(textNodes(w.serverDoc(pageId))).toBe(2);
      expect(textNodes(ipadDoc())).toBe(2);
      w.network.holdUpdates = true;
      expect(applied(pane.splitAt("wqy"))).toBe(true);
      await ipad.drafts.journal.settled();
      await tab.typeEnd(1, "wqwend");
      await w.waitStored(pageId, ["wqwend"]);
      w.network.holdUpdates = false;
      return context;
    });
    await ipad.sendHeld();
    await w.converge(pageId, ipad, tab);
    const texts = await w.observe(pageId, ipad, pane, tab);
    expectOnceInOrder(texts, [["wqy", "iqx", "wqwend"]]);
    expect(texts.browser).toBe(texts.server);
    expect(texts.ipadModel).toBe(texts.server);
    expect(w.web.errors).toEqual([]);
  }),
);

/**
 * The server loses browser typing the iPad showed: the stored body goes back to a copy without it, and a later edit
 * in another browser moves the page on. The iPad's open session notices and journals what the server lost, but the
 * row cannot be sent yet; the pane closes and the iPad signs in again.
 */
async function lostThenSignedInAgain() {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Loss start")], ipad);
  let pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  const backup = Buffer.from(w.contentState(pageId));
  await tab.typeAt("start", " wlostword");
  await w.waitStored(pageId, ["wlostword"]);
  await ipad.poll();
  expect(pane.text()).toEqual(["Loss start wlostword"]);
  await tab.close();
  await waitUntil(() => w.roomDoc(pageId) === undefined, { what: "the room to close" });
  w.rollback(pageId, backup);
  // Another browser profile (the first one's IndexedDB still holds the lost typing) edits on what the server has.
  const other = await w.freshWeb();
  const second = await other.open(pageId);
  await second.typeAt("start", " wnextword");
  await w.waitStored(pageId, ["wnextword"]);
  expect(count(w.storedText(pageId), "wlostword")).toBe(0);

  w.network.holdUpdates = true;
  await ipad.poll();
  const lost = (await ipad.rows(pageId)).filter((row) => row.acknowledged === 0);
  expect(lost.map(({ typed, server }) => [typed, server])).toEqual([["", 1]]);
  pane.close();
  await ipad.settle();
  const earlier = (await ipad.replica.readSnapshot(readCatalogState)).session;
  await w.signInAgain();
  expect(await ipad.engine.resumeExpiredSession(earlier)).toMatchObject({ phase: "idle" });
  expect((await ipad.replica.readSnapshot(readCatalogState)).session).not.toBe(earlier);
  w.network.holdUpdates = false;
  await w.advance(61_000);
  await ipad.reconnected();
  return { w, ipad, pageId, other, second };
}

it("after signing in again with the editor closed, keeps the text the server lost and sends it once when the page opens", async () => {
  const { w, ipad, pageId, other, second } = await lostThenSignedInAgain();
  // Nothing lost: the iPad's own copy (body and rows) holds the text while the editor is closed. (A byte search of the
  // replica is no proof either way: the browser's keystrokes can reach the iPad as separate Yjs items.)
  const copy = await ipad.stored(pageId);
  expect(count(plainText(copy.getXmlFragment("default")), "wlostword")).toBe(1);
  copy.destroy();
  const pane = ipad.open(pageId);
  await ipad.settle();
  await ipad.poll();
  await ipad.flush();
  await w.converge(pageId, ipad, second);
  const texts = await w.observe(pageId, ipad, pane, second);
  expectOnceInOrder(texts, [
    ["Loss start", "wnextword"],
    ["Loss start", "wlostword"],
  ]);
  expect(texts.browser).toBe(texts.server);
  expect(texts.ipadModel).toBe(texts.server);
  expect(other.errors).toEqual([]);
});

// Known fault (b), README "Known differences from the web": nothing is lost, but the server lacks the text until the
// page is next opened in the editor. Smallest sequence: the server loses browser typing the iPad showed; the open
// session journals a row that restores it (server state, no typed text) and cannot send it yet; the pane closes; the
// iPad signs in again. Restore reconciliation (`reconcile` in apps/mobile/src/document/edit/send.ts, with
// `knownServerState` in access.ts) finds the row contained in the iPad's own copy, which holds the remote row that
// brought the text, and deletes it; with no editing session nothing journals it again.
it.fails(
  "after signing in again with the editor closed, sends the text the server lost without waiting for the editor",
  knownFault(async () => {
    const { w, pageId } = await arrange(lostThenSignedInAgain);
    expect(count(w.storedText(pageId), "wlostword")).toBe(1);
  }),
);
