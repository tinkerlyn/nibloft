import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { documentEditHolds, holdDocumentEdits, releaseDocumentEdits } from "../../../src/policy/document-access";
import { attachFilePolicies } from "../../../src/policy/file-access";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { purgeHeldDocumentCaches } from "../../../src/sync/catalog";
import { saveBody } from "../../search/fixtures";
import { author, paragraphs, world, type Launch, type World } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));
vi.setConfig({ testTimeout: 30_000 }); // Each test runs the editor against a server, a second or more each, and longer on a busy machine.

/**
 * Edits of a page whose access ended are locked (`document_edit_holds`): kept as they are, and not shown, sent or
 * discarded. Here for the writes that a read of the server's state makes beside the person's typing: the repair stored
 * with a read or with a newer body, and typing that becomes recovery text because its place is gone.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const lock = (w: World, d: Launch) => d.replica.write((tx) => holdDocumentEdits(tx, { pageId: "p", workspaceId: "w" }, w.catalog.generation));
const unlock = (d: Launch) => d.replica.write((tx) => releaseDocumentEdits(tx, "p"));

/** Everything the replica keeps of the page's unsent work, and what it stored of the page beside it. */
async function kept(d: Launch) {
  const tables = ["document_updates", "document_edits", "sync_detached_updates", "document_personal_origins"];
  return Promise.all(tables.map((table) => d.replica.read(`SELECT * FROM ${table} WHERE page_id = 'p' ORDER BY rowid`)));
}

/**
 * A shared space. The iPad types "Mine " before "Mid line", unsent and offline, and a browser joins Mid into "Alpha line":
 * the read or body that brings the join makes the page's repair carry the typing along.
 */
