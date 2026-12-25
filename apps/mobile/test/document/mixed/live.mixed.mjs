import { expect, it } from "vitest";
import { LIVE_READ_DELAY, LIVE_READ_INTERVAL } from "../../../src/document/edit/remote";
import { awarenessId, readFrame } from "../../../src/document/live/protocol";
import { mixedWorld, paragraph } from "./harness.mjs";
import { expectOnceInOrder } from "./expect.mjs";
import { keptAnywhere } from "./scan.mjs";
import { waitUntil } from "./wait.mjs";

/**
 * The live room of a page open on the iPad and in a browser: each shows the other's name, the browser shows the iPad's
 * caret, and the iPad shows the browser's typing within seconds, by reading the page over HTTP inside the session's
 * share of the 30 Document requests a minute. The iPad's side of the names is what its screens are given
 * (`LivePane.peers`); `editor-screen.test.tsx` and `reader.test.tsx` hold how they show them.
 */

/** The name in the browser's presence alone: the account's own name is in the page's edit stamps and in the catalog. */
const NAME = "Qzxpresence";
const applied = (acks) => acks.every(({ status }) => status === "applied");

function okJson(response) {
  expect(response.status, response.body).toBe(200);
  return JSON.parse(response.body);
}

/** A page open in the browser and on the iPad, in the editor or, for a viewer, the read view, once both are in its room. */
async function together({ lines = ["Alpha line", "Beta line"], role = "editor" } = {}) {
  const w = await mixedWorld();
  if (role !== "editor") expect((await w.owner.put(`/api/workspaces/${w.workspaceId}/members`, { userId: w.writerId, role })).statusCode).toBe(200);
  const ipad = await w.device(undefined, { live: true });
  const pageId = await w.page(lines.map(paragraph), ipad);
  const pane = role === "editor" ? ipad.open(pageId) : ipad.read(pageId);
  await ipad.settle();
  if (role === "editor") expect(ipad.state(pageId)).toEqual({ status: "open", readOnly: null });
  else expect(await pane.text()).toContain(lines[0]);
  await joined(w, pageId, 1);
  const tab = await w.web.open(pageId);
  await tab.command("updateUser", { name: NAME, color: "#2563eb" });
  await waitUntil(() => pane.people().join() === NAME, { what: "the iPad to name the browser's person" });
  return { w, ipad, pageId, pane, tab };
}

/** The iPad's newest socket, the `count`th, was admitted, and the time a room without a reply to it needs has passed. */
async function joined(w, pageId, count) {
  await waitUntil(() => w.sockets.length === count && w.sockets.at(-1).received.some((bytes) => readFrame(pageId, bytes)?.type === "authenticated"), {
    what: `the iPad's socket ${count} to be admitted`,
  });
  await waitUntil(() => w.roomDoc(pageId), { what: "the server to load the room" });
  await w.advance(1_000);
}
const showsPeople = (tab, names) => waitUntil(async () => JSON.stringify(await tab.people()) === JSON.stringify(names), { what: `the browser to name ${JSON.stringify(names)}` });
const showsCarets = (tab, carets) => waitUntil(async () => JSON.stringify(await tab.carets()) === JSON.stringify(carets), { what: `the browser to draw ${JSON.stringify(carets)}` });

it("the browser shows the iPad's name and its caret where the person types, and drops both when they leave, go offline or put the app in the background", async () => {
  const { w, ipad, pageId, pane, tab } = await together();
  expect(pane.people()).toEqual([NAME]);
  await showsPeople(tab, ["Writer"]);
  await showsCarets(tab, []);

  pane.select("Alpha");
  await w.advance(200);
  await showsCarets(tab, [{ name: "Writer", after: "Alpha" }]);
  // Typed on the iPad: the caret follows once the server has the text, not before.
  expect(applied(pane.typeAt("Alpha", " iword"))).toBe(true);
  pane.select("iword");
  await w.advance(200);
  await showsCarets(tab, [{ name: "Writer", after: "Alpha" }]);
  await ipad.flush();
  await tab.waitFor("iword");
  await waitUntil(
    async () => {
      await w.advance(200);
      return (await tab.carets())[0]?.after === "Alpha iword";
    },
    { what: "the caret to follow the iPad's typing" },
  );
  // Typed in the browser before it: the caret stays at its words.
  await tab.typeAt("Alpha", " wword");
  await showsCarets(tab, [{ name: "Writer", after: "Alpha wword iword" }]);
  // The keyboard is put away: the name stays.
  pane.select("iword", false);
  await w.advance(200);
  await showsCarets(tab, []);
  await showsPeople(tab, ["Writer"]);

  pane.select("iword");
  await w.advance(200);
  await showsCarets(tab, [{ name: "Writer", after: "Alpha wword iword" }]);
  await ipad.background();
  await showsPeople(tab, []);
  await showsCarets(tab, []);
  expect(pane.people()).toEqual([]);
  // Nothing brings it back while the app is there.
  await w.advance(60_000);
  expect(w.sockets).toHaveLength(1);
  await ipad.foreground();
  await joined(w, pageId, 2);
  await showsPeople(tab, ["Writer"]);
  await waitUntil(() => pane.people().length === 1, { what: "the iPad to name the browser's person again" });

  w.network.online = false;
  await showsPeople(tab, []);
  expect(pane.people()).toEqual([]);
  w.network.online = true;
  await ipad.reconnected();
  await joined(w, pageId, 3);
  await showsPeople(tab, ["Writer"]);

  // Another person's presence is nowhere on the device.
  const kept = await keptAnywhere(ipad, [NAME]);
  expect(kept[NAME]).toEqual([]);

  pane.close();
  await showsPeople(tab, []);
  expect(w.sockets.filter((socket) => socket.open)).toEqual([]);
  expect(w.web.errors).toEqual([]);
});

