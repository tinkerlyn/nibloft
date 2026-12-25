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

// Typing into a text node the browser merged away (once a known fault; the README, "Edits that move text"):
//   1. An empty paragraph is on the server, in the browser and on the iPad.
//   2. The iPad types x and the browser types y into it at the same time; the browser's client ID is the larger, so
//      once both have synced the paragraph holds two text nodes, x then y, the second one the browser's.
//   3. The iPad receives y, then sends x. The browser draws x and y-tiptap's `mergeNextYText` moves y into the
//      iPad's node and deletes its own (it created the second node).
//   4. Before its next probe, the iPad types z at the end of the paragraph, into the last text node: the browser's,
//      deleted on the server. Before it sends typing into a text node that follows another, the iPad reads the server:
//      it sees the merge, and its typing follows the browser's copy of the node.
// z shows once on every side, after x and y.
it("two text nodes: keeps what the iPad types into a text node the browser has just merged away, once, after x and y", async () => {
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
  const texts = await w.observe(pageId, ipad, pane, tab);
  expect(counts(texts, "izafter")).toEqual(onEverySide(1));
  expect(texts.server).toContain("iqxwqyizafter");
});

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

// Enter while the browser rewrites the paragraph (once a known fault that duplicated text; the README, "Edits that move
// text"). The browser's typing copies the iPad's "iqxk" into its own node and deletes the iPad's node, while the
// iPad's split moves part of the paragraph into a new one:
//   - Between the nodes, the split moves the shorter half ("wqy") and leaves the iPad's node in place: the browser's
//     rewrite lands in the second paragraph and nothing is copied twice.
//   - Inside the iPad's node, the split moves "xk", which the browser copied too: the iPad's read before its send
//     sees the rewrite, and its copy of text the server deleted is settled away.
//   - At the end of the paragraph, the split copies nothing.
for (const [where, caretAfter] of [
  ["between the two text nodes", "wqy"],
  ["inside the iPad's text node", "wqyiq"],
  ["at the end of the paragraph", "wqyiqxk"],
]) {
  it(`two text nodes: Enter on the iPad ${where} while the browser types at the end keeps each character once`, async () => {
    expect(await enterInTwoNodes(caretAfter)).toEqual(keptOnce);
  });
}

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

// A join while another device types into the joined paragraph (once a known fault; the README, "Edits that move
// text"). Backspace at the start of "Beta line" on the iPad deletes the second paragraph and writes a copy of its text
// into the first; Yjs has no move, so the browser's " wjoinlost", typed at the end of the second paragraph and stored
// by the server, lands in the deleted paragraph. Before the iPad sends its join it reads the server, finds that typing
// in the paragraph it moved, and copies it after its copy of "Beta line". The web's own join (y-tiptap's diff of the
// two paragraphs) still loses it, as the control between two browsers shows.
it("Backspace-join on the iPad, online within one probe, keeps what the browser typed at the end of the joined paragraph", async () => {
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
  expect({ agree: agree(await w.observe(pageId, ipad, pane, tab), w, pageId), blocks: blockTexts(w.serverDoc(pageId)) }).toEqual(joined);
});
it("Backspace-join on the iPad after three hours offline keeps what the browser typed at the end of the joined paragraph", async () => {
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
  expect({ agree: agree(await w.observe(pageId, ipad, pane, tab), w, pageId), blocks: blockTexts(w.serverDoc(pageId)) }).toEqual(joined);
});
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
    // Every side of the web alone shows the server's body: both browsers and the stored copy.
    const sides = { first: await tab.plain(), other: await other.plain(), stored: w.storedText(pageId), server: w.serverText(pageId) };
    check({ agree: [sides.first, sides.other, sides.stored].every((text) => text === sides.server), blocks: blockTexts(w.serverDoc(pageId)) });
  }),
);

