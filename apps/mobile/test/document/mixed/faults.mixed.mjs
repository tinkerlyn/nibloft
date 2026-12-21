import { expect, it } from "vitest";
import { readCatalogState } from "../../../src/sync/catalog";
import { expectOnceInOrder, pinnedFault } from "./expect.mjs";
import { mixedWorld, paragraph } from "./harness.mjs";
import { anchoredText, count, plainText } from "./model.mjs";
import { waitUntil } from "./wait.mjs";

const applied = (acks) => acks.every(({ status }) => status === "applied");
/** The number of text nodes the paragraph at `index` holds in a Yjs document. */
const textNodes = (doc, index = 1) => doc.getXmlFragment("default").get(index).toArray().length;
/** How often `token` shows on each observed side. */
const counts = (texts, token) => Object.fromEntries(Object.entries(texts).map(([side, text]) => [side, count(text, token)]));
const onEverySide = (n) => ({ server: n, stored: n, browser: n, page: n, ipadModel: n, ipadDisplay: n, replica: n });
/** The text of each top-level block, empty paragraphs included (`plainText` of a whole body leaves them out). */
const blockTexts = (doc) =>
  doc
    .getXmlFragment("default")
    .toArray()
    .map((block) => plainText(block));
/**
 * Every side shows the server's body: the same text everywhere, and the iPad's display the server's blocks one by one.
 * (The page's DOM also holds caret labels, so it is left out.)
 */
const agree = (texts, w, pageId) =>
  [texts.stored, texts.browser, texts.ipadModel, texts.replica].every((text) => text === texts.server) &&
  texts.ipadDisplay === blockTexts(w.serverDoc(pageId)).join("\n");

/**
 * The iPad (`ipadText`) and the browser ("wqy") type into the same empty paragraph at the same time, so that once both
 * have synced the paragraph holds two text nodes. Yjs orders concurrent inserts by client ID: the node of the larger ID comes second.
 * Until the browser's node comes where `browserSecond` asks, the browser's tab is loaded again and the iPad's pane
 * opened again, in turn: each gets a new random client ID, so neither side's ID being near an end of the range can
 * stall the choice.
 */