it.each([
  ["signs out", async ({ w, ipad }) => {
    await w.signOut();
    await ipad.finishRecovery();
  }],
  ["loses access to the space", async ({ w }) => {
    expect((await w.owner.delete(`/api/workspaces/${w.workspaceId}/members/${w.writerId}`)).statusCode).toBe(200);
  }],
])("the browser drops the iPad's name and caret when the person %s, and the iPad forgets the browser's", async (_, end) => {
  const { w, ipad, pane, tab } = await together();
  pane.select("Beta");
  await w.advance(200);
  await showsCarets(tab, [{ name: "Writer", after: "Beta" }]);
  await end({ w, ipad });
  await showsPeople(tab, []);
  await showsCarets(tab, []);
  await ipad.syncCatalog().catch(() => undefined);
  expect(pane.people()).toEqual([]);
  expect(pane.text()).toEqual([]);
  const opened = w.sockets.length;
  await w.advance(5 * 60_000);
  expect(w.sockets).toHaveLength(opened);
  await showsPeople(tab, []);
  expect(w.web.errors).toEqual([]);
});

/**
 * The browser types a word a second for `seconds`; the iPad's clock and the server's move with it. Returns how long each
 * word took to show on the iPad, on that clock, and when each Document request of the iPad left.
 */
async function typeFor(seconds, { w, ipad, pageId, tab }, shows, each = async () => {}) {
  const socket = w.sockets.at(-1);
  const waiting = new Map();
  const took = [];
  const requests = [];
  let seen = w.requests.length;
  const look = async () => {
    for (; seen < w.requests.length; seen++) requests.push({ kind: w.requests[seen].kind, at: w.now() });
    const text = await shows();
    for (const [word, at] of waiting) {
      if (!text.includes(word)) continue;
      waiting.delete(word);
      took.push(w.now() - at);
    }
  };
  for (let second = 0; second < seconds; second++) {
    const word = `w${String(second).padStart(3, "0")}`;
    const frames = socket.received.length;
    await tab.typeEnd(1, ` ${word}`);
    await waitUntil(() => w.roomDoc(pageId).getXmlFragment("default").toString().includes(word) && socket.received.length > frames, { what: `the iPad to hear of ${word}` });
    waiting.set(word, w.now());
    await each(second);
    for (let part = 0; part < 4; part++) {
      await w.advance(250);
      await ipad.settle();
      await look();
    }
  }
  for (let part = 0; part < 40 && waiting.size; part++) {
    await w.advance(250);
    await ipad.settle();
    await look();
  }
  expect([...waiting.keys()]).toEqual([]);
  return { took, requests };
}
/** The most requests of `kinds` in any minute. */
const busiest = (requests, kinds) => {
  const at = requests.filter(({ kind }) => kinds.includes(kind)).map((request) => request.at);
  return Math.max(0, ...at.map((from) => at.filter((time) => time >= from && time < from + 60_000).length));
};
/** A word shows with the next live read: at most the time between two, and a moment for this test's steps. */
const PROMISED = LIVE_READ_INTERVAL + LIVE_READ_DELAY + 250;

it("the iPad shows what a browser types for a minute within seven seconds, and keeps to the session's requests", async () => {
  const s = await together();
  const { took, requests } = await typeFor(65, s, async () => s.pane.text().join("\n"));
  expect(took).toHaveLength(65);
  expect(Math.max(...took)).toBeLessThanOrEqual(PROMISED);
  // The first word comes after a quiet time: at once.
  expect(took[0]).toBeLessThanOrEqual(500);
  expect(busiest(requests, ["snapshot", "changes"])).toBeLessThanOrEqual(10);
  expect(requests.filter(({ kind }) => kind === "updates")).toEqual([]);
  // A quiet page costs its probe every 10 seconds, as without a room.
  const before = s.w.requests.length;
  for (let second = 0; second < 60; second++) {
    await s.w.advance(1_000);
    await s.ipad.settle();
  }
  expect(s.w.requests.length - before).toBeLessThanOrEqual(6);
  expect(s.w.web.errors).toEqual([]);
});