async function joined(owned = false) {
  const w = await world(cleanup, undefined, { team: true });
  const web = author(2);
  cleanup.push(async () => web.destroy());
  const lines = web.doc.getXmlFragment(DOCUMENT_FIELD);
  const save = (change: () => void) => {
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(change);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  save(() => writeContent(lines, ["Alpha line", "Mid line"].map((line) => content.paragraph(null, line))));
  const d = await w.launch();
  if (owned) {
    const own = { refuses: () => false, hasDeadline: () => false, permits: () => true, confirmsWorkspaceOwnership: () => true, confirmsAccount: () => true };
    attachFilePolicies(d.replica, own as never);
  }
  await d.download();
  const pane = d.open();
  await d.settle();
  d.setOnline(() => false);
  d.sendContext.online = () => false;
  expect(pane.insert(1, 0, "Mine ").status).toBe("applied");
  await d.settle();
  const join = () =>
    save(() => {
      const first = (lines.get(0) as Y.XmlElement).get(0) as Y.XmlText;
      first.insert(first.length, " Mid line");
      lines.delete(1, 1);
    });
  async function online() {
    d.setOnline(() => true);
    d.sendContext.online = () => d.alive();
    for (let i = 0; i < 4; i++) {
      d.drafts.sender.resume();
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
  }
  return { w, d, pane, join, online };
}

describe("while the page's edits are locked", () => {
  it("a newer body changes none of them, and they are sent once the lock ends", async () => {
    const { w, d, pane, join, online } = await joined();
    pane.close();
    await d.settle();
    await lock(w, d);
    const before = await kept(d);
    join();
    await d.download();
    expect(await kept(d)).toEqual(before);
    expect(before[1]).toMatchObject([{ typed: "Mine " }]);
    await online();
    expect(w.sent).toEqual([]);
    expect(await kept(d)).toEqual(before);

    await unlock(d);
    d.open();
    await d.settle();
    await online();
    const page = paragraphs(w.server.doc("p")).join("|");
    expect(`${page}#${(await d.recovered()) ?? ""}`.split("Mine ")).toHaveLength(2);
    expect(await d.rows()).toEqual([]);
  });

  it.each(["before the read is stored", "between a write that failed and the second try"])(
    "a read the page applied stores neither itself nor its repair when the lock comes %s, and the typing stays",
    async (when) => {
      const { w, d, join, online } = await joined();
      const before = await kept(d);
      const journal = d.drafts.journal as unknown as { queueRead: (...args: unknown[]) => Promise<void> };
      const queueRead = journal.queueRead.bind(journal);
      let locked: Promise<unknown> | undefined;
      let entries = 0;
      journal.queueRead = (...args) => {
        entries += (args[2] as unknown[]).length;
        if (when.startsWith("before")) locked ??= lock(w, d);
        else if (!locked) {
          const write = d.replica.write.bind(d.replica);
          vi.spyOn(d.replica, "write").mockImplementationOnce(async () => {
            locked = write((tx) => holdDocumentEdits(tx, { pageId: "p", workspaceId: "w" }, w.catalog.generation));
            await locked;
            throw new Error("disk I/O error");
          });
        }
        return queueRead(...args);
      };
      join();
      d.setOnline(() => true);
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(entries).toBeGreaterThan(0);
      await locked;
      expect(await d.replica.read(`SELECT page_id FROM ${documentEditHolds}`)).toEqual([{ page_id: "p" }]);
      expect(await kept(d)).toEqual(before);
      expect(d.sessions.session("p")!.state.status).toBe("ended");
      await online();
      expect(w.sent).toEqual([]);
      expect(await kept(d)).toEqual(before);

      await unlock(d);
      await d.settle();
      await online();
      expect(paragraphs(w.server.doc("p")).join("|").split("Mine ")).toHaveLength(2);
      expect(await d.rows()).toEqual([]);
    },
  );

  it("the page's edits go on waiting for a smaller page: the screen's look at them does not end that", async () => {
    const { w, d } = await joined();
    vi.spyOn(d.drafts.sender, "waitsForSmallerPage").mockReturnValue(true);
    const forget = vi.spyOn(d.drafts.sender, "forget");
    expect(await d.drafts.editorBlock("p")).toMatchObject({ unsentTooLarge: true });
    await lock(w, d);
    expect(await d.drafts.editorBlock("p")).toBeUndefined();
    expect(await d.drafts.editorServerRows("p")).toBe(false);
    expect(forget).not.toHaveBeenCalled();
  });
});

describe("typing whose place is gone, in recovery text", () => {
  /** The body the typing was made on is gone, so nothing carries it to the browser's copy of the line. */
  const forgetBody = (d: Launch) => d.replica.write((tx) => tx.run({ table: "download_pages", key: "p" }, "DELETE FROM download_pages WHERE page_id = 'p'"));
  const recovered = (d: Launch) => d.replica.read("SELECT personal_recovery FROM sync_detached_updates WHERE page_id = 'p'");

  it.each([
    ["a newer body", true],
    ["a newer body", false],
    ["the page's next build", true],
    ["the page's next build", false],
  ] as const)("found by %s, is the account's own only when the typing was (own space: %s)", async (by, own) => {
    const { w, d, pane, join } = await joined(own);
    expect((await kept(d))[3]).toHaveLength(own ? 1 : 0);
    pane.close();
    await d.settle();
    join();
    await forgetBody(d);
    if (by === "a newer body") await d.download();
    else {
      // As a build before this one stored it, without the rebuild.
      const { update } = w.server.snapshot("p");
      await d.replica.write((tx) => saveBody(tx, "p", update, w.catalog.generation));
      expect(await d.recovered()).toBeUndefined();
      d.open();
      await d.settle();
    }
    expect(await d.recovered()).toBe("Mine ");
    expect(await recovered(d)).toEqual([{ personal_recovery: own ? 1 : 0 }]);
    // Access ends: what was typed in a shared space is locked with the rest, in either form.
    await lock(w, d);
    expect(await d.recovered()).toBeUndefined();
    expect((await d.drafts.read("p"))?.text).toBeUndefined();
  });
});

describe("Discard", () => {
  it("leaves nothing of what it deleted, the record of the space it was typed in included", async () => {
    const { d, pane } = await joined(true);
    expect((await kept(d))[3]).toMatchObject([{ page_id: "p", workspace_id: "w" }]);
    await d.drafts.discardEdits("p");
    d.sessions.session("p")!.retry();
    await d.settle();
    const [updates, edits, text, origins] = await kept(d);
    expect([edits, text, origins]).toEqual([[], [], []]);
    expect((updates as { acknowledged: number }[]).filter(({ acknowledged }) => !acknowledged)).toEqual([]);
    // What is typed next is the account's own again.
    pane.type(" next");
    await d.settle();
    expect((await kept(d))[3]).toHaveLength(1);
  });

  it("changes nothing of a locked page, and keeps the record while recovery text of the page is left", async () => {
    const { w, d, pane, join } = await joined(true);
    await lock(w, d);
    const before = await kept(d);
    await expect(d.drafts.discardEdits("p")).rejects.toMatchObject({ code: "forbidden" });
    await expect(d.drafts.discard("p")).rejects.toMatchObject({ code: "forbidden" });
    expect(await kept(d)).toEqual(before);
    await unlock(d);
    pane.close();
    await d.settle();
    join();
    await d.replica.write((tx) => tx.run({ table: "download_pages", key: "p" }, "DELETE FROM download_pages WHERE page_id = 'p'"));
    await d.download();
    expect(await d.recovered()).toBe("Mine ");
    await d.drafts.discardEdits("p");
    expect((await kept(d)).map((rows) => rows.length).slice(1)).toEqual([0, 1, 1]);
    await d.drafts.discard("p");
    expect((await kept(d)).map((rows) => rows.length).slice(1)).toEqual([0, 0, 0]);
  });
});

/** The iPad joins "Mid line" into "Alpha line" offline and closes the page; a browser types at the end of "Mid line". */
async function joinedHere(strict: boolean) {
  const w = await world(cleanup, undefined, { team: true, strict });
  const web = author(2);
  cleanup.push(async () => web.destroy());
  const lines = web.doc.getXmlFragment(DOCUMENT_FIELD);
  const save = (change: () => void) => {
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(change);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  save(() => writeContent(lines, ["Alpha line", "Mid line"].map((line) => content.paragraph(null, line))));
  const d = await w.launch();
  await d.download();
  const pane = d.open();
  await d.settle();
  d.setOnline(() => false);
  d.sendContext.online = () => false;
  expect(pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("applied");
  await d.settle();
  pane.close();
  await d.settle();
  const browserTypes = () =>
    save(() => {
      const mid = (lines.get(1) as Y.XmlElement).get(0) as Y.XmlText;
      mid.insert(mid.length, " typed since");
    });
  const connect = async () => {
    d.setOnline(() => true);
    d.sendContext.online = () => d.alive();
    d.drafts.sender.resume();
    await d.send();
    await d.settle();
  };
  return { w, d, browserTypes, connect };
}

// A lock takes the page's stored body away and keeps its unsent edits. Unlocked, they are sent before anything downloads
// the body again: the sender then opens them on the server's state, as a session would on the new body.
it.each([true, false])("a join sent after a lock took the page's body away keeps what a browser typed into the joined line (strict: %s)", async (strict) => {
  const { w, d, browserTypes, connect } = await joinedHere(strict);
  await lock(w, d);
  await d.replica.write((tx) => purgeHeldDocumentCaches(tx, ["p"], 0));
  expect(await d.replica.read("SELECT 1 FROM download_pages")).toEqual([]);
  expect((await kept(d))[1]).toHaveLength(1);
  browserTypes();
  await unlock(d);
  await connect();
  expect(paragraphs(w.server.doc("p"))).toEqual(["Alpha lineMid line typed since"]);
  expect(await d.rows()).toEqual([]);
  expect(await d.recovered()).toBeUndefined();
  expect(d.strictCounts().fallbacks).toMatchObject({ unaccounted: 0 });
});

// At launch, and after the connection changed, nothing may leave until the policy was read again. A pass that tried its
// read all the same went round without a pause, and each time took one of the requests the page may make in a minute.
it("asks nothing and uses up no request while the policy is not read yet, and sends at once when it is", async () => {
  const { w, d, browserTypes, connect } = await joinedHere(true);
  let read = false;
  const policy = { refuses: () => false, hasDeadline: () => true, permits: (_session: string, _scope: string, replay: boolean) => read || !replay };
  attachFilePolicies(d.replica, policy as never);
  browserTypes();
  const take = vi.spyOn(d.drafts.requests, "take");
  await connect();
  await w.time.advance(1_000);
  await d.settle();
  expect(take).not.toHaveBeenCalled();
  expect(w.sent).toEqual([]);

  read = true;
  await d.send();
  await d.settle();
  expect(w.sent).not.toEqual([]);
  expect(await d.rows()).toEqual([]);
  expect(paragraphs(w.server.doc("p"))).toEqual(["Alpha lineMid line typed since"]);
});
