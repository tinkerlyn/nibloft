import { expect, it } from "vitest";
import { SidebarEdits } from "../../../src/sidebar/edits";
import { waitUntil } from "./wait.mjs";
import { mixedWorld, paragraph } from "./harness.mjs";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** A page of the shared space and one of the writer's own, both on the iPad. */
async function setup({ limited = false } = {}) {
  const w = await mixedWorld();
  // As a server started with DEVICE_OFFLINE_AUTHORIZATION=true.
  w.instance.app.config.deviceOfflineAuthorization = limited;
  const ipad = await w.device();
  const shared = await w.page([paragraph("Shared start")], ipad);
  const { workspaces } = (await w.writer.get("/api/workspaces")).json();
  const own = await w.writer.createPage(workspaces.find(({ id }) => id !== w.workspaceId).id, "Own");
  const saved = await w.writer.put(`/api/pages/${own}/content`, { content: { type: "doc", content: [paragraph("Own start")] } });
  expect(saved.statusCode, saved.body).toBe(200);
  expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
  return { w, ipad, pages: [shared, own] };
}

/** The app is opened again after its process ended, as `openAccountSync` opens an account, with the pages in panes. */
async function relaunch(w, ipad, pages) {
  ipad.kill();
  const again = await w.device();
  await again.engine.checkPolicyDeadlines();
  return { again, panes: await openPages(again, pages) };
}

async function openPages(ipad, pages) {
  const panes = pages.map((id) => ipad.open(id));
  await ipad.settle();
  return panes;
}

async function type(ipad, panes, needle, text) {
  for (const pane of panes) expect(pane.typeAt(needle, text).every(({ status }) => status === "applied")).toBe(true);
  await ipad.drafts.journal.settled();
}

/** Time passes, and the limits that ran out meanwhile are applied. */
async function pass(w, ipad, ms) {
  await w.advance(ms);
  await ipad.engine.checkPolicyDeadlines();
  await ipad.settle();
}

/** Every page is open in the editor and in the read-only view, with what was typed. */
async function expectOpen(ipad, pages, panes, text) {
  for (const [index, id] of pages.entries()) {
    expect(ipad.state(id)).toMatchObject({ status: "open" });
    expect(panes[index].text().join("\n")).toContain(text);
    expect(await ipad.queue.readDocument(id)).toBeTruthy();
  }
}

/** No page shows anything, and what was typed is still stored. */
async function expectLocked(ipad, pages, panes) {
  for (const [index, id] of pages.entries()) {
    expect(ipad.state(id)).toEqual({ status: "ended" });
    expect(panes[index].text()).toEqual([]);
    expect(await ipad.queue.readDocument(id)).toBeNull();
    expect((await ipad.rows(id)).filter(({ origin, acknowledged }) => origin === "local" && !acknowledged)).not.toEqual([]);
  }
}

async function online(w, ipad) {
  w.network.online = true;
  await ipad.syncCatalog();
  await ipad.reconnected();
  await ipad.syncCatalog();
}

/** The typing is on the server, once. */
function expectSent(w, pages, text) {
  for (const id of pages) expect(w.storedText(id).split(text)).toHaveLength(2);
}

it.each([
  ["13 minutes", 13 * MINUTE],
  ["a day", DAY],
])("keeps pages open and takes typing for %s offline, in the app and after a relaunch", async (_, time) => {
  const { w, ipad, pages } = await setup();
  const panes = await openPages(ipad, pages);
  w.network.online = false;
  await type(ipad, panes, "start", " typed");
  await pass(w, ipad, time);
  await expectOpen(ipad, pages, panes, "start typed");
  await type(ipad, panes, "typed", " later");

  const { again, panes: reopened } = await relaunch(w, ipad, pages);
  await expectOpen(again, pages, reopened, "start typed later");
  await type(again, reopened, "later", " relaunched");
  await online(w, again);
  await expectOpen(again, pages, reopened, "start typed later relaunched");
  expectSent(w, pages, "typed later relaunched");
});

it("on a server with a limit, keeps pages open until the device session would end, also after a relaunch, and locks them then", async () => {
  const { w, ipad, pages } = await setup({ limited: true });
  const panes = await openPages(ipad, pages);
  w.network.online = false;
  await type(ipad, panes, "start", " typed");
  await pass(w, ipad, DAY);
  await expectOpen(ipad, pages, panes, "start typed");

  const second = await relaunch(w, ipad, pages);
  await expectOpen(second.again, pages, second.panes, "start typed");
  // A device session ends 30 days after its last use.
  await pass(w, second.again, 29 * DAY);
  await expectLocked(second.again, pages, second.panes);

  const third = await relaunch(w, second.again, pages);
  await expectLocked(third.again, pages, third.panes);
});