it("both type for a minute: the iPad's own typing is sent as before, costs no reads of its own, and nothing is lost", async () => {
  const s = await together();
  const { w, ipad, pageId, pane, tab } = s;
  const own = [];
  const { took, requests } = await typeFor(60, s, async () => pane.text().join("\n"), async (second) => {
    if (second % 2) return;
    const word = `i${String(second).padStart(3, "0")}`;
    expect(applied(pane.typeAt(own.at(-1) ?? "Alpha", ` ${word}`))).toBe(true);
    own.push(word);
  });
  expect(Math.max(...took)).toBeLessThanOrEqual(PROMISED);
  expect(busiest(requests, ["snapshot", "changes", "updates"])).toBeLessThanOrEqual(30);
  expect(requests.filter(({ kind }) => kind === "updates").length).toBeGreaterThan(5);
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  const words = Array.from({ length: 60 }, (_, second) => `w${String(second).padStart(3, "0")}`);
  expectOnceInOrder(texts, [own, words]);
  expect(texts.browser).toBe(texts.server);
  expect(texts.ipadModel).toBe(texts.server);
  expect(w.web.errors).toEqual([]);
});

it("a viewer's iPad shows the names and the browser's typing in the read view, and sends its name but no caret", async () => {
  const s = await together({ role: "viewer" });
  const { w, ipad, pageId, pane, tab } = s;
  expect(pane.people()).toEqual([NAME]);
  await showsPeople(tab, ["Writer"]);
  const point = { block: "", offset: 1 };
  pane.select({ from: point, to: point });
  const { took, requests } = await typeFor(20, s, async () => (await pane.text()) ?? "");
  expect(Math.max(...took)).toBeLessThanOrEqual(PROMISED);
  expect(busiest(requests, ["snapshot", "changes"])).toBeLessThanOrEqual(10);
  await showsCarets(tab, []);
  const sent = w.sockets.at(-1).sent.map((bytes) => readFrame(pageId, bytes)).flatMap((frame) => (frame?.type === "awareness" ? frame.entries : []));
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.filter(({ state }) => Object.keys(state).join() !== "user")).toEqual([]);
  expect(sent.every(({ clientId }) => clientId >= awarenessId(new Uint8Array(6)))).toBe(true);
  await ipad.background();
  await showsPeople(tab, []);
  expect(w.web.errors).toEqual([]);
});

it("a history restore in the browser shows on the iPad while both have the page open, and what the iPad types next is kept", async () => {
  const w = await mixedWorld();
  const ipad = await w.device(undefined, { live: true });
  const pageId = await w.page([paragraph("Alpha line"), paragraph("Beta line")], ipad);
  // A first visit edits the page; when its room closes, the server keeps that content as a version.
  let tab = await w.web.open(pageId);
  await tab.typeEnd(0, " wkept");
  await w.waitStored(pageId, ["wkept"]);
  await tab.close();
  await waitUntil(() => !w.roomDoc(pageId), { what: "the page's room to close" });

  const pane = ipad.open(pageId);
  await ipad.settle();
  await joined(w, pageId, 1);
  tab = await w.web.open(pageId);
  const shows = async (what, check) => {
    const from = w.now();
    await waitUntil(
      async () => {
        await w.advance(250);
        await ipad.settle();
        return check(pane.text());
      },
      { what },
    );
    expect(w.now() - from).toBeLessThanOrEqual(PROMISED + 1_000);
  };
  await tab.typeEnd(1, " wdropped");
  await shows("the browser's word on the iPad", (text) => text[1] === "Beta line wdropped");
  expect(applied(pane.typeAt("wkept", " idropped"))).toBe(true);
  await ipad.flush();
  await tab.waitFor("idropped");

  const { versions } = okJson(await tab.api("GET", `/pages/${pageId}/history`));
  let target;
  for (const version of versions) {
    const text = JSON.stringify(okJson(await tab.api("GET", `/pages/${pageId}/history/${version.id}`)).content);
    if (text.includes("wkept") && !text.includes("wdropped")) target = version;
  }
  expect(target, JSON.stringify(versions)).toBeDefined();
  okJson(await tab.api("POST", `/pages/${pageId}/history/${target.id}/restore`));
  await tab.waitFor("wdropped", false);
  await shows("the restored text on the iPad", (text) => text.join("|") === "Alpha line wkept|Beta line");

  expect(applied(pane.typeAt("Beta line", " iafter"))).toBe(true);
  await w.converge(pageId, ipad, tab);
  const texts = await w.observe(pageId, ipad, pane, tab);
  expectOnceInOrder(texts, [["wkept"], ["iafter"]]);
  expect(texts.server).not.toMatch(/dropped/);
  expect(texts.browser).toBe(texts.server);
  expect(texts.ipadModel).toBe(texts.server);
  expect(w.web.errors).toEqual([]);
});
