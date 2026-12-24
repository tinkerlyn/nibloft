import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DatabaseReplica } from "../../../src/database/model/replica";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { markReset } from "../../../src/sync/catalog";
import type { PageFrame } from "../../../src/sync/types";
import { fakeProjection, selection } from "../../database/fixture";
import { page } from "../../downloads/fixtures";
import { refuse } from "./fake-server";
import { scanFiles } from "./replica-scan";
import { database, DB, requestTrash, rowFrames, schema } from "./row-fixture";
import { author, paragraphs, world, type Launch, type World } from "./session-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

// Each test runs the editor against a server through several probes, a second or more each, and longer on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/**
 * Discard is final: what it deleted is never sent afterwards and stays in no file. An unsent row can give back what the
 * server lost, and the iPad has that a second time, in what it stored of the page: the downloaded body, or rows the
 * server took. An editing session that finds it there and not on the server would send it again.
 */

const LOST = "qzxlosttext";
const MINE = "typed by me";
const startOf = (texts: string[]) => {
  const doc = new Y.Doc();
  writeContent(doc.getXmlFragment(DOCUMENT_FIELD), texts.map((text) => content.paragraph(null, text)) as ContentNode[]);
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
};

/** Page `id`, open in the editor, whose paragraph from a browser the server lost; its row that gives it back is unsent. */
async function lostText(id: string, pages: PageFrame[], launch: Parameters<World["launch"]>[0] = {}) {
  const w = await world(cleanup, pages);
  const before = startOf(["alpha"]);
  w.server.restore(id, before);
  const d = await w.launch(launch);
  if (!launch.realQueue) await d.download(id);
  const pane = d.open(id);
  await d.settle();
  const browser = author();
  browser.receive(before);
  w.server.restore(id, Y.mergeUpdates([before, browser.append(LOST)]));
  browser.destroy();
  await w.time.advance(PROBE_INTERVAL);
  await d.settle();
  expect(pane.text()).toEqual(["alpha", LOST]);
  w.fault.send = () => refuse(500, "internal");
  w.server.restore(id, before);
  await w.time.advance(PROBE_INTERVAL);
  await d.settle();
  expect(await d.rows(id)).toMatchObject([{ typed: "", server: true }]);
  return { w, d, pane, before };
}

/** The server answers again, and the open page has several probes and sends. */
async function run(w: World, d: Launch) {
  w.fault.send = undefined;
  d.drafts.sender.resume();
  for (let probe = 0; probe < 4; probe++) {
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    await d.send();
  }
}
const sentText = (w: World) => w.sent.some(({ update }) => Buffer.from(update).includes(LOST));

describe("the editor's Discard", () => {
  it.each(["the screen builds the session again, as it does", "the page is closed and opened again", "the app is killed and starts again"])(
    "does not let text the server lost come back: %s",
    async (then) => {
      const made = await lostText("p", [page("p")], { realQueue: true });
      const { w } = made;
      let { d, pane } = made;
      pane.type(MINE, 0);
      await d.settle();
      await d.drafts.discardEdits("p");
      if (then.startsWith("the screen")) d.sessions.session("p")!.retry();
      else if (then.startsWith("the page")) {
        pane.close();
        await d.settle();
        pane = d.open("p");
      } else {
        d.kill();
        d = await w.launch({ realQueue: true });
        pane = d.open("p");
      }
      await d.settle();
      expect(await scanFiles(d.replica, w.root, [LOST])).toEqual([]);
      await run(w, d);
      expect(paragraphs(w.server.doc("p"))).toEqual(["alpha"]);
      expect(sentText(w)).toBe(false);
      expect(pane.text()).toEqual(["alpha"]);
      expect(await d.rows()).toEqual([]);
      // The page takes edits again.
      pane.type(" and on");
      await run(w, d);
      expect(paragraphs(w.server.doc("p"))).toEqual(["alpha and on"]);
    },
  );

  it("does not send a deletion again that the server lost and this iPad was giving back", async () => {
    const w = await world(cleanup, [page("p")]);
    const before = startOf(["alpha", "beta"]);
    w.server.restore("p", before);
    const d = await w.launch({ realQueue: true });
    const pane = d.open();
    await d.settle();
    const browser = author();
    browser.receive(before);
    browser.doc.getXmlFragment(DOCUMENT_FIELD).delete(1, 1);
    w.server.restore("p", browser.state());
    browser.destroy();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(pane.text()).toEqual(["alpha"]);
    w.fault.send = () => refuse(500, "internal");
    w.server.restore("p", before);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(await d.rows()).toMatchObject([{ typed: "", server: true }]);
    await d.drafts.discardEdits("p");
    d.sessions.session("p")!.retry();
    await d.settle();
    await run(w, d);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "beta"]);
    expect(pane.text()).toEqual(["alpha", "beta"]);
  });

  it("offline, shows the page again once its body can be downloaded, and gives nothing back then", async () => {
    let online = true;
    const { w, d, pane } = await lostText("p", [page("p")], { realQueue: true, online: () => online });
    online = false;
    await d.drafts.discardEdits("p");
    d.sessions.session("p")!.retry();
    await d.settle();
    expect(d.sessions.session("p")!.state).toMatchObject({ status: "waiting" });
    online = true;
    d.queue!.wake();
    await d.settle();
    await run(w, d);
    expect(pane.text()).toEqual(["alpha"]);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha"]);
  });

  it("keeps the page's body on the iPad when nothing the server lost was among the rows", async () => {
    const w = await world(cleanup, [page("p")]);
    w.server.restore("p", startOf(["alpha"]));
    const d = await w.launch({ realQueue: true });
    const pane = d.open();
    await d.settle();
    w.fault.send = () => refuse(500, "internal");
    pane.type(MINE);
    await d.settle();
    d.setOnline(() => false);
    await d.drafts.discardEdits("p");
    d.sessions.session("p")!.retry();
    await d.settle();
    expect(pane.text()).toEqual(["alpha"]);
    expect(await scanFiles(d.replica, w.root, [MINE])).toEqual([]);
  });
});

