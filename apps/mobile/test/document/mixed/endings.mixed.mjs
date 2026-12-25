import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { mixedWorld, paragraph, PROBE_INTERVAL } from "./harness.mjs";
import { expectLocked, expectSentOnce, unsent } from "./locked.mjs";
import { count } from "./model.mjs";
import { fileTokens, keptAnywhere, walTokens } from "./scan.mjs";

/**
 * Every way access to a page ends while the iPad has it open with unsent typing, and what is left afterwards: in the
 * replica's tables, its files and its write-ahead log (decoded and raw), in what the pane shows, in what reaches the
 * pane after the end, and in what the editing still answers from memory (a card's block for the card sheet).
 */

const applied = (acks) => acks.every(({ status }) => status === "applied");
/** The owner's text, a card's text, the browser's typing and the iPad's own sent edit: all server data. */
const FOREIGN = ["qzxownertoken", "qzxcardtoken", "wbrowsertoken", "iackedtoken"];
/** The iPad's typing that never reached the server. */
const OWN = ["iunsentone"];
const TOKENS = [...FOREIGN, ...OWN];
const tabs = { type: "tabsBlock", content: [{ type: "tabsPanel", attrs: { title: "Tab", id: "tab-1" }, content: [paragraph("Card qzxcardtoken words")] }] };
const tokensIn = (value) => TOKENS.filter((token) => count(JSON.stringify(value) ?? "", token));

/**
 * An open pane on a page holding the owner's text, a card, the browser's typing (remote rows), the iPad's sent edit
 * (acknowledged rows) and the iPad's unsent typing; each token is shown findable first, so "gone" means something.
 */
async function openWithUnsent() {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Owner wrote qzxownertoken here"), tabs, paragraph("Tail line")], ipad);
  const pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  await tab.typeAt("here", " wbrowsertoken");
  await w.waitStored(pageId, ["wbrowsertoken"]);
  await ipad.poll();
  expect(applied(pane.typeAt("Owner", " iackedtoken"))).toBe(true);
  await ipad.flush();
  await ipad.poll();
  expect(applied(pane.typeAt("Tail", " iunsentone"))).toBe(true);
  await ipad.drafts.journal.settled();
  const card = pane.blocks().find((block) => block.kind === "card");
  expect(tokensIn(ipad.editing.card(pageId, card.ref)?.block)).toEqual(["qzxcardtoken"]);
  expect(tokensIn(pane.text())).toEqual(["qzxownertoken", "wbrowsertoken", "iackedtoken", "iunsentone"]);
  const found = await keptAnywhere(ipad, TOKENS);
  for (const token of TOKENS) expect(found[token], `${token} before access ends`).not.toEqual([]);
  const edits = await unsent(ipad, pageId);
  expect(edits.map(({ typed }) => typed)).toEqual([" iunsentone"]);
  // Where a view that has not drawn the end yet would still send keys.
  const target = pane.target("Owner", { before: true });
  return { w, ipad, pageId, pane, tab, card, target, edits, mark: pane.deliveries.length };
}

/** The writer's device sessions as the browser lists them, and the revoke of each (`/api/mobile/v1/sessions`). */
async function revokeDeviceSessions(w) {
  const listed = await w.writer.get("/api/mobile/v1/sessions");
  expect(listed.statusCode).toBe(200);
  const { sessions } = listed.json();
  expect(sessions).toHaveLength(1);
  expect((await w.writer.delete(`/api/mobile/v1/sessions/${sessions[0].id}`)).statusCode).toBe(204);
}

/** The person signs in again as the same account: the app asks the server, unlocks what it confirms and sends it. */
async function signInAgain({ w, ipad, pageId }) {
  await w.signInAgain();
  expect(await ipad.resumeRecovery()).toBe(true);
  // The editing ended with the account; the app's next launch opens the page.
  ipad.kill();
  const again = await w.device();
  await again.settle();
  await expectSentOnce(w, again, pageId, TOKENS);
}

/** The person agrees to erase the locked work of the deleted account: no file on the iPad holds a token afterwards. */
async function erase({ ipad }) {
  expect(await ipad.eraseLocked()).toBe(true);
  await expect(ipad.replica.read("SELECT 1")).rejects.toThrow("The replica is closed.");
  if (!existsSync(ipad.directory)) return;
  const files = fileTokens(ipad.directory, TOKENS);
  const log = walTokens(ipad.directory, TOKENS);
  for (const token of TOKENS) expect([...files[token], ...log[token]], token).toEqual([]);
}

