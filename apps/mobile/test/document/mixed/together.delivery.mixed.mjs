import { expect, it } from "vitest";
import { ConnectionError } from "../../../src/connection/errors";
import { seesOpen, waitsFor124 } from "./expect.mjs";
import { mixedWorld, paragraph, PROBE_INTERVAL } from "./harness.mjs";
import { accessReturns, expectLocked, expectNothingSent, expectSentOnce, unsent } from "./locked.mjs";
import { keptAnywhere } from "./scan.mjs";
import { applied, everyFamily, expectSame, first, lines, onIpad, onWeb, second, typedOnIpad, typedOnWeb, whole, words } from "./together.mjs";

// The iPad's edits of every kind at once (typing, Enter, a join, another block type, an indent and a check), sent on
// their way while the browser types in the same blocks: killed at each stage, the request or the reply lost, and a long
// time offline. Each scenario ends with every word once on every side, and each row accepted once by the server.

/**
 * The edits, each in a group of its own (the last three letters are the family). `web` is where the browser types and
 * `lines` how the group ends; `after` says that the browser typed after it had the iPad's edit: what it types at the
 * end of a line the iPad split in the middle then goes to the second half, and otherwise to the half that stayed.
 */
const EDITS = {
  typpar: {
    ipad: (pane, k) => pane.typeAt(`one-${k}`, ` ${typedOnIpad(k)}`),
    web: (k) => `alpha-${k}`,
    lines: (k, typed) => lines(k, `alpha-${k} ${typed} one-${k} ${typedOnIpad(k)} two-${k}`, second(k)),
  },
  entbul: {
    ipad: (pane, k) => pane.splitAt(`alpha-${k}`),
    web: (k) => `two-${k}`,
    lines: (k, typed, after) =>
      after ? lines(k, `alpha-${k}`, ` one-${k} two-${k} ${typed}`, second(k)) : lines(k, `alpha-${k} ${typed}`, ` one-${k} two-${k}`, second(k)),
  },
  joihea: {
    ipad: (pane, k) => pane.joinBackward(`beta-${k}`),
    web: (k) => `three-${k}`,
    lines: (k, typed) => lines(k, `${first(k)}beta-${k} three-${k} ${typed} four-${k}`),
  },
  retpar: {
    ipad: (pane, k) => onIpad.setType(pane, `alpha-${k}`, "heading2"),
    web: (k) => `one-${k}`,
    lines: (k, typed) => [`heading2: alpha-${k} one-${k} ${typed} two-${k}`, lines(k, second(k))[0]],
  },
  indtod: {
    ipad: (pane, k) => onIpad.item(pane, `beta-${k}`, "indent"),
    web: (k) => `three-${k}`,
    lines: (k, typed) => [lines(k, first(k))[0], `task @1 [ ]: beta-${k} three-${k} ${typed} four-${k}`],
  },
  chetod: {
    ipad: (pane, k) => onIpad.item(pane, `alpha-${k}`, "toggleTask"),
    web: (k) => `one-${k}`,
    lines: (k, typed) => [`task @0 [x]: alpha-${k} one-${k} ${typed} two-${k}`, lines(k, second(k))[0]],
  },
};
const keys = Object.keys(EDITS);
const ipadEdits = (pane) => {
  for (const k of keys) applied(EDITS[k].ipad(pane, k));
};
const browserTypes = async (tab) => {
  for (const k of keys) await tab.typeAt(EDITS[k].web(k), ` ${typedOnWeb(k)}`);
  await tab.ready();
};
const ended = ({ after }) => whole(keys, (k) => EDITS[k].lines(k, typedOnWeb(k), after));
const once = [...words(keys), ...keys.map(typedOnWeb), typedOnIpad("typpar")];

/** The server accepted each row once: one receipt per ID it applied, and no two receipts for the same bytes. */
function expectAcceptedOnce(w) {
  const receipts = w.receipts();
  expect(new Set(receipts.map(({ hash }) => hash)).size).toBe(receipts.length);
  expect(receipts.map(({ id }) => id).sort()).toEqual([...new Set(w.sentRows().map(({ id }) => `document:${id}`))].sort());
}

/**
 * Where in an edit's way the process dies. `die` runs after the edits were made and returns once the iPad is dead;
 * `after`: whether the server has the edits by then, so that the browser types into what they left.
 */
