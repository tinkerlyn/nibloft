import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DatabaseReplica } from "../../../src/database/model/replica";
import { holdDocumentEdits, releaseDocumentEdits } from "../../../src/policy/document-access";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { markReset } from "../../../src/sync/catalog";
import type { PageFrame } from "../../../src/sync/types";
import { readSidebarSnapshot } from "../../../src/sync/view";
import { fakeProjection, selection } from "../../database/fixture";
import { page } from "../../downloads/fixtures";
import { refuse } from "./fake-server";
import { scanFiles, scanReplica } from "./replica-scan";
import { database, DB, requestTrash, rowFrames, schema } from "./row-fixture";
import { author, paragraphs, world, type Launch } from "./session-fixture";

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
 * Discard for a page with nothing unsent but text the server lost, with the editor itself on both sides: its session
 * finds the text missing on the server and journals it, and a later session of the same page would do so again from any
 * copy still stored. `hidden-typing.test.ts` has the other cases, with the row journaled by the test.
 */

const LOST = "qzxlosttext";

/** Database row `r1`, whose editor found a browser's paragraph missing on the server and could not send it back yet. */
async function lostRow() {
  const recent = { ...page("r1"), kind: "row", parentId: DB } as PageFrame;
  const w = await world(cleanup, [database(), recent]);
  const doc = new Y.Doc();
  writeContent(doc.getXmlFragment(DOCUMENT_FIELD), [content.paragraph(null, "alpha")] as ContentNode[]);
  const before = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  w.server.restore("r1", before);
  const d = await w.launch();
  await d.download("r1");
  const projection = fakeProjection([schema, ...rowFrames(["r1"])]);
  projection.generation(w.server.generation);
  const model = new DatabaseReplica(d.replica, { ...projection.transport, session: async () => w.catalog.session });
  await model.follow(selection);
  expect(await model.refresh(selection)).toBe("current");

  const pane = d.open("r1");
  await d.settle();
  const browser = author();
  browser.receive(before);
  w.server.restore("r1", Y.mergeUpdates([before, browser.append(LOST)]));
  browser.destroy();
  await w.time.advance(PROBE_INTERVAL);
  await d.settle();
  expect(pane.text()).toEqual(["alpha", LOST]);
  w.fault.send = () => refuse(500, "internal");
  w.server.restore("r1", before);
  await w.time.advance(PROBE_INTERVAL);
  await d.settle();
  pane.close();
  await d.settle();
  expect(await d.rows("r1")).toMatchObject([{ typed: "", server: true }]);
  // The row is no longer among the recently used pages the catalog lists: only its database shows it.
  await d.publish({ frames: [database()] });
  expect(await listed(d)).toEqual([]);

  /** The page is in view and open in the editor again, and the server answers; what the server then holds. */
  async function reopen() {
    w.fault.send = undefined;
    d.drafts.sender.resume();
    await d.publish({ frames: [database(), recent], trash: [] });
    if (!(await d.replica.read("SELECT 1 FROM download_pages WHERE page_id = 'r1'")).length) await d.download("r1");
    const again = d.open("r1");
    await d.settle();
    for (let probe = 0; probe < 4; probe++) {
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      await d.send();
    }
    expect(again.text()).toEqual(paragraphs(w.server.doc("r1")));
    again.close();
    await d.settle();
    return paragraphs(w.server.doc("r1"));
  }
  return { w, d, reopen };
}
const listed = async (d: Launch) => (await readSidebarSnapshot(d.replica)).tree.documentRecovery ?? [];

it.each(["access is checked again", "this iPad's request to trash the database waits, then is refused"])(
  "is not offered while the page's body, which has the text too, is on the iPad, and the text is given back: %s",
  async (how) => {
    const { w, d, reopen } = await lostRow();
    let refused = async (): Promise<unknown> => undefined;
    if (how === "access is checked again") await d.replica.write((tx) => markReset(tx, "grants_changed"));
    else refused = await requestTrash({ replica: d.replica, session: () => w.catalog.session, generation: () => w.catalog.generation }, DB);
    // The page may only be out of view for now.
    expect(await listed(d)).toEqual([]);
    expect(await d.drafts.read("r1")).toBeUndefined();
    await d.drafts.discard("r1");
    expect(await d.rows("r1")).toHaveLength(1);
    await refused();
    expect(await reopen()).toEqual(["alpha", LOST]);
  },
);

it("is final once the page is held: the text is in no file, and is not sent when the page is back and open in the editor", async () => {
  const { w, d, reopen } = await lostRow();
  await d.publish({ frames: [], trash: [DB] });
  expect(await listed(d)).toEqual(["r1"]);
  expect(await d.drafts.read("r1")).toEqual({ text: "", issue: "gone", edits: true, server: true });
  expect(await scanReplica(d.replica, [LOST])).toEqual(["document_updates.bytes"]);
  await d.drafts.discard("r1");
  expect(await listed(d)).toEqual([]);
  expect(await scanFiles(d.replica, w.root, [LOST])).toEqual([]);
  expect(await reopen()).toEqual(["alpha"]);
});

it("is neither listed nor discarded while the page's edits are locked, and is given back once the lock ends", async () => {
  const { w, d, reopen } = await lostRow();
  await d.publish({ frames: [], trash: [DB] });
  expect(await listed(d)).toEqual(["r1"]);
  await d.replica.write((tx) => holdDocumentEdits(tx, { pageId: "r1", workspaceId: "w", databaseId: DB }, w.catalog.generation));
  expect(await listed(d)).toEqual([]);
  expect(await d.drafts.read("r1")).toBeUndefined();
  await expect(d.drafts.discard("r1")).rejects.toMatchObject({ code: "forbidden" });
  expect(await scanReplica(d.replica, [LOST])).toEqual(["document_updates.bytes"]);
  await d.replica.write((tx) => releaseDocumentEdits(tx, "r1"));
  expect(await reopen()).toEqual(["alpha", LOST]);
});