/** Nothing was deleted on the server: the app does not offer to erase the locked work, and it stays. */
async function eraseIsRefused({ ipad, pageId, edits }) {
  expect(await ipad.eraseLocked()).toBe(false);
  await expectLocked(ipad, pageId, { edits, own: OWN, foreign: FOREIGN });
}

/**
 * Each ending: `end` ends access as the person or the server would, and runs the slot's recovery as far as it goes by
 * itself where the account ends (`finishRecovery`, as `updateAccount` in `sync/native.ts` does). The iPad's typing is
 * then locked, whatever ended the access. `then` is what the locked typing waits for.
 */
const endings = [
  {
    what: "the browser revokes the iPad's device session (401 on the next request)",
    end: async ({ w, ipad }) => {
      await revokeDeviceSessions(w);
      expect(await ipad.syncCatalog()).toEqual({ phase: "paused", reason: "session_revoked" });
      await ipad.settle();
      await ipad.finishRecovery();
    },
    then: async (world) => {
      await eraseIsRefused(world);
      await signInAgain(world);
    },
    after: "sends it once after the person signs in again",
  },
  {
    what: "the person signs out on the iPad",
    end: async ({ w, ipad }) => {
      await w.signOut();
      await ipad.settle();
      await ipad.finishRecovery();
    },
    then: async (world) => {
      await eraseIsRefused(world);
      await signInAgain(world);
    },
    after: "sends it once after the person signs in again",
  },
  {
    what: "the account is deleted in the browser",
    end: async ({ w, ipad }) => {
      expect((await w.writer.request("DELETE", "/api/auth/me", { password: "writer-password" })).statusCode).toBe(200);
      expect(await ipad.syncCatalog()).toEqual({ phase: "paused", reason: "session_revoked" });
      await ipad.settle();
      await ipad.finishRecovery();
    },
    then: erase,
    after: "keeps nothing once the person agrees to erase it",
  },
  {
    what: "the person deletes the account on the iPad",
    end: async ({ w, ipad }) => {
      const deletion = await w.pinDeletion();
      await deletion.begin(Date.now() + 60_000);
      expect((await w.writer.request("DELETE", "/api/auth/me", { password: "writer-password" })).statusCode).toBe(200);
      await deletion.end("confirmed", true);
      await ipad.settle();
      await ipad.finishRecovery();
    },
    then: erase,
    after: "keeps nothing once the person agrees to erase it",
  },
  {
    what: "the owner deletes the space",
    end: async ({ w, ipad }) => {
      expect((await w.owner.delete(`/api/workspaces/${w.workspaceId}`)).statusCode).toBe(200);
      expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
      await ipad.settle();
    },
    // The session ends while its pane stays open: the editing forgets its document all the same.
    then: async ({ ipad, pageId, edits }) => {
      expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
      await expectLocked(ipad, pageId, { edits, own: OWN, foreign: FOREIGN });
    },
    after: "keeps it locked",
  },
];

/** What is left after `ending`. */
async function endAndLook(ending) {
  const s = await openWithUnsent();
  const { w, ipad, pageId, pane, card, target, edits, mark } = s;
  await ending.end(s);

  // The pane: nothing shown, no view to type into, nothing delivered after the end that holds the page's text.
  expect(pane.text()).toEqual([]);
  expect(pane.view).toBeUndefined();
  expect(pane.states.at(-1).status).not.toBe("open");
  expect(pane.deliveries.slice(mark).filter((delivery) => tokensIn(delivery).length)).toEqual([]);
  expect(pane.typeInto(target, "x")).toEqual([expect.objectContaining({ status: "refused", reason: "read-only" })]);

  // No server text anywhere; the iPad's unsent typing as it was stored, locked.
  await expectLocked(ipad, pageId, { edits, own: OWN, foreign: FOREIGN });

  // Nothing more is asked of the server.
  const requests = w.requests.length;
  await w.advance(PROBE_INTERVAL * 3);
  await ipad.settle();
  expect(w.requests.slice(requests)).toEqual([]);

  // What the editing still answers from memory: the card sheet's reading of the card.
  expect(tokensIn(ipad.editing.card(pageId, card.ref)?.block ?? null)).toEqual([]);

  await ending.then(s);
}

for (const ending of endings) {
  it(`when ${ending.what}, keeps nothing of the page but the iPad's own unsent typing, locked, shows nothing, answers nothing from memory, and ${ending.after}`, () =>
    endAndLook(ending));
}