async function twoTextNodes(browserSecond, ipadText = "iqx") {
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
  expect(applied(pane.typeEnd(1, ipadText))).toBe(true);
  await ipad.drafts.journal.settled();
  await tab.typeEnd(1, "wqy");
  await w.waitStored(pageId, ["wqy"]);
  // The iPad receives the browser's node while its own is not sent yet.
  await ipad.poll();
  expect(ipadDoc().clientID).toBe(ipadClient);
  expect(textNodes(ipadDoc())).toBe(2);
  expect(pane.text()[1]).toBe(browserSecond ? `${ipadText}wqy` : `wqy${ipadText}`);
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
// Correct: z shows once on every side, after x and y.
it.fails(
  "two text nodes: keeps what the iPad types into a text node the browser has just merged away",
  pinnedFault({ what: "the iPad's typing into the merged-away node shows nowhere", correct: onEverySide(1), observed: onEverySide(0) }, async (check) => {
    const { w, ipad, pageId, pane, tab, ipadDoc } = await twoTextNodes(true);
    await ipad.sendHeld();
    // The browser receives the iPad's node, repairs the paragraph, and the server has the repair; the iPad does not.
    await waitUntil(() => textNodes(w.serverDoc(pageId)) === 1 && w.serverText(pageId).includes("iqxwqy"), {
      what: "the browser's repair of the two-node paragraph to reach the server",
    });
    expect(textNodes(ipadDoc())).toBe(2);
    expect(applied(pane.typeEnd(1, "izafter"))).toBe(true);
    await ipad.flush();
    await w.converge(pageId, ipad, tab);
    expect(w.web.errors).toEqual([]);
    check(counts(await w.observe(pageId, ipad, pane, tab), "izafter"));
  }),
);

/**
 * Known fault (a), second form, with Enter on the iPad: the paragraph holds the browser's node "wqy" and then the
 * iPad's node "iqxk" (the iPad's client ID is the larger, so no device repairs it). The iPad presses Return at
 * `caretAfter` and does not send yet; the browser types "wend" at the end. Resolves to what the server shows then:
 * whether every side agrees, how often each piece of text shows, and how many blocks the body has.
 */
async function enterInTwoNodes(caretAfter) {
  const { w, ipad, pageId, pane, tab, ipadDoc } = await twoTextNodes(false, "iqxk");
  await ipad.sendHeld();
  await w.waitStored(pageId, ["iqxk"]);
  // Only the creator of the second node repairs, so the paragraph keeps both on every side.
  await ipad.poll();
  expect(textNodes(w.serverDoc(pageId))).toBe(2);
  expect(textNodes(ipadDoc())).toBe(2);
  w.network.holdUpdates = true;
  expect(applied(pane.splitAt(caretAfter))).toBe(true);
  await ipad.drafts.journal.settled();
  await tab.typeEnd(1, "wend");
  await w.waitStored(pageId, ["wend"]);
  w.network.holdUpdates = false;
  await ipad.sendHeld();
  await w.converge(pageId, ipad, tab);
  expect(w.web.errors).toEqual([]);
  const texts = await w.observe(pageId, ipad, pane, tab);
  return {
    agree: agree(texts, w, pageId),
    counts: Object.fromEntries(["wqy", "iq", "xk", "wend"].map((token) => [token, count(texts.server, token)])),
    blocks: blockTexts(w.serverDoc(pageId)).length,
  };
}
// Correct, wherever the caret is: every side shows the same body, each piece of text once, and one block more than
// before (the four of "Merge before", the split paragraph's two parts and "Merge after"). Where "wend" ends up, in the
// first part or the second, is not asserted: it was typed at the end of the paragraph while the iPad split it.
const keptOnce = { agree: true, counts: { wqy: 1, iq: 1, xk: 1, wend: 1 }, blocks: 4 };

// Known fault (a), duplicated text. The README's smallest sequence expects the browser's typing to be lost; with the
// real browser the iPad's text is duplicated instead, and with Enter anywhere inside the iPad's node, not only between
// the nodes:
//   - The browser's typing rewrites the paragraph: it copies the iPad's "iqxk" into its own node and deletes the
//     iPad's node.
//   - The iPad's split (`split` and `truncate` in packages/document-model/src/edits.ts) deletes the part of the iPad's
//     node after the caret and writes a copy of it into the new paragraph.
//   - Both copies survive: between the nodes, "iqxk" shows twice; inside the iPad's node, what follows the caret
//     ("xk") shows twice. Enter at the end of the paragraph copies nothing and is safe (the next scenario).
for (const [where, caretAfter, observed] of [
  ["between the two text nodes", "wqy", { iq: 2, xk: 2 }],
  ["inside the iPad's text node", "wqyiq", { iq: 1, xk: 2 }],
]) {
  it.fails(
    `two text nodes: Enter on the iPad ${where} while the browser types at the end keeps each character once`,
    pinnedFault(
      {
        what: `Enter ${where} duplicates the iPad's text after the caret`,
        correct: keptOnce,
        observed: { ...keptOnce, counts: { ...keptOnce.counts, ...observed } },
      },
      async (check) => check(await enterInTwoNodes(caretAfter)),
    ),
  );
}
it("two text nodes: Enter on the iPad at the end of the paragraph while the browser types at the end keeps each character once", async () => {
  expect(await enterInTwoNodes("wqyiqxk")).toEqual(keptOnce);
});

/** A page of two paragraphs, "Alpha line" and "Beta line", open on the iPad and in the browser. */
async function twoLines(ipadToo = true) {
  const w = await mixedWorld();
  const ipad = ipadToo ? await w.device() : undefined;
  const pageId = await w.page([paragraph("Alpha line"), paragraph("Beta line")], ipad);
  const pane = ipad?.open(pageId);
  if (ipad) await ipad.settle();
  const tab = await w.web.open(pageId);
  return { w, ipad, pageId, pane, tab };
}
// Correct for a join: text typed at the same moment at the end of the second paragraph ends up in the joined
// paragraph, once, where it was typed, on every side.
const joined = { agree: true, blocks: ["Alpha lineBeta line wjoinlost"] };
const joinLost = { agree: true, blocks: ["Alpha lineBeta line"] };

// Known fault: a join loses what another device typed into the joined paragraph meanwhile. Backspace at the start of
// "Beta line" on the iPad (`joinBackward` in packages/document-model/src/edits.ts) deletes the second paragraph and
// writes a copy of its text into the first; the browser's " wjoinlost", typed at the end of the second paragraph and
// stored by the server, is inside the deleted paragraph and shows nowhere. Yjs has no move: the web's own join
// (y-tiptap's diff of the two paragraphs) does the same, as the control between two browsers shows.
it.fails(
  "Backspace-join on the iPad, online within one probe, keeps what the browser typed at the end of the joined paragraph",
  pinnedFault({ what: "the iPad's join loses the browser's saved typing", correct: joined, observed: joinLost }, async (check) => {
    const { w, ipad, pageId, pane, tab } = await twoLines();
    w.network.holdUpdates = true;
    expect(applied(pane.joinBackward("Beta"))).toBe(true);
    await ipad.drafts.journal.settled();
    await tab.typeEnd(1, " wjoinlost");
    await w.waitStored(pageId, ["wjoinlost"]);
    w.network.holdUpdates = false;
    await ipad.sendHeld();
    await w.converge(pageId, ipad, tab);
    expect(w.web.errors).toEqual([]);
    check({ agree: agree(await w.observe(pageId, ipad, pane, tab), w, pageId), blocks: blockTexts(w.serverDoc(pageId)) });
  }),
);
it.fails(
  "Backspace-join on the iPad after three hours offline keeps what the browser typed at the end of the joined paragraph",
  pinnedFault({ what: "the iPad's offline join loses the browser's saved typing", correct: joined, observed: joinLost }, async (check) => {
    const { w, ipad, pageId, pane, tab } = await twoLines();
    w.network.online = false;
    expect(applied(pane.joinBackward("Beta"))).toBe(true);
    await ipad.drafts.journal.settled();
    await tab.typeEnd(1, " wjoinlost");
    await w.waitStored(pageId, ["wjoinlost"]);
    await w.advance(3 * 60 * 60_000);
    await ipad.settle();
    w.network.online = true;
    await ipad.reconnected();
    await ipad.poll();
    await w.converge(pageId, ipad, tab);
    expect(w.web.errors).toEqual([]);
    check({ agree: agree(await w.observe(pageId, ipad, pane, tab), w, pageId), blocks: blockTexts(w.serverDoc(pageId)) });
  }),
);
/** Disconnects or connects the browser's collaboration provider, as a lost and returning network would. */
const provider = (tab, method) =>
  tab.page.evaluate((name) => {
    const editor = document.querySelector(".ProseMirror").editor;
    editor.extensionManager.extensions.find((extension) => extension.name === "collaborationCaret").options.provider[name]();
  }, method);
it.fails(
  "Backspace-join in one browser keeps what another browser typed at the end of the joined paragraph (the web alone, control)",
  pinnedFault({ what: "the web's join loses the other browser's typing", correct: joined, observed: joinLost }, async (check) => {
    const { w, pageId, tab } = await twoLines(false);
    const other = await (await w.freshWeb()).open(pageId);
    await provider(other, "disconnect");
    await other.typeEnd(1, " wjoinlost");
    await tab.caret("Beta", true);
    await tab.press("Backspace");
    await waitUntil(() => w.serverText(pageId).includes("Alpha lineBeta line"), { what: "the join to reach the room" });
    await provider(other, "connect");
    await other.ready();
    await tab.ready();
    await waitUntil(async () => (await tab.plain()) === (await other.plain()) && (await tab.plain()) === w.serverText(pageId), {
      what: "the browsers and the room to agree",
    });
    await waitUntil(() => w.storedText(pageId) === w.serverText(pageId), { what: "the room's body to be stored" });
    expect(w.web.errors).toEqual([]);
    check({ agree: true, blocks: blockTexts(w.serverDoc(pageId)) });
  }),
);

// Known fault: Enter before a commented passage orphans the comment. The comment's anchor is a pair of Yjs relative
// positions inside the paragraph's text node. Enter on the iPad (`split` in packages/document-model/src/edits.ts)
// deletes the text after the caret and writes a copy into a new paragraph, so the anchor resolves to deleted items:
// the thread's passage is gone and the browser highlights nothing. The web's own Enter (y-tiptap) does the same, and
// the web does not move the anchor either. Correct: the anchor still resolves to "quick brown fox", in the second
// paragraph, and the browser highlights it.
const passage = "Before quick brown fox jumps over";
const threadsOf = async (w, pageId) => JSON.parse((await w.owner.get(`/api/pages/${pageId}/comments`)).body).threads;
it.fails(
  "Enter on the iPad before a commented passage keeps the comment anchored",
  pinnedFault({ what: "the iPad's Enter orphans the comment", correct: "quick brown fox", observed: null }, async (check) => {
    const w = await mixedWorld();
    const ipad = await w.device();
    const pageId = await w.page([paragraph(passage)], ipad);
    const pane = ipad.open(pageId);
    await ipad.settle();
    const tab = await w.web.open(pageId);
    await tab.comment("quick", "fox", "iPad passage");
    const [thread] = await threadsOf(w, pageId);
    expect(anchoredText(w.serverDoc(pageId), thread.anchor)).toBe("quick brown fox");
    expect(applied(pane.splitAt("Before"))).toBe(true);
    await ipad.flush();
    await w.converge(pageId, ipad, tab);
    expect(pane.text()).toEqual(["Before", " quick brown fox jumps over"]);
    const [after] = await threadsOf(w, pageId);
    check(anchoredText(w.serverDoc(pageId), after.anchor));
  }),
);
it.fails(
  "Enter in the browser before a commented passage keeps the comment anchored (the web alone, control)",
  pinnedFault({ what: "the web's Enter orphans the comment", correct: "quick brown fox", observed: null }, async (check) => {
    const w = await mixedWorld();
    const pageId = await w.page([paragraph(passage)]);
    const tab = await w.web.open(pageId);
    await tab.comment("quick", "fox", "Web passage");
    const [thread] = await threadsOf(w, pageId);
    expect(anchoredText(w.serverDoc(pageId), thread.anchor)).toBe("quick brown fox");
    await tab.caret("Before", false);
    await tab.press("Enter");
    await tab.ready();
    await waitUntil(() => w.serverText(pageId) === "Before\n quick brown fox jumps over\n", { what: "the web's Enter to reach the room" });
    expect(w.web.errors).toEqual([]);
    const [after] = await threadsOf(w, pageId);
    check(anchoredText(w.serverDoc(pageId), after.anchor));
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
  pinnedFault({ what: "the server lacks the lost text until the editor opens", correct: 1, observed: 0 }, async (check) => {
    const { w, pageId } = await lostThenSignedInAgain();
    check(count(w.storedText(pageId), "wlostword"));
  }),
);

// Known fault: the session sends what the server lost a second time, under a second ID. Smallest sequence:
//   1. The browser types " wlostword"; the server stores it and the iPad pulls it.
//   2. The iPad types " ityped" after it while its sends fail: the row is dispatched and kept for retry.
//   3. The server loses the browser's text (the stored body goes back to a copy without it), and another browser
//      moves the page on.
//   4. The iPad's next probe journals what the server lost as a row of server state, behind the dispatched row.
//   5. Sends resume. The dispatched row is refused with `document_dependencies_missing` (it extends the lost text);
//      the session's repair (`repair` in apps/mobile/src/document/edit/session.ts, used by `dependencies` in send.ts)
//      computes the same difference from the body and the acknowledged rows only, so it misses the journaled row and
//      prepends a new row holding the same bytes. All three are accepted: the server applies the lost text twice,
//      which Yjs absorbs, and keeps two receipts of identical bytes.
// Correct: no bytes accepted twice. (The text itself shows once either way.)
it.fails(
  "after the server lost text the iPad then typed into, sends the lost text once, not again under a second ID",
  pinnedFault({ what: "the lost text is accepted twice, under two IDs", correct: 0, observed: 1 }, async (check) => {
    const w = await mixedWorld();
    const ipad = await w.device();
    const pageId = await w.page([paragraph("Loss start")], ipad);
    const pane = ipad.open(pageId);
    await ipad.settle();
    const tab = await w.web.open(pageId);
    const backup = Buffer.from(w.contentState(pageId));
    await tab.typeAt("start", " wlostword");
    await w.waitStored(pageId, ["wlostword"]);
    await ipad.poll();
    expect(pane.text()).toEqual(["Loss start wlostword"]);
    // Every send is lost before it reaches the server.
    w.network.onUpdate = () => "lose";
    expect(applied(pane.typeAt("wlostword", " ityped"))).toBe(true);
    await ipad.settle();
    await w.advance(2_000);
    await ipad.settle();
    const [typed] = (await ipad.rows(pageId)).filter((row) => row.origin === "local");
    expect(typed).toMatchObject({ acknowledged: 0, dispatched: 1, typed: " ityped" });
    await tab.close();
    await waitUntil(() => w.roomDoc(pageId) === undefined, { what: "the room to close" });
    w.rollback(pageId, backup);
    const second = await (await w.freshWeb()).open(pageId);
    await second.typeAt("start", " wnextword");
    await w.waitStored(pageId, ["wnextword"]);
    await ipad.poll();
    const pending = (await ipad.rows(pageId)).filter((row) => row.origin === "local" && row.acknowledged === 0);
    expect(pending.map(({ dispatched, typed, server }) => ({ dispatched, typed, server }))).toEqual([
      { dispatched: 1, typed: " ityped", server: 0 },
      { dispatched: 0, typed: "", server: 1 },
    ]);
    w.network.onUpdate = undefined;
    await w.advance(61_000);
    await ipad.reconnected();
    await ipad.flush();
    await w.converge(pageId, ipad, second);
    for (const token of ["wlostword", "ityped", "wnextword"]) expect(count(w.storedText(pageId), token)).toBe(1);
    const hashes = w.receipts().map(({ hash }) => hash);
    check(hashes.length - new Set(hashes).size);
  }),
);