it("opens pages again that only the limit had locked, and sends the typing once, when the server confirms access", async () => {
  const { w, ipad, pages } = await setup({ limited: true });
  const panes = await openPages(ipad, pages);
  // The session is nearly over at the iPad's last answer.
  const setEnd = (at) => w.sqlite.prepare("UPDATE mobile_device_sessions SET expires_at = ?").run(at);
  setEnd(Date.now() + 10 * MINUTE);
  await ipad.syncCatalog();
  w.network.online = false;
  await type(ipad, panes, "start", " typed");
  await pass(w, ipad, 11 * MINUTE);
  await expectLocked(ipad, pages, panes);

  setEnd(Date.now() + DAY);
  await online(w, ipad);
  await expectOpen(ipad, pages, panes, "start typed");
  expectSent(w, pages, "typed");
});

it("keeps a page locked whose access was taken away while the iPad was offline, also after a relaunch offline", async () => {
  const { w, ipad, pages } = await setup();
  const [shared, own] = pages;
  const panes = await openPages(ipad, pages);
  w.network.online = false;
  await type(ipad, panes, "start", " typed");
  const removed = await w.owner.delete(`/api/workspaces/${w.workspaceId}/members/${w.writerId}`);
  expect(removed.statusCode, removed.body).toBe(200);
  await pass(w, ipad, DAY);
  await expectOpen(ipad, pages, panes, "start typed");
  w.network.online = true;
  await ipad.syncCatalog();
  await expectLocked(ipad, [shared], [panes[0]]);
  await expectOpen(ipad, [own], [panes[1]], "start typed");
  w.network.online = false;

  const { again, panes: reopened } = await relaunch(w, ipad, pages);
  await expectLocked(again, [shared], [reopened[0]]);
  await expectOpen(again, [own], [reopened[1]], "start typed");
  expect(w.storedText(shared)).not.toContain("typed");
});

it("a page says that its typing is not sent while the iPad is offline, a page made there too, until the server has it, and the browser then shows it", async () => {
  const w = await mixedWorld();
  const ipad = await w.device();
  const known = await w.page([paragraph("Alpha line")], ipad);
  const pane = ipad.open(known);
  await ipad.settle();
  const tab = await w.web.open(known);

  w.network.online = false;
  const made = crypto.randomUUID();
  await new SidebarEdits(ipad.engine).create({ id: made, workspaceId: w.workspaceId, parentId: null, title: "Made offline", pageType: "document", linkInParent: false });
  ipad.drafts.retain(made);
  const said = [ipad.unsent(known), ipad.unsent(made)];
  await type(ipad, [pane], "Alpha line", " typed offline");
  await ipad.drafts.save(made, "First words", (await ipad.drafts.read(made)).base);
  await w.advance(1_000);
  await ipad.settle();
  await w.advance(3_000);
  expect(said).toEqual([[], []]);
  await w.advance(3_000);
  expect(said).toEqual([["offline"], ["offline"]]);
  await w.advance(MINUTE);
  expect(said).toEqual([["offline"], ["offline"]]);

  // Back online, nothing sent yet: the page does not claim that it is.
  w.network.online = true;
  expect(said).toEqual([["offline", "waiting"], ["offline", "waiting"]]);
  expect(w.storedText(known)).not.toContain("typed offline");
  await ipad.syncCatalog();
  await ipad.reconnected();
  await w.advance(1_000);
  await ipad.settle();
  expect(said).toEqual([["offline", "waiting", "sent"], ["offline", "waiting", "sent"]]);
  // The browser gets the text with nothing more from the iPad.
  const asked = w.requests.filter(({ kind }) => kind === "updates").length;
  await waitUntil(async () => (await tab.plain()).includes("Alpha line typed offline"), { what: "the browser to show the typing" });
  const other = await w.web.open(made);
  await waitUntil(async () => (await other.plain()).includes("First words"), { what: "the browser to show the new page's text" });
  expect(w.requests.filter(({ kind }) => kind === "updates")).toHaveLength(asked);
  expectSent(w, [known], "typed offline");
  expectSent(w, [made], "First words");
});