/** The iPad's member is made a viewer and then an editor again. */
async function viewerThenEditor() {
  const { w, ipad, pageId, tab, edits } = await openWithUnsent();
  const role = async (value) => {
    expect((await w.owner.put(`/api/workspaces/${w.workspaceId}/members`, { userId: w.writerId, role: value })).statusCode).toBe(200);
    expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
    await ipad.settle();
    await w.advance(PROBE_INTERVAL);
    await ipad.settle();
  };
  const requests = w.requests.length;
  await role("viewer");
  // Nothing is sent, and the typing waits unsent rather than becoming recovery text.
  await w.advance(PROBE_INTERVAL * 3);
  await ipad.settle();
  expect(w.requests.slice(requests).filter((entry) => entry.kind === "updates")).toEqual([]);
  expect(await unsent(ipad, pageId)).toEqual(edits);
  expect(await ipad.recovered(pageId)).toBeUndefined();

  await role("editor");
  expect(ipad.state(pageId)).toEqual({ status: "open", readOnly: null });
  await ipad.flush();
  expect(w.requests.slice(requests).filter((entry) => entry.kind === "updates" && entry.status === 200)).toHaveLength(1);
  await w.waitStored(pageId, ["iunsentone"]);
  await tab.waitFor("iunsentone");
  await tab.ready();
  expect(count(await tab.plain(), "iunsentone")).toBe(1);
  expect(count(w.storedText(pageId), "iunsentone")).toBe(1);
}

it("when the iPad's member is made a viewer, keeps the unsent typing as it is, sends nothing, and sends it once when made an editor again", () =>
  viewerThenEditor());

it("when the iPad's member is made a viewer, shows what the server has without the unsent typing, also offline and after a relaunch, and sends the typing once when made an editor again", async () => {
  const { w, ipad, pageId, tab } = await openWithUnsent();
  const role = async (device, value) => {
    expect((await w.owner.put(`/api/workspaces/${w.workspaceId}/members`, { userId: w.writerId, role: value })).statusCode).toBe(200);
    expect(await device.syncCatalog()).toEqual({ phase: "idle" });
    await device.settle();
    await w.advance(PROBE_INTERVAL);
    await device.settle();
  };
  /** What the reader shows of the page, which the editor no longer has open, and the typing that waits unseen. */
  const expectReadable = async (device, tokens) => {
    expect(device.state(pageId)).toEqual({ status: "ended" });
    const document = await device.queue.readDocument(pageId);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, document.body);
    const shown = doc.getXmlFragment("default").toString();
    doc.destroy();
    expect(tokens.filter((token) => count(shown, token) === 1)).toEqual(tokens);
    expect(shown).not.toContain("iunsentone");
    expect((await device.rows(pageId)).filter((row) => row.origin === "local" && row.acknowledged === 0).map((row) => row.typed)).toEqual([" iunsentone"]);
    expect(await device.recovered(pageId)).toBeUndefined();
    await expect(device.drafts.discard(pageId)).rejects.toMatchObject({ code: "forbidden" });
  };
  const requests = w.requests.length;
  const sent = (status) => w.requests.slice(requests).filter((entry) => entry.kind === "updates" && (!status || entry.status === status));
  await role(ipad, "viewer");
  await expectReadable(ipad, FOREIGN);
  // Newer text of the server's arrives as on any page.
  await tab.typeAt("here", " wlatertoken");
  await w.waitStored(pageId, ["wlatertoken"]);
  await w.advance(6 * 60_000);
  ipad.queue.wake();
  await ipad.settle();
  await expectReadable(ipad, [...FOREIGN, "wlatertoken"]);

  w.network.online = false;
  ipad.kill();
  const again = await w.device();
  again.open(pageId);
  await again.settle();
  await expectReadable(again, [...FOREIGN, "wlatertoken"]);
  w.network.online = true;
  expect(sent()).toEqual([]);

  await role(again, "editor");
  expect(again.state(pageId)).toEqual({ status: "open", readOnly: null });
  await again.flush();
  expect(sent(200)).toHaveLength(1);
  await w.waitStored(pageId, ["iunsentone"]);
  await tab.waitFor("iunsentone");
  await tab.ready();
  expect(count(await tab.plain(), "iunsentone")).toBe(1);
  expect(count(w.storedText(pageId), "iunsentone")).toBe(1);
});