// The browser's structural edits against typing the iPad has committed (a confirmed edit) and not yet sent. The iPad's
// sender runs 2 s after typing and its session reads the server every 10 s, so the browser's edit can reach the server
// either between the iPad's last read and its send ("sends before its next read") or before a read that comes first
// ("reads first"). Before its send, the sender reads only for the iPad's own moves, not for typing.
//
// Each case ends with one observation: whether every side shows the server's body, how often the typing shows on each
// side, the server's blocks, and the recovery text. `correct` is the behaviour the bar asks for: the typing kept, once,
// where it was typed when that place still exists, otherwise offered as recovery text. `today` is what the product
// does now; null makes the case a plain test.
//
// The iPad sends strict Document updates, as `sync/native.ts` wires it against a server that advertises them (the
// README, "Strict updates"): the server refuses an update that would hide text it does not name, and the iPad reads,
// lets the tracker follow its typing into the paragraph the browser joined it into, and turns what nothing can place
// into recovery text. The join and both deletions pass so, in either order. The Enter cases hide nothing, so strict
// updates leave them as they are.
async function browserMovesUnsent({ content, typeAfter, token, webEdit }, { readFirst }) {
  const w = await mixedWorld();
  const ipad = await w.device(undefined, { strict: true });
  const pageId = await w.page(content, ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  w.network.holdUpdates = true;
  expect(applied(pane.typeAt(typeAfter, token))).toBe(true);
  await ipad.drafts.journal.settled();
  // Committed and not sent: one unsent row holds the typing.
  expect((await ipad.rows(pageId)).filter((row) => row.origin === "local" && row.acknowledged === 0).map(({ typed }) => typed)).toEqual([token]);
  await webEdit(tab);
  await tab.ready();
  await waitUntil(() => w.storedText(pageId) === w.serverText(pageId), { what: "the browser's edit to be stored" });
  // A read before the send: the poll runs while update requests still fail before they leave.
  if (readFirst) await ipad.poll();
  w.network.holdUpdates = false;
  await ipad.sendHeld();
  await w.converge(pageId, ipad, tab);
  expect(w.web.errors).toEqual([]);
  const texts = await w.observe(pageId, ipad, pane, tab);
  return {
    agree: agree(texts, w, pageId),
    counts: counts(texts, token.trim()),
    blocks: blockTexts(w.serverDoc(pageId)),
    recovered: (await ipad.recovered(pageId)) ?? null,
  };
}
const listItem = (text) => ({ type: "listItem", content: [paragraph(text)] });
const kept = (blocks, recovered = null) => ({ agree: true, counts: onEverySide(recovered ? 0 : 1), blocks, recovered });
const unsentEdits = {
  join: {
    what: "Backspace-join in the browser",
    content: [paragraph("Alpha line"), paragraph("Beta line")],
    typeAfter: "Beta line",
    token: " ilatejoin",
    webEdit: async (tab) => {
      await tab.caret("Beta", true);
      await tab.press("Backspace");
    },
  },
  enter: {
    what: "Enter in the browser",
    content: [paragraph("Gamma first second")],
    typeAfter: "second",
    token: " ilateenter",
    webEdit: async (tab) => {
      await tab.caret("Gamma", false);
      await tab.press("Enter");
    },
  },
  paragraph: {
    what: "Deletion of the paragraph in the browser",
    content: [paragraph("Keep line"), paragraph("Delete line"), paragraph("After line")],
    typeAfter: "Delete line",
    token: " ilatedelete",
    // Selects the paragraph's text and deletes it, then the empty paragraph.
    webEdit: async (tab) => {
      await tab.selectText("Delete", "line");
      await tab.press("Backspace");
      await tab.press("Backspace");
      expect(await tab.blocks()).toEqual([
        ["paragraph", "Keep line"],
        ["paragraph", "After line"],
      ]);
    },
  },
  list: {
    what: "Deletion of the list in the browser",
    content: [paragraph("Intro line"), { type: "bulletList", content: [listItem("First item"), listItem("Second item")] }, paragraph("Outro line")],
    typeAfter: "Second item",
    token: " ilatelist",
    // Selects the text of both items and deletes it: the editor removes the whole list.
    webEdit: async (tab) => {
      await tab.selectText("First", "Second item");
      await tab.press("Backspace");
      expect(await tab.blocks()).toEqual([
        ["paragraph", "Intro line"],
        ["paragraph", "Outro line"],
      ]);
    },
  },
};
const unsentCases = [
  { edit: "join", readFirst: true, correct: kept(["Alpha lineBeta line ilatejoin"]), today: null },
  { edit: "join", readFirst: false, correct: kept(["Alpha lineBeta line ilatejoin"]), today: null },
  // Shared behaviour with the web (README, "Known differences from the web"): the typing stays in the first paragraph,
  // after "Gamma", where Yjs puts it, as two browsers do to each other, in either order. A follow of the moved half was
  // built and taken out: with it, a browser that removed or joined away the new paragraph before it saw the follow hid
  // typing that this keeps. Kept pinned so the place shows if that changes.
  ...[false, true].map((readFirst) => ({
    edit: "enter",
    readFirst,
    correct: kept(["Gamma", " first second ilateenter"]),
    today: kept(["Gamma ilateenter", " first second"]),
    fault: "shared with two browsers: the typing stays where Yjs puts it, after the characters the Enter deleted",
  })),
  ...[false, true].flatMap((readFirst) => [
    {
      edit: "paragraph",
      readFirst,
      correct: kept(["Keep line", "After line"], " ilatedelete"),
      today: null,
    },
    {
      edit: "list",
      readFirst,
      correct: kept(["Intro line", "Outro line"], " ilatelist"),
      today: null,
    },
  ]),
];
for (const { edit, readFirst, correct, today, fault } of unsentCases) {
  const spec = unsentEdits[edit];
  const title = `${spec.what} keeps the iPad's committed, unsent typing (${readFirst ? "the iPad reads first" : "the iPad sends before its next read"})`;
  if (!today) {
    it(title, async () => {
      expect(await browserMovesUnsent(spec, { readFirst })).toEqual(correct);
    });
  } else {
    it.fails(
      title,
      pinnedFault({ what: `${spec.what}: ${fault}`, correct, observed: today }, async (check) => check(await browserMovesUnsent(spec, { readFirst }))),
    );
  }
}

// Enter before a commented passage (once a known fault on the iPad; the README, "Edits that move text"). The comment's
// anchor is a pair of Yjs relative positions inside the paragraph's text node. Enter moves the shorter half of the
// paragraph into a new one and leaves the longer half, with the passage and the anchor, in place: the anchor still
// resolves to "quick brown fox", in the second paragraph. The web's own Enter (y-tiptap) moves the text after the caret,
// and the web does not move the anchor either, as the control shows. Enter after most of a paragraph still moves the
// rest and orphans an anchor in it (the README, "What remains").
const passage = "Before quick brown fox jumps over";
const threadsOf = async (w, pageId) => JSON.parse((await w.owner.get(`/api/pages/${pageId}/comments`)).body).threads;
it("Enter on the iPad before a commented passage keeps the comment anchored", async () => {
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
  expect(anchoredText(w.serverDoc(pageId), after.anchor)).toBe("quick brown fox");
});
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
  // Without live rooms (MIXED_LIVE): the server can only lose text of a page whose room is closed, and the iPad's would keep it open.
  const ipad = await w.device(undefined, { live: false });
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

it("after signing in again with the editor closed, keeps the text the server lost and sends it once; the page shows it once when it opens", async () => {
  const { w, ipad, pageId, other, second } = await lostThenSignedInAgain();
  // Nothing lost while the editor is closed. A new sign-in takes the stored copy of a page from the iPad and keeps only
  // what was never sent (README, "Access lost, edits locked"): the row that restores the text, which the server has by now, once.
  expect(count(w.storedText(pageId), "wlostword")).toBe(1);
  expect(w.sentRows()).toHaveLength(1);
  expect(w.receipts()).toHaveLength(1);
  expect((await ipad.rows(pageId)).filter((row) => row.origin === "local" && row.acknowledged === 0)).toEqual([]);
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
  expect(w.sentRows()).toHaveLength(1);
  expect(other.errors).toEqual([]);
});

// The open session journaled a row that restores the text (server state, no typed text) before the pane closed. The
// iPad's own copy holds the remote row that brought the text, so that copy cannot show that the server has it again:
// restore reconciliation (`reconcile` in apps/mobile/src/document/edit/send.ts) signs the row in again and sends it.
it("after signing in again with the editor closed, sends the text the server lost without waiting for the editor", async () => {
  const { w, pageId } = await lostThenSignedInAgain();
  expect(count(w.storedText(pageId), "wlostword")).toBe(1);
});

// The server loses text the iPad typed into while its sends failed:
//   1. The browser types " wlostword"; the server stores it and the iPad pulls it.
//   2. The iPad types " ityped" after it while its sends fail: the row is dispatched and kept for retry.
//   3. The server loses the browser's text (the stored body goes back to a copy without it), and another browser
//      moves the page on.
//   4. The iPad's next probe journals what the server lost as a row of server state, behind the dispatched row.
//   5. Sends resume. The dispatched row is refused with `document_dependencies_missing` (it extends the lost text).
//      The session's repair (`repair` in apps/mobile/src/document/edit/session.ts, used by `dependencies` in send.ts)
//      holds the same text, from the iPad's remote row, and the journaled row is deleted in the write that puts the
//      repair first (`serverStateFirst` in access.ts). Before that, all three were accepted: the server applied the
//      lost text twice, which Yjs absorbs, and kept two receipts of identical bytes.
// No bytes are accepted twice, and the text shows once.
it("after the server lost text the iPad then typed into, sends the lost text once, not again under a second ID", async () => {
  const w = await mixedWorld();
  // Without live rooms (MIXED_LIVE): the server can only lose text of a page whose room is closed, and the iPad's would keep it open.
  const ipad = await w.device(undefined, { live: false });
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
  expect(hashes.length - new Set(hashes).size).toBe(0);
});

// The first time a browser is refused a page or a database, the web app takes it for access that ended and mounts
// itself again, whatever was refused. On a slow connection the answer about an embedded database comes when the person
// is already typing: the editor they typed in is gone, and the new one does not have the focus. The answer is held here
// until the first word is typed, and the second word is typed once the block says that it has no database to show. The
// pin waits for the fix of issue 138: then it goes, and `check` becomes an ordinary assertion of `correct`.
it.fails(
  'FAULT: the web app alone, a page that embeds a database the reader cannot load: typing goes on when the refusal arrives (README, Known faults: "A page embeds a database the reader cannot load ...")',
  pinnedFault(
    {
      what: "the web app mounts itself again when an embedded database is refused, and typing goes nowhere (waits for the fix of issue 138)",
      correct: ["Start one two", "", "End"],
      observed: ["Start one", "", "End"],
    },
    async (check) => {
      const w = await mixedWorld();
      const database = await w.database("Birds");
      const pageId = await w.page([paragraph("Start"), { type: "databaseBlock", attrs: { pageId: database } }, paragraph("End")]);
      expect((await w.owner.delete(`/api/pages/${database}`)).statusCode).toBe(200);
      const refusal = Promise.withResolvers();
      await w.web.context.route(`**/api/databases/${database}*`, async (route) => {
        await refusal.promise;
        await route.continue();
      });
      const tab = await w.web.open(pageId);
      await tab.typeAt("Start", " one");
      await tab.ready();
      refusal.resolve();
      await tab.page.locator(".ProseMirror .database-block", { hasText: "Database not found or not shared." }).waitFor();
      await tab.ready();
      await tab.page.keyboard.type(" two");
      await tab.ready();
      expect(w.web.errors).toEqual([]);
      check((await tab.blocks()).map(([, text]) => text));
    },
  ),
);
