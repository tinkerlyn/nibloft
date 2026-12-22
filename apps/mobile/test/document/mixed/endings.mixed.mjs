import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { mixedWorld, paragraph, PROBE_INTERVAL } from "./harness.mjs";
import { count } from "./model.mjs";
import { pinnedFault } from "./expect.mjs";
import { fileTokens, replicaTokens, walTokens } from "./scan.mjs";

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
const callout = { type: "callout", attrs: { emoji: "💡" }, content: [paragraph("Card qzxcardtoken words")] };
const tokensIn = (value) => TOKENS.filter((token) => count(JSON.stringify(value) ?? "", token));

/** Where the replica keeps each token: tables raw and decoded, files raw, and the write-ahead log's committed states. */
async function keptAnywhere(ipad, tokens) {
  await ipad.replica.write(function* () {});
  const tables = await replicaTokens(ipad.replica, tokens);
  const files = fileTokens(ipad.directory, tokens);
  const log = walTokens(ipad.directory, tokens);
  return Object.fromEntries(tokens.map((token) => [token, [...tables[token], ...files[token].map((file) => `file ${file}`), ...log[token]]]));
}

/**
 * An open pane on a page holding the owner's text, a card, the browser's typing (remote rows), the iPad's sent edit
 * (acknowledged rows) and the iPad's unsent typing; each token is shown findable first, so "gone" means something.
 */
async function openWithUnsent() {
  const w = await mixedWorld();
  const ipad = await w.device();
  const pageId = await w.page([paragraph("Owner wrote qzxownertoken here"), callout, paragraph("Tail line")], ipad);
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
  // Where a view that has not drawn the end yet would still send keys.
  const target = pane.target("Owner", { before: true });
  return { w, ipad, pageId, pane, tab, card, target, mark: pane.deliveries.length };
}

/** The writer's device sessions as the browser lists them, and the revoke of each (`/api/mobile/v1/sessions`). */
async function revokeDeviceSessions(w) {
  const listed = await w.writer.get("/api/mobile/v1/sessions");
  expect(listed.statusCode).toBe(200);
  const { sessions } = listed.json();
  expect(sessions).toHaveLength(1);
  expect((await w.writer.delete(`/api/mobile/v1/sessions/${sessions[0].id}`)).statusCode).toBe(204);
}

/**
 * Each ending: `end` ends access as the person or the server would, and runs the slot's recovery to its end where the
 * account ends (`finishRecovery`, as `updateAccount` in `sync/native.ts` does once the person chose). `recovered` is
 * what the recovery list offers afterwards: the iPad's typing alone, or nothing when the account is deleted from the
 * iPad (the person confirmed losing everything).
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
    recovered: " iunsentone",
  },
  {
    what: "the person signs out on the iPad",
    end: async ({ w, ipad }) => {
      await w.signOut();
      await ipad.settle();
      await ipad.finishRecovery();
    },
    recovered: " iunsentone",
  },
  {
    what: "the account is deleted in the browser",
    end: async ({ w, ipad }) => {
      expect((await w.writer.request("DELETE", "/api/auth/me", { password: "writer-password" })).statusCode).toBe(200);
      expect(await ipad.syncCatalog()).toEqual({ phase: "paused", reason: "session_revoked" });
      await ipad.settle();
      await ipad.finishRecovery();
    },
    recovered: " iunsentone",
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
    recovered: null,
  },
  {
    what: "the owner deletes the space",
    end: async ({ w, ipad }) => {
      expect((await w.owner.delete(`/api/workspaces/${w.workspaceId}`)).statusCode).toBe(200);
      expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
      await ipad.settle();
    },
    recovered: " iunsentone",
    // DocumentEditing's `card` reads the session's editing document while a session exists for the page; a session
    // that ended keeps existing while its pane is open, and the document it destroyed still holds the page's text.
    card: {
      fault: "the editing still reads a card's text from the destroyed editing document after access ended",
      today: ["qzxcardtoken"],
    },
  },
];

/** What is left after `ending`; the card's reading last, so that a pinned card fault leaves every other check real. */
async function endAndLook(ending, check) {
  const s = await openWithUnsent();
  const { w, ipad, pageId, pane, card, target, mark } = s;
  await ending.end(s);

  // The pane: nothing shown, no view to type into, nothing delivered after the end that holds the page's text.
  expect(pane.text()).toEqual([]);
  expect(pane.view).toBeUndefined();
  expect(pane.states.at(-1).status).not.toBe("open");
  expect(pane.deliveries.slice(mark).filter((delivery) => tokensIn(delivery).length)).toEqual([]);
  expect(pane.typeInto(target, "x")).toEqual([expect.objectContaining({ status: "refused", reason: "read-only" })]);

  if (ending.recovered === null) {
    // The account and its replica are gone: no file under the iPad's directory holds a token, raw or in the log.
    await expect(ipad.replica.read("SELECT 1")).rejects.toThrow("The replica is closed.");
    if (existsSync(ipad.directory)) {
      const files = fileTokens(ipad.directory, TOKENS);
      const log = walTokens(ipad.directory, TOKENS);
      for (const token of TOKENS) expect([...files[token], ...log[token]], token).toEqual([]);
    }
  } else {
    // No server text anywhere; the iPad's typing only as the recovery text.
    const kept = await keptAnywhere(ipad, TOKENS);
    for (const token of FOREIGN) expect(kept[token], token).toEqual([]);
    for (const token of OWN)
      expect(
        kept[token].filter((place) => !place.includes("sync_detached_updates")),
        token,
      ).toEqual(kept[token].filter((place) => place.startsWith("file ")));
    expect(await ipad.recovered(pageId)).toBe(ending.recovered);
  }

  // Nothing more is asked of the server.
  const requests = w.requests.length;
  await w.advance(PROBE_INTERVAL * 3);
  await ipad.settle();
  expect(w.requests.slice(requests)).toEqual([]);

  // What the editing still answers from memory: the card sheet's reading of the card.
  const left = tokensIn(ipad.editing.card(pageId, card.ref)?.block ?? null);
  check(left.length ? left : null);
}