const STAGES = {
  "after the journal write, before the send": {
    after: false,
    die: async ({ ipad }) => {
      await ipad.drafts.journal.settled();
      ipad.kill();
    },
  },
  "after the send, which never arrives": {
    after: false,
    die: async ({ w, ipad }) => {
      await ipad.drafts.journal.settled();
      w.network.onUpdate = () => {
        ipad.kill();
        return "lose";
      };
      await w.advance(2_000);
    },
  },
  "after the server took the send, before its answer arrives": {
    after: true,
    die: async ({ w, ipad }) => {
      await ipad.drafts.journal.settled();
      w.network.onUpdate = () => async () => {
        ipad.kill();
        throw new ConnectionError("cancelled");
      };
      await w.advance(2_000);
    },
  },
  "after the answer arrived, before it is stored": {
    after: true,
    die: async ({ w, ipad }) => {
      await ipad.drafts.journal.settled();
      const { send } = ipad.context.wire;
      ipad.context.wire.send = async (...args) => {
        const answer = await send(...args);
        ipad.kill();
        return answer;
      };
      await w.advance(2_000);
    },
  },
  "after the answer is stored": {
    after: true,
    die: async ({ ipad }) => {
      await ipad.flush();
      ipad.kill();
    },
  },
};
/**
 * Relaunches the iPad on the same files, opens the page once the launch's sync is done (or `atOnce`, before it), sends
 * what the iPad holds and brings every side together.
 */
async function relaunch(world, { atOnce = false, see = seesOpen } = {}) {
  const { w, pageId, tab } = world;
  const ipad = await w.device();
  if (!atOnce) await ipad.launched();
  const pane = ipad.open(pageId);
  await ipad.settle();
  see(ipad.state(pageId));
  await ipad.flush();
  await w.converge(pageId, ipad, tab);
  return { ...world, ipad, pane };
}

async function killedAt(stage, options) {
  const { after, die } = STAGES[stage];
  const world = await everyFamily(keys);
  const { w, tab } = world;
  ipadEdits(world.pane);
  await die(world);
  await world.ipad.settle().catch(() => undefined);
  expect(world.ipad.alive()).toBe(false);
  w.network.onUpdate = undefined;
  await browserTypes(tab);

  await expectSame(await relaunch(world, options), ended({ after }), { once });
  expectAcceptedOnce(w);
}

for (const stage of Object.keys(STAGES))
  it(`killed ${stage}, and relaunched after the browser typed in the same blocks: every edit once`, () => killedAt(stage));

it.fails(
  "FAULT: killed after the answer is stored, and relaunched with the page opened before the launch's first sync: the page is closed (waits for the fix of issue 124)",
  waitsFor124((see) => killedAt("after the answer is stored", { atOnce: true, see })),
);

// README, "Journal": the display does not wait for the commit, so a kill between the two loses the edit. What must hold:
// it is lost whole, on the iPad too, and what was committed before it stays.
it("killed before the journal write: the edits are nowhere, whole, and what was committed before them stays", async () => {
  const world = await everyFamily(keys);
  const { w, tab } = world;
  applied(world.pane.typeAt("after-typpar", " icommitted"));
  await world.ipad.drafts.journal.settled();
  ipadEdits(world.pane);
  world.ipad.kill();
  await world.ipad.settle().catch(() => undefined);
  await browserTypes(tab);
  const typedOnly = (k) => {
    const at = EDITS[k].web(k);
    const typed = (text) => text.replace(at, `${at} ${typedOnWeb(k)}`);
    return lines(k, typed(first(k)), typed(second(k)));
  };
  await expectSame(
    await relaunch(world),
    whole(keys, typedOnly).map((line) => line.replace("after-typpar", "after-typpar icommitted")),
    { once: [...words(keys), ...keys.map(typedOnWeb), "icommitted"] },
  );
  expectAcceptedOnce(w);
});

for (const [what, fault, after] of [
  ["the answer to a send is lost", "drop", true],
  ["a send is lost before it reaches the server", "lose", false],
])
  it(`${what}, and the browser types in the same blocks before the iPad tries again: every edit once`, async () => {
    const world = await everyFamily(keys);
    const { w, ipad, pageId, tab } = world;
    ipadEdits(world.pane);
    await ipad.drafts.journal.settled();
    const attempts = [];
    w.network.onUpdate = (entry) => {
      attempts.push(entry);
      return fault;
    };
    await w.advance(2_000);
    await ipad.settle();
    expect(attempts.length).toBeGreaterThan(0);
    await browserTypes(tab);
    w.network.onUpdate = undefined;
    await w.advance(61_000);
    await ipad.settle();
    await w.converge(pageId, ipad, tab);
    await expectSame(world, ended({ after }), { once });
    expectAcceptedOnce(w);
  });