describe("the recovery list's Discard", () => {
  const recent = { ...page("r1"), kind: "row", parentId: DB } as PageFrame;

  it.each(["access is checked again", "this iPad's request to trash the database is refused"])(
    "of typing does not let the text the server lost beside it come back: %s",
    async (how) => {
      const { w, d, pane, before } = await lostText("r1", [database(), recent]);
      pane.type(MINE, 0);
      await d.settle();
      pane.close();
      await d.settle();
      const projection = fakeProjection([schema, ...rowFrames(["r1"])]);
      projection.generation(w.server.generation);
      const model = new DatabaseReplica(d.replica, { ...projection.transport, session: async () => w.catalog.session });
      await model.follow(selection);
      expect(await model.refresh(selection)).toBe("current");
      // The row is no longer among the recently used pages the catalog lists: only its database shows it.
      await d.publish({ frames: [database()] });
      let refused = async (): Promise<unknown> => undefined;
      if (how === "access is checked again") await d.replica.write((tx) => markReset(tx, "grants_changed"));
      else refused = await requestTrash({ replica: d.replica, session: () => w.catalog.session, generation: () => w.catalog.generation }, DB);
      expect(await d.drafts.read("r1")).toMatchObject({ text: MINE, server: true });
      await d.drafts.discard("r1");
      expect(await scanFiles(d.replica, w.root, [LOST, MINE])).toEqual([]);
      await refused();
      w.server.restore("r1", before);
      await d.publish({ frames: [database(), recent] });
      await d.download("r1");
      const again = d.open("r1");
      await d.settle();
      await run(w, d);
      expect(paragraphs(w.server.doc("r1"))).toEqual(["alpha"]);
      expect(again.text()).toEqual(["alpha"]);
      expect(sentText(w)).toBe(false);
    },
  );

  // Held, such a page keeps the rows the server took, which its draft is edited on.
  it.each(["with a downloaded body", "without one"])("of a page created on this iPad does not let its own sent text come back that the server lost, %s", async (body) => {
    const w = await world(cleanup, [page("p")]);
    w.server.restore("p", startOf([""]));
    const d = await w.launch();
    if (body === "with a downloaded body") await d.download();
    await d.replica.write((tx) =>
      tx.run({ table: "document_drafts", key: "p" }, "INSERT INTO document_drafts(page_id, create_id, session, generation) VALUES ('p', 'create', ?, ?)", [
        w.catalog.session,
        w.catalog.generation,
      ]),
    );
    const release = d.drafts.retain("p");
    const pane = d.open();
    await d.settle();
    const before = w.server.snapshot("p").update;
    pane.type(LOST);
    await d.settle();
    await d.send();
    expect(w.server.text("p")).toContain(LOST);
    w.sent.length = 0;
    w.fault.send = () => refuse(500, "internal");
    w.server.restore("p", before);
    for (let probe = 0; probe < 2; probe++) {
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    expect(await d.rows()).toMatchObject([{ typed: "", server: true }]);
    pane.close();
    await release();
    await d.settle();
    await d.publish({ frames: [], trash: ["p"] });
    expect(await d.drafts.read("p")).toMatchObject({ text: "" });
    await d.drafts.discard("p");
    expect(await scanFiles(d.replica, w.root, [LOST])).toEqual([]);
    await d.publish({ frames: [page("p")], trash: [] });
    await d.download();
    const again = d.open();
    await d.settle();
    await run(w, d);
    expect(w.server.text("p")).not.toContain(LOST);
    expect(again.text().join()).not.toContain(LOST);
    expect(sentText(w)).toBe(false);
  });
});