for (const ending of endings) {
  if (!ending.card) {
    it(`when ${ending.what}, keeps nothing of the page but the iPad's own typing, shows nothing and answers nothing from memory`, async () => {
      await endAndLook(ending, (left) => expect(left).toBeNull());
    });
    continue;
  }
  // Pinned: once the editing forgets an ended session's document (or reads cards only from an open one), the card
  // reads nothing; delete `card` from the ending above and this becomes the plain test.
  it.fails(
    `when ${ending.what}, keeps nothing of the page but the iPad's own typing, shows nothing and answers nothing from memory`,
    pinnedFault({ what: ending.card.fault, correct: null, observed: ending.card.today }, (check) => endAndLook(ending, check)),
  );
}

it("when the iPad's member is made a viewer, keeps showing the page read-only, sends nothing, and sends the typing once when made an editor again", async () => {
  const { w, ipad, pageId, pane, tab, card } = await openWithUnsent();
  const role = async (value) => {
    expect((await w.owner.put(`/api/workspaces/${w.workspaceId}/members`, { userId: w.writerId, role: value })).statusCode).toBe(200);
    expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
    await ipad.settle();
    await w.advance(PROBE_INTERVAL);
    await ipad.settle();
  };
  const requests = w.requests.length;
  await role("viewer");
  // Reading stays: the page, its card and the iPad's unsent typing, read-only.
  expect(ipad.state(pageId)).toEqual({ status: "open", readOnly: "not-writable" });
  expect(tokensIn(pane.text())).toEqual(["qzxownertoken", "wbrowsertoken", "iackedtoken", "iunsentone"]);
  expect(tokensIn(ipad.editing.card(pageId, card.ref)?.block)).toEqual(["qzxcardtoken"]);
  expect(pane.typeAt("Owner", "x")).toEqual([expect.objectContaining({ status: "refused", reason: "read-only" })]);
  // Nothing is sent, and the typing waits unsent rather than becoming recovery text.
  await w.advance(PROBE_INTERVAL * 3);
  await ipad.settle();
  expect(w.requests.slice(requests).filter((entry) => entry.kind === "updates")).toEqual([]);
  const rows = await ipad.rows(pageId);
  expect(rows.filter((row) => row.origin === "local" && row.acknowledged === 0).map((row) => row.typed)).toEqual([" iunsentone"]);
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
});