/** Three rounds of edits on each side with `wait` between them, the iPad offline all along; the second round of each goes into what the first one left. */
async function threeRoundsOffline(wait, see = seesOpen) {
  const world = await everyFamily(keys);
  const { w, ipad, pageId, pane, tab } = world;
  const sent = w.requests.length;
  w.network.online = false;
  ipadEdits(pane);
  await browserTypes(tab);
  await w.advance(wait);
  await ipad.settle();
  see(ipad.state(pageId));
  for (const k of keys) applied(pane.typeAt(`alpha-${k}`, `ilater${k} `, { before: true }));
  for (const k of keys) await tab.typeAt(`after-${k}`, ` wlater${k}`);
  await w.advance(wait);
  applied(pane.splitAt("after-typpar"));
  applied(onIpad.setType(pane, "after-typpar", "bullet"));
  await onWeb.press(tab, "Enter", "wlaterchetod");
  await tab.page.keyboard.type("wlastline");
  await tab.ready();
  await w.advance(wait);
  await ipad.settle();
  expect(w.requests.slice(sent)).toEqual([]);

  w.network.online = true;
  await ipad.reconnected();
  await w.converge(pageId, ipad, tab);
  const later = (line) => line.replace(/alpha-(\w+)/, "ilater$1 alpha-$1").replace(/after-(\w+)/, "after-$1 wlater$1");
  await expectSame(
    world,
    ended({ after: false })
      .map(later)
      // The iPad's Enter at the end of the line and its bullet, and the browser's new last line.
      .flatMap((line) => (line.includes("after-typpar") ? [line.replace("paragraph", "bullet @0 •"), "paragraph"] : [line]))
      .concat("paragraph: wlastline"),
    { once: [...once, ...keys.flatMap((k) => [`ilater${k}`, `wlater${k}`]), "wlastline"] },
  );
  expectAcceptedOnce(w);
}

it("nine minutes offline with edits of every kind while the browser edits the same blocks, then the connection returns: every edit once", () =>
  threeRoundsOffline(3 * 60_000));
it.fails(
  "FAULT: three hours offline with edits of every kind while the browser edits the same blocks, then the connection returns: the page is closed after 12 minutes (waits for the fix of issue 124)",
  waitsFor124((see) => threeRoundsOffline(3_600_000, see)),
);

/** Everything the page holds before access ends: the owner's words, the browser's typing and the iPad's sent edit. */
const FOREIGN = ["qzxownertoken", "wbrowsertoken", "iackedtoken"];
const OWN = ["iunsentone", "iunsenttwo"];
/**
 * The owner removes the iPad's member while the iPad is offline with unsent edits; `killed`: the iPad is killed meanwhile
 * and relaunched offline. The iPad cannot know: it shows the page and takes edits until it is online again.
 */
async function revokedWhileOffline({ killed }, see = seesOpen) {
  const w = await mixedWorld();
  let ipad = await w.device();
  const pageId = await w.page([paragraph("Owner wrote qzxownertoken here"), paragraph("Tail line")], ipad);
  let pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  await tab.typeAt("here", " wbrowsertoken");
  await w.waitStored(pageId, ["wbrowsertoken"]);
  await ipad.poll();
  applied(pane.typeAt("Owner", " iackedtoken"));
  await ipad.flush();
  await ipad.poll();

  w.network.online = false;
  applied(pane.typeAt("Tail", " iunsentone"));
  applied(pane.splitAt("qzxownertoken"));
  await ipad.drafts.journal.settled();
  const left = await tab.api("DELETE", `/workspaces/${w.workspaceId}/members/${w.writerId}`);
  expect(left.status).toBe(200);
  const stored = Buffer.from(w.contentState(pageId));
  const receipts = w.receipts();
  if (killed) {
    ipad.kill();
    ipad = await w.device();
    pane = ipad.open(pageId);
    await ipad.settle();
  }
  see(ipad.state(pageId));
  expect(pane.text().join("\n")).toContain("iunsentone");
  applied(pane.typeAt("iunsentone", " iunsenttwo"));
  await ipad.drafts.journal.settled();
  for (const [token, places] of Object.entries(await keptAnywhere(ipad, [...FOREIGN, ...OWN]))) expect(places, `${token} before`).not.toEqual([]);
  const edits = await unsent(ipad, pageId);

  w.network.online = true;
  // The sender and the session ask first, as they do when the connection returns; then the catalog says why.
  await ipad.reconnected();
  expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
  await ipad.settle();
  // Nothing of the iPad's was taken: the stored page and the receipts are as the revoke left them.
  expect(Buffer.from(w.contentState(pageId)).equals(stored)).toBe(true);
  expect(w.receipts()).toEqual(receipts);
  // Nothing of the page stays on the iPad but its own unsent edits, locked: not in a table, a file or the write-ahead log.
  expect(ipad.state(pageId)).toEqual({ status: "ended" });
  expect(pane.text()).toEqual([]);
  await expectLocked(ipad, pageId, { edits, own: OWN, foreign: FOREIGN });
  // Nothing more is asked for the page, or sent.
  await expectNothingSent(w, ipad, pageId, OWN);

  await accessReturns({ w, ipad });
  await expectSentOnce(w, ipad, pageId, [...FOREIGN, ...OWN]);
}

it("access is revoked while the iPad is offline with unsent edits, and the iPad only then comes back online: nothing is taken from it, only its own unsent edits stay, locked, and they are sent once when access returns", () =>
  revokedWhileOffline({ killed: false }));
it.fails(
  "FAULT: access is revoked while the iPad is offline with unsent edits, and the iPad, killed meanwhile, is relaunched offline and only then comes back online: the page is closed at the relaunch (waits for the fix of issue 124)",
  waitsFor124((see) => revokedWhileOffline({ killed: true }, see)),
);

/**
 * The server goes back to a backup made before the iPad's last sent edits, as a new generation. What the iPad sent after
 * the backup is gone from the page by the restore, on the iPad too, and is not sent again. What it had not sent yet:
 *
 * - typed in the same launch as the sent edits, it counts on them (Yjs numbers one session's edits in one row, so it has
 *   no place without them) and becomes recovery text (README, "Restore generation");
 * - typed after a relaunch, it has its place in the restored page, and is sent once. `relaunch` says whether the iPad has
 *   its connection at that relaunch and loses it before the typing (`online`), or has none (`offline`).
 */
async function restoredFromBefore({ relaunch }, see = seesOpen) {
  const w = await mixedWorld();
  let ipad = await w.device();
  const pageId = await w.page([paragraph("First line"), paragraph("Second line"), paragraph("Third line")], ipad);
  let pane = ipad.open(pageId);
  await ipad.settle();
  const tab = await w.web.open(pageId);
  applied(pane.typeAt("First", " ibefore"));
  await w.converge(pageId, ipad, tab);
  const backup = Buffer.from(w.contentState(pageId));
  applied(pane.typeAt("Second", " isent"));
  applied(pane.splitAt("isent"));
  await tab.typeAt("Third", " wafter");
  await w.converge(pageId, ipad, tab);
  const before = w.sentRows().map(({ id }) => id);
  w.network.online = relaunch === "online";
  if (relaunch) {
    ipad.kill();
    ipad = await w.device();
    if (relaunch === "online") await ipad.launched();
    pane = ipad.open(pageId);
    await ipad.settle();
    w.network.online = false;
  }
  see(ipad.state(pageId));
  applied(pane.typeAt("ibefore", " iunsent"));
  await ipad.drafts.journal.settled();
  expect(pane.text()).toEqual(["First ibefore iunsent line", "Second isent", " line", "Third wafter line"]);

  await tab.close();
  await expect.poll(() => w.roomDoc(pageId), { timeout: 15_000 }).toBeUndefined();
  w.rollback(pageId, backup);
  w.rotate();
  w.network.online = true;
  expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
  await ipad.settle();
  await w.advance(61_000);
  await ipad.reconnected();
  await w.advance(PROBE_INTERVAL);
  await ipad.settle();
  expect(ipad.state(pageId)).toEqual({ status: "open", readOnly: null });
  // A browser that never had the page: the first one's own copy still holds what the restore took back.
  const other = await w.freshWeb();
  const fresh = await other.open(pageId);
  await w.converge(pageId, ipad, fresh);
  await expectSame(
    { w, ipad, pageId, pane, tab: fresh },
    [`paragraph: First ibefore${relaunch ? " iunsent" : ""} line`, "paragraph: Second line", "paragraph: Third line"],
    { once: ["ibefore", ...(relaunch ? ["iunsent"] : [])], recovered: relaunch ? undefined : " iunsent" },
  );
  const after = w.sentRows().slice(before.length);
  expect(after).toHaveLength(relaunch ? 1 : 0);
  for (const { id } of after) expect(before).not.toContain(id);
  expect(await fresh.wrote()).toBe(false);
  expect(other.errors).toEqual([]);
}

const RESTORED = "the server is restored to a backup from before the iPad's sent edits: they are not sent again, and unsent typing";
it(`${RESTORED} typed in the same launch becomes recovery text`, () => restoredFromBefore({}));
it(`${RESTORED} typed after a relaunch is sent once`, () => restoredFromBefore({ relaunch: "online" }));
it.fails(
  `FAULT: ${RESTORED} typed after a relaunch without a connection is sent once: the page is closed at the relaunch (waits for the fix of issue 124)`,
  waitsFor124((see) => restoredFromBefore({ relaunch: "offline" }, see)),
);
