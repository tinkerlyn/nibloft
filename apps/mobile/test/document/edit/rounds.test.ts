import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { AccountRecovery, type RecoveryIntent } from "../../../src/account/recovery/flow";
import { ConnectionError } from "../../../src/connection/errors";
import { serverStateFirst } from "../../../src/document/edit/access";
import { markDispatched, prependDocumentEdit } from "../../../src/document/edit/journal";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import type { SessionState } from "../../../src/document/edit/session";
import type { Edit } from "../../../src/document/input/protocol";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { finishSearchPurges } from "../../../src/search/indexing";
import { SidebarEdits } from "../../../src/sidebar/edits";
import { appendDocumentUpdate } from "../../../src/storage";
import { SyncEngine, type SyncTransport } from "../../../src/sync";
import { identity, page } from "../../downloads/fixtures";
import { refuse } from "./fake-server";
import { scanFiles, scanReplica } from "./replica-scan";
import { filesNow } from "./row-fixture";
import { author, occurrences, paragraphs, world, type Launch, type TestPane, type World } from "./session-fixture";
import { emptyRecord } from "../../../src/document/edit/record";
import { untold } from "./record-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

/**
 * Unsent rows meeting a server whose state changed under them: typing merged with typing nothing can place, a stored
 * row nothing can place, the refusal count across signing in again, the order of the rows at a refusal, and what the
 * server lost with the editor closed (the README, "Missing dependencies", "Merging", "Server loss" and "Set-aside rows").
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const p = (value: string) => content.paragraph(null, value);

function seed(w: World, body: readonly ContentNode[], pageId = "p") {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  w.server.web(pageId, Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

/** A browser on the page: it starts from the server's copy and saves each change through the server. */
function browser(w: World, pageId = "p") {
  const web = author();
  cleanup.push(async () => web.destroy());
  web.receive(w.server.snapshot(pageId).update);
  return {
    append: (value: string) => w.server.web(pageId, web.append(value)),
    /** Deletes the paragraph at `index`. */
    remove(index: number) {
      const before = Y.encodeStateVector(web.doc);
      web.doc.getXmlFragment(DOCUMENT_FIELD).delete(index, 1);
      w.server.web(pageId, Y.encodeStateAsUpdate(web.doc, before));
    },
    insert: (index: number, offset: number, value: string) => w.server.web(pageId, web.insert(index, offset, value)),
    /** Everything this browser holds, saved again. */
    sendAll: () => w.server.web(pageId, web.state()),
    doc: web.doc,
  };
}

async function opened(body: readonly ContentNode[] = [p("alpha")], strict = false) {
  const w = await world(cleanup, undefined, { strict });
  seed(w, body);
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  return { w, d, a };
}

const state = (d: Launch, pageId = "p"): SessionState | undefined => d.sessions.session(pageId)?.state;
const text = (w: World, pageId = "p") => paragraphs(w.server.doc(pageId));
const failing = () => refuse(500, "internal");
const sends = (w: World) => w.log.filter(({ kind }) => kind === "send").length;
const EDITABLE = { status: "open", readOnly: null };
const INCOMPLETE = { status: "open", readOnly: "incomplete" };

/** Sending passes, each with the round's longest wait after it. */
async function rounds(w: World, d: Launch, count = 5) {
  for (let i = 0; i < count; i++) {
    await d.send();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  }
}

/** The page goes to the trash and comes back: the hold purges the body and the remote rows and keeps the unsent rows. */
async function throughTheTrash(w: World, d: Launch, before: Uint8Array) {
  await d.publish({ frames: [], trash: ["p"] });
  await d.settle();
  w.server.restore("p", before);
  await d.publish({ frames: [page("p")], trash: [] });
  await d.download();
  await d.settle();
}

/** The iPad signs in again: the same restore generation, a new catalog session. */
async function signInAgain(d: Launch) {
  await d.publish({ session: "session-2" });
  await d.settle();
}

/** Kills the launch before its `point`th write from now starts, or once that write has committed. Counts its writes. */
function killAtWrite(d: Launch, point: number, when: "before" | "after") {
  const write = d.replica.write.bind(d.replica);
  const count = { writes: 0 };
  d.replica.write = ((run: Parameters<typeof write>[0]) => {
    count.writes++;
    const mine = count.writes === point;
    if (mine && when === "before") d.kill();
    const result = write(run);
    if (mine && when === "after") void result.then(d.kill, d.kill);
    return result;
  }) as typeof d.replica.write;
  return count;
}

/**
 * A build's unsent rows merge into one before they are sent, and a row nothing can place is recovered whole. Keeping
 * rows apart where a later one builds on text the earlier ones do not was built and taken out again (the README,
 * "Merging"): the tests of a deletion and the text it goes with below are the cases it lost or doubled text in.
 */
describe("typing merged with typing nothing can place", () => {
  /** Past the undo manager's capture window (500 ms of real time), so that the next edit is an undo step of its own. */
  const nextUndoStep = () => new Promise((resolve) => setTimeout(resolve, 520));

  /** "alpha bravo" and "keep", with the browser's " web" typed after `after` (a paragraph and an offset in it), as the iPad shows it. */
  async function besideTheBrowser(strict = false, ...after: [index: number, offset: number][]) {
    const { w, d, a } = await opened([p("alpha bravo"), p("keep")], strict);
    const before = w.server.snapshot("p").update;
    const web = browser(w);
    for (const [index, offset] of after.length ? after : [[0, 5] as [number, number]]) web.insert(index, offset, " web");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    let online = false;
    d.setOnline(() => online);
    return {
      w,
      d,
      a,
      online: (value: boolean) => (online = value),
      /** The server and the iPad's copy lose what the browser typed; then the rows are sent until the rounds end. */
      async refused() {
        await throughTheTrash(w, d, before);
        w.fault.send = undefined;
        online = true;
        d.drafts.sender.resume();
        await rounds(w, d, 6);
        expect(await d.rows()).toEqual([]);
        return { page: text(w), recovered: await d.recovered() };
      },
      before,
    };
  }

  // The decided limit (the README, "Not yet supported"): " x" had its place on the page and leaves it with " typed".
  it("becomes recovery text whole: each typed character once, and none on the page", async () => {
    const { w, d, a } = await opened();
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    let online = false;
    d.setOnline(() => online);
    expect(a.type(" x", 0).status).toBe("applied");
    await d.settle();
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    await throughTheTrash(w, d, before);
    online = true;
    d.drafts.sender.resume();
    await rounds(w, d);
    expect(await d.rows()).toEqual([]);
    expect(text(w)).toEqual(["alpha"]);
    expect(await d.recovered()).toBe(" x typed");
    expect(state(d)).toEqual(EDITABLE);
  });

  for (const strict of [false, true]) {
    describe(strict ? "with strict sends" : "with plain sends", () => {
      it("keeps a word of the server's that was deleted and brought back with undo", async () => {
        const { a, d, refused } = await besideTheBrowser(strict);
        expect(a.remove(0, "alpha web".length, "alpha web bravo".length).status).toBe("applied");
        await d.settle();
        expect(a.undo().status).toBe("applied");
        await d.settle();
        expect(a.text()).toEqual(["alpha web bravo", "keep"]);
        expect(await refused()).toEqual({ page: ["alpha bravo", "keep"], recovered: undefined });
      });

      it("keeps the person's typing that was deleted with it and brought back with undo", async () => {
        const { a, d, refused } = await besideTheBrowser(strict);
        expect(a.type(" mine", 0).status).toBe("applied");
        await d.settle();
        await nextUndoStep();
        expect(a.remove(0, "alpha web".length, "alpha web bravo mine".length).status).toBe("applied");
        await d.settle();
        expect(a.undo().status).toBe("applied");
        await d.settle();
        expect(a.text()).toEqual(["alpha web bravo mine", "keep"]);
        expect(await refused()).toEqual({ page: ["alpha bravo", "keep"], recovered: " mine" });
      });

      it("keeps it after a restore from a backup too", async () => {
        const { w, d, a, online, before } = await besideTheBrowser(strict);
        expect(a.type(" mine", 0).status).toBe("applied");
        await d.settle();
        await nextUndoStep();
        expect(a.remove(0, "alpha web".length, "alpha web bravo mine".length).status).toBe("applied");
        await d.settle();
        expect(a.undo().status).toBe("applied");
        await d.settle();
        w.server.restore("p", before);
        w.server.restoreGeneration("restored");
        online(true);
        d.drafts.sender.resume();
        await d.send();
        await d.publish({ generation: "restored" });
        await d.download();
        await d.settle();
        await rounds(w, d, 6);
        expect(await d.rows()).toEqual([]);
        expect({ page: text(w), recovered: await d.recovered() }).toEqual({ page: ["alpha bravo", "keep"], recovered: " mine" });
      });
    });
  }

  it("keeps a word brought back with undo behind typing whose request failed", async () => {
    const { w, d, a, online, refused } = await besideTheBrowser();
    w.fault.send = failing;
    online(true);
    expect(a.type(" mine", 1).status).toBe("applied");
    await d.settle();
    await d.send();
    online(false);
    await nextUndoStep();
    expect(a.remove(0, "alpha web".length, "alpha web bravo".length).status).toBe("applied");
    await d.settle();
    expect(a.undo().status).toBe("applied");
    await d.settle();
    expect((await d.rows()).map(({ typed, dispatched }) => [typed, dispatched])).toEqual([
      [" mine", true],
      ["", false],
      ["", false],
    ]);
    expect(await refused()).toEqual({ page: ["alpha bravo", "keep mine"], recovered: undefined });
  });

  // Known fault (the README, "Not yet supported"), to fix before the editor is switched on: the deletion and the copy that
  // undo makes stay two rows when the merge cannot tell whose the deletion is, a row of deletions only that is the first
  // unsent one or the first of its opening, when a request comes between the two, and when a restore comes before the send
  // that would merge them. The deletion is placed, and the copy, a row without typed text that builds on the browser's
  // word, goes.
  it.fails.each([
    "as the first unsent edit",
    "in a later opening of the page",
    "after the deletion's request failed",
    "before a restore from a backup",
  ] as const)("FAULT: keeps a word deleted and brought back with undo %s", async (when) => {
    const { w, d, a, online, refused, before } = await besideTheBrowser();
    // The paragraph has its edit stamp from here on, so that the deletion's row holds nothing but the deletion.
    expect(a.insert(0, 0, "x ").status).toBe("applied");
    await d.settle();
    let pane = a;
    if (when === "as the first unsent edit") {
      online(true);
      await d.send();
      await d.settle();
      online(false);
      expect(await d.rows()).toEqual([]);
      await nextUndoStep();
    }
    if (when === "in a later opening of the page") {
      a.close();
      await d.settle();
      pane = d.open();
      await d.settle();
    }
    expect(pane.remove(0, "x alpha web".length, "x alpha web bravo".length).status).toBe("applied");
    await d.settle();
    if (when === "after the deletion's request failed") {
      w.fault.send = failing;
      online(true);
      await d.send();
      online(false);
    }
    expect(pane.undo().status).toBe("applied");
    await d.settle();
    expect(pane.text()[0]).toContain("alpha web bravo");
    if (when === "before a restore from a backup") {
      w.server.restore("p", before);
      w.server.restoreGeneration("restored");
      await d.publish({ generation: "restored" });
      await d.download();
      online(true);
      d.drafts.sender.resume();
      await rounds(w, d, 6);
      expect(await d.rows()).toEqual([]);
      expect(text(w)[0]).toContain("alpha bravo");
    } else expect((await refused()).page[0]).toContain("alpha bravo");
  });

  it("keeps a word brought back with undo after typing over it", async () => {
    const { d, a, refused } = await besideTheBrowser();
    const block = a.view!.blocks[0]!.ref;
    const range = { from: { block, offset: "alpha web ".length }, to: { block, offset: "alpha web bravo".length } };
    expect(a.edit({ type: "replace", range, text: "mine" }).status).toBe("applied");
    await d.settle();
    await nextUndoStep();
    expect(a.undo().status).toBe("applied");
    await d.settle();
    expect(a.text()).toEqual(["alpha web bravo", "keep"]);
    expect(await refused()).toEqual({ page: ["alpha bravo", "keep"], recovered: undefined });
  });

  // The recovery text holds what was typed and what was pasted, each as it was journaled: " mine" is in both.
  it("shows text that was cut and pasted elsewhere in the recovery text, and not on the page", async () => {
    const { d, a, refused } = await besideTheBrowser();
    expect(a.type(" mine", 0).status).toBe("applied");
    await d.settle();
    expect(a.remove(0, "alpha".length, "alpha web bravo mine".length).status).toBe("applied");
    await d.settle();
    expect(a.paste(" web bravo mine").status).toBe("applied");
    await d.settle();
    expect(a.text()).toEqual(["alpha", "keep web bravo mine"]);
    expect(await refused()).toEqual({ page: ["alpha bravo", "keep"], recovered: " mine web bravo mine" });
  });

  // Every pass while the server fails dispatches a row of its own, so these rows do not merge. The copy that undo makes
  // of " mine" is in a row without typed text, and the only one: a deletion behind it that nothing can place, and that
  // names a part of it, takes nothing of it off the page.
  it("keeps typing brought back with undo when nothing can place a later deletion of a part of it", async () => {
    const { w, d, a } = await opened([p("alpha"), p("keep")]);
    const before = w.server.snapshot("p").update;
    w.fault.send = failing;
    const pass = async () => {
      await d.settle();
      d.drafts.sender.resume();
      await d.send();
      await nextUndoStep();
    };
    expect(a.type(" mine more", 0).status).toBe("applied");
    await pass();
    expect(a.remove(0, "alpha".length, "alpha mine more".length).status).toBe("applied");
    await pass();
    expect(a.undo().status).toBe("applied");
    await pass();
    // The highest client ID, so that the browser's words go behind the iPad's, whatever its own ID is.
    const web = author(2 ** 32 - 1);
    cleanup.push(async () => web.destroy());
    web.receive(before);
    w.server.web("p", web.insert(0, "alpha".length, " web"));
    w.server.web("p", web.insert(1, "keep".length, " web"));
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["alpha mine more web", "keep web"]);
    expect(a.type(" Y", 1).status).toBe("applied");
    await pass();
    expect(a.remove(0, "alpha mine".length, "alpha mine more web".length).status).toBe("applied");
    await pass();
    expect(a.text()).toEqual(["alpha mine", "keep web Y"]);
    await throughTheTrash(w, d, before);
    w.fault.send = undefined;
    d.drafts.sender.resume();
    await rounds(w, d, 6);
    expect(await d.rows()).toEqual([]);
    expect({ page: text(w), recovered: await d.recovered() }).toEqual({ page: ["alpha mine more", "keep"], recovered: " Y" });
  }, 20_000);

  // Two openings of the page: the rows of one do not merge with the other's. The second cuts what the first typed and
  // pastes it behind the browser's word: the typing and its deletion go to the page, the copy to the recovery text. When
  // the first opening also typed behind that word, its typing goes there whole, " mine" as typed and as pasted.
  it.each([
    [false, " mine"],
    [true, " mine far mine"],
  ])("does not show typing of an earlier opening on the page too after cut and paste (typing nothing can place next to it: %s)", async (far, recovered) => {
    const { d, a, refused } = await besideTheBrowser(false, [1, "keep".length]);
    expect(a.type(" mine", 0).status).toBe("applied");
    if (far) expect(a.type(" far", 1).status).toBe("applied");
    await d.settle();
    a.close();
    await d.settle();
    const b = d.open();
    await d.settle();
    expect(b.remove(0, "alpha bravo".length, "alpha bravo mine".length).status).toBe("applied");
    await d.settle();
    expect(b.paste(" mine").status).toBe("applied");
    await d.settle();
    expect(b.text()).toEqual(["alpha bravo", far ? "keep web far mine" : "keep web mine"]);
    expect(await refused()).toEqual({ page: ["alpha bravo", "keep"], recovered });
  });

  // Why a refused row is never cut into the part the server can place and the rest: Backspace at the start of "Beta"
  // deletes the paragraph and writes its text at the end of the lost one, in one row. The deletion alone could be
  // placed, and "Beta" would be nowhere.
  it("recovers a row whole: a join into lost text leaves the joined paragraph on the page", async () => {
    const w = await world(cleanup);
    seed(w, [p("alpha"), p("Beta")]);
    const d = await w.launch();
    await d.download();
    const a = d.open();
    await d.settle();
    const before = w.server.snapshot("p").update;
    const web = author();
    cleanup.push(async () => web.destroy());
    web.receive(before);
    let update: Uint8Array | undefined;
    web.doc.once("update", (value: Uint8Array) => (update = value));
    const added = new Y.XmlElement("paragraph");
    added.insert(0, [new Y.XmlText("unsaved")]);
    web.doc.getXmlFragment(DOCUMENT_FIELD).insert(1, [added]);
    w.server.web("p", update!);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["alpha", "unsaved", "Beta"]);
    let online = false;
    d.setOnline(() => online);
    const join: Edit = { type: "joinBackward", at: { block: a.view!.blocks[2]!.ref, offset: 0 } };
    expect(a.edit(join).status).toBe("applied");
    await d.settle();
    expect(a.text()).toEqual(["alpha", "unsavedBeta"]);
    await throughTheTrash(w, d, before);
    online = true;
    d.drafts.sender.resume();
    await rounds(w, d);
    expect(await d.rows()).toEqual([]);
    expect(text(w)).toEqual(["alpha", "Beta"]);
    expect(await d.recovered()).toBeUndefined();
  });
});

describe("a stored row of the server's that nothing can place", () => {
  /**
   * The iPad's stored body holds the browser's "unsaved", and a remote row the " web" typed into it; the server loses
   * both, and a newer body without them replaces the old one while the session cannot ask the server. The remote row
   * stays, and no copy holds what it builds on. The editor is closed. `own`: the row is the iPad's own " mine" instead,
   * which the server accepted before it lost it.
   */
  async function setAside(own = false, strict = false) {
    const { w, d, a } = await opened(undefined, strict);
    const before = w.server.snapshot("p").update;
    const web = browser(w);
    web.append("unsaved");
    await d.download();
    await d.settle();
    if (own) {
      expect(a.type(" mine", 1).status).toBe("applied");
      await d.settle();
      await d.send();
    } else {
      web.insert(1, "unsaved".length, " web");
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    const whole = w.server.snapshot("p").update;
    const ipad = d.documents.get("p")!().clientID;
    expect(a.text()).toEqual(["alpha", own ? "unsaved mine" : "unsaved web"]);
    expect(text(w)).toEqual(a.text());
    w.fault.changes = failing;
    w.fault.snapshot = failing;
    w.server.restore("p", before);
    await d.download();
    await d.settle();
    a.close();
    await d.settle();
    w.fault.changes = undefined;
    w.fault.snapshot = undefined;
    expect(await origins(d)).toEqual([own ? "local:1" : "remote:1"]);
    return {
      w,
      d,
      web,
      before,
      /** Everything the server held before the loss. */
      whole,
      /** Another replica sends back "unsaved" alone, as it was before " web" or " mine" was typed into it. */
      sendUnsaved() {
        const full = new Y.Doc({ gc: false });
        Y.applyUpdate(full, whole);
        const until = Y.snapshot(full);
        if (own) until.sv.delete(ipad);
        else until.sv.set(web.doc.clientID, until.sv.get(web.doc.clientID)! - " web".length);
        const earlier = Y.createDocFromSnapshot(full, until);
        w.server.web("p", Y.encodeStateAsUpdate(earlier));
        full.destroy();
        earlier.destroy();
      },
    };
  }
  const origins = async (d: Launch) => (await d.allRows()).map(({ origin, acknowledged }) => `${origin}:${acknowledged}`);

  it("opens read-only until one read of the server's state is stored and applied, then takes edits; the row stays, and a relaunch does the same", async () => {
    const { w, d } = await setAside();
    w.fault.snapshot = failing;
    const b = d.open();
    await d.settle();
    expect(state(d)).toEqual(INCOMPLETE);
    expect(b.type("early", 0)).toMatchObject({ status: "refused", reason: "read-only" });
    w.fault.snapshot = undefined;
    // The next poll reads again.
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(state(d)).toEqual(EDITABLE);
    expect(b.text()).toEqual(["alpha"]);
    expect(b.type(" one", 0).status).toBe("applied");
    await d.settle();
    await d.send();
    expect(text(w)).toEqual(["alpha one"]);
    expect((await origins(d)).filter((row) => row.startsWith("remote"))).toEqual(["remote:1"]);
    d.kill();
    const e = await w.launch();
    const c = e.open();
    await e.settle();
    expect(state(e)).toEqual(EDITABLE);
    expect(c.text()).toEqual(["alpha one"]);
    expect(c.type(" two", 0).status).toBe("applied");
    await e.settle();
    await e.send();
    expect(text(w)).toEqual(["alpha one two"]);
    expect((await origins(e)).filter((row) => row.startsWith("remote"))).toEqual(["remote:1"]);
  });

  it("stays read-only offline, and with the typing nothing can place until the refusal rounds end", async () => {
    const { w, d } = await setAside();
    const offline = () => new ConnectionError("offline");
    w.fault.changes = offline;
    w.fault.snapshot = offline;
    const b = d.open();
    await d.settle();
    await w.time.advance(PROBE_INTERVAL * 3);
    await d.settle();
    expect(state(d)).toEqual(INCOMPLETE);
    w.fault.changes = undefined;
    w.fault.snapshot = undefined;
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(state(d)).toEqual(EDITABLE);
    b.close();
    await d.settle();
    // Typing that builds on the row: an unsent row nothing can place keeps the page read-only, as before.
    const ghost = author();
    cleanup.push(async () => ghost.destroy());
    ghost.receive(w.server.snapshot("p").update);
    ghost.append("ghost");
    await d.drafts.journal.queue({
      pageId: "p",
      session: w.catalog.session,
      generation: w.catalog.generation,
      update: ghost.extend(1, " typed"),
      typed: " typed",
      record: untold(" typed"),
    });
    d.open();
    await d.settle();
    expect(state(d)).toEqual(INCOMPLETE);
    await rounds(w, d);
    expect(await d.recovered()).toBe(" typed");
    expect(state(d)).toEqual(EDITABLE);
  });

  it("shows the row's text once the text it builds on comes back, and sends it when the server lacks it", async () => {
    const { w, d, sendUnsaved } = await setAside();
    const b = d.open();
    await d.settle();
    expect(state(d)).toEqual(EDITABLE);
    sendUnsaved();
    expect(text(w)).toEqual(["alpha", "unsaved"]);
    for (let i = 0; i < 4; i++) {
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      await d.send();
    }
    expect(b.text()).toEqual(["alpha", "unsaved web"]);
    expect(text(w)).toEqual(["alpha", "unsaved web"]);
    expect(b.type("!", 1).status).toBe("applied");
    await d.settle();
    await d.send();
    expect(text(w)).toEqual(["alpha", "unsaved web!"]);
  });

  // The sender's read brings the text back, and its request does not get through: only the comparison that placing the row
  // asks for finds that the server lacks " web".
  it("does the same when the sender's read after a strict refusal brings the text back and nothing gets through after it", async () => {
    const { w, d, sendUnsaved } = await setAside(false, true);
    const b = d.open();
    await d.settle();
    expect(state(d)).toEqual(EDITABLE);
    expect(b.type(" one", 0).status).toBe("applied");
    await d.settle();
    sendUnsaved();
    browser(w).remove(0);
    let refused = false;
    w.fault.send = () => {
      if (refused) return failing();
      refused = true;
    };
    await d.send();
    await d.settle();
    expect(w.server.strictChecks.map((check) => !!check.refused)).toEqual([true]);
    expect(b.text()).toEqual(["unsaved web"]);
    expect((await d.rows()).filter(({ server }) => server)).toEqual([]);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect((await d.rows()).filter(({ server }) => server)).toHaveLength(1);
    w.fault.send = undefined;
    d.drafts.sender.resume();
    await rounds(w, d);
    expect(text(w)).toEqual(["unsaved web"]);
    expect(await d.recovered()).toBe(" one");
    expect(await d.rows()).toEqual([]);
  });

  it("does the same when a downloaded body brings the text back", async () => {
    const { w, d, sendUnsaved } = await setAside();
    const b = d.open();
    await d.settle();
    expect(state(d)).toEqual(EDITABLE);
    w.fault.changes = failing;
    w.fault.snapshot = failing;
    sendUnsaved();
    await d.download();
    await d.settle();
    expect(b.text()).toEqual(["alpha", "unsaved web"]);
    expect(text(w)).toEqual(["alpha", "unsaved"]);
    w.fault.changes = undefined;
    w.fault.snapshot = undefined;
    for (let i = 0; i < 4; i++) {
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      await d.send();
    }
    expect(text(w)).toEqual(["alpha", "unsaved web"]);
    expect(b.text()).toEqual(text(w));
    expect(await d.rows()).toEqual([]);
  });

  it("still sends what the server loses next while such a row is stored", async () => {
    const { w, d, before } = await setAside();
    const b = d.open();
    await d.settle();
    browser(w).append("second");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(b.text()).toEqual(["alpha", "second"]);
    w.server.restore("p", before);
    for (let i = 0; i < 3; i++) {
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      await d.send();
    }
    expect(text(w)).toEqual(["alpha", "second"]);
    expect(b.text()).toEqual(["alpha", "second"]);
  });

  // The row ends only here: a downloaded body that covers it, a new restore generation, the end of access, or the trash.
  // Before each, a relaunch: nothing but the replica remembers the row.
  it.each(["a body that covers it", "a restore", "the end of access", "the trash"] as const)("ends with %s, and not before", async (ending) => {
    const first = await setAside();
    const { w, web } = first;
    first.d.open();
    await first.d.settle();
    expect(await origins(first.d)).toEqual(["remote:1"]);
    first.d.kill();
    const d = await w.launch();
    const b = d.open();
    await d.settle();
    expect(state(d)).toEqual(EDITABLE);
    // A newer body that does not hold it, and rows behind it that this body covers: they go, it stays.
    browser(w).append("other");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(await origins(d)).toEqual(["remote:1", "remote:1"]);
    const [row] = await d.allRows();
    await d.download();
    await d.settle();
    expect((await d.allRows()).map(({ operation_id }) => operation_id)).toEqual([row!.operation_id]);
    expect(b.text()).toEqual(["alpha", "other"]);
    if (ending === "a body that covers it") {
      web.sendAll();
      await d.download();
      await d.settle();
      expect(b.text()).toEqual(expect.arrayContaining(["unsaved web"]));
      expect(state(d)).toEqual(EDITABLE);
    } else if (ending === "a restore") {
      w.server.restoreGeneration("restored");
      await d.publish({ generation: "restored" });
      await d.download();
    } else if (ending === "the end of access") await d.publish({ frames: [] });
    else await d.publish({ frames: [], trash: ["p"] });
    await d.settle();
    expect(await d.allRows()).toEqual([]);
    expect(await d.recovered()).toBeUndefined();
  });

  // Every write from opening the page on: the first read's, the typing's, the sender's, the poll's and the one that
  // deletes the rows a newer body covers. Each test takes the kills at one end of every third write.
  it.each(["before", "after"].flatMap((when) => [1, 2, 3].map((first) => [when as "before" | "after", first] as const)))(
    "keeps the row and the typing, whichever write a kill interrupts (%s it, every third from write %i)",
    async (when, first) => {
      /** Opens the page, types, sends, reads a browser's change and stores a newer body, while the app lives. */
      const work = async (w: World, d: Launch) => {
        const b = d.open();
        await d.settle();
        const typed = d.alive() && b.type(" one", 0).status === "applied";
        await d.settle();
        const journaled = typed && d.alive() && (await d.edits()).length > 0;
        if (d.alive()) await d.send().catch(() => undefined);
        browser(w).append("other");
        await w.time.advance(PROBE_INTERVAL);
        if (d.alive()) await d.download().catch(() => undefined);
        await d.settle();
        return journaled || occurrences(text(w).join(" "), "one") > 0;
      };
      const whole = await setAside();
      const { writes } = await (async () => {
        const count = killAtWrite(whole.d, Infinity, "after");
        expect(await work(whole.w, whole.d)).toBe(true);
        return count;
      })();
      expect(writes).toBeGreaterThan(5);
      for (let point = first; point <= writes; point += 3) {
        const { w, d } = await setAside();
        const [aside] = await d.allRows();
        killAtWrite(d, point, when);
        const confirmed = await work(w, d);
        const label = `kill ${when} write ${point} of ${writes}`;
        expect(d.alive(), label).toBe(false);
        const e = await w.launch();
        const c = e.open();
        await e.settle();
        await rounds(w, e, 3);
        expect(state(e), label).toEqual(EDITABLE);
        expect(c.text(), label).toEqual(text(w));
        const shown = occurrences(text(w).join(" "), "one");
        if (confirmed) expect(shown, label).toBe(1);
        else expect(shown, label).toBeLessThanOrEqual(1);
        expect(await e.rows(), label).toEqual([]);
        expect(
          (await e.allRows()).map(({ operation_id }) => operation_id),
          label,
        ).toContain(aside!.operation_id);
        for (const stop of cleanup.splice(0).reverse()) await stop();
      }
    },
    60_000,
  );

  // With the editor closed the sender builds the same document for its read before a send (`repairStored`): an Enter
  // that moves text another replica types into is repaired next to such a row too.
  it("does not keep the sender from repairing a move with the editor closed", async () => {
    const { w, d } = await setAside();
    const b = d.open();
    await d.settle();
    let online = false;
    d.setOnline(() => online);
    expect(b.edit({ type: "split", at: { block: b.view!.blocks[0]!.ref, offset: 2 } }).status).toBe("applied");
    await d.settle();
    b.close();
    await d.settle();
    browser(w).insert(0, "alpha".length, " webword");
    online = true;
    d.drafts.sender.resume();
    await rounds(w, d, 3);
    expect(text(w).map((value) => value.trim())).toEqual(["al", "pha webword"]);
    expect(await d.rows()).toEqual([]);
  });

  /**
   * Signs out. With unsent work, the account recovery's scrub ends every page's access and keeps that work as recovery
   * text; without any, the replica is deleted. Returns whether it was.
   */
  async function signOut(d: Launch) {
    let intent: RecoveryIntent | null = null;
    const recovery = new AccountRecovery(d.manager, identity, {
      load: async () => intent,
      save: async (value) => void (intent = value),
      remove: async () => void (intent = null),
    });
    await recovery.begin("sign_out", d.replica);
    return recovery.finish();
  }

  for (const own of [false, true]) {
    for (const open of [false, true]) {
      it(`leaves nothing of ${own ? "the iPad's own typing in the row" : "the row"} on the iPad when access ends with the editor ${open ? "open" : "closed"}`, async () => {
        const { w, d } = await setAside(own);
        const word = own ? " mine" : " web";
        if (open) d.open();
        await d.settle();
        expect(await scanReplica(d.replica, [word])).not.toEqual([]);
        const session = d.sessions.session("p") as unknown as { aside: unknown[] } | undefined;
        expect(session?.aside.length).toBe(open ? 1 : undefined);
        await d.publish({ frames: [] });
        await d.settle();
        // As the sync engine does after each catalog write.
        await finishSearchPurges(d.replica);
        expect(await scanReplica(d.replica, [word, "unsaved"])).toEqual([]);
        expect(await scanFiles(d.replica, w.root, [word, "unsaved"])).toEqual([]);
        // A pane that is still open keeps its session, which holds nothing of the page either.
        if (open) expect(session!.aside).toEqual([]);
      });
    }
  }

  it("stays while the account may only view the page, which opens for editing again with the role", async () => {
    const { w, d } = await setAside();
    await d.publish({ frames: [{ ...page("p"), role: "viewer" }] });
    const b = d.open();
    await d.settle();
    expect(b.type("early", 0).status).toBe("refused");
    expect(await origins(d)).toEqual(["remote:1"]);
    await d.publish({ frames: [page("p")] });
    await d.settle();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(state(d)).toEqual(EDITABLE);
    expect(b.text()).toEqual(["alpha"]);
  });

  it.each([false, true])("keeps no page sending without end next to typing nothing can place, across two sign-ins (strict: %s)", async (strict) => {
    const { w, d } = await setAside();
    if (strict) {
      w.server.strictUpdates = true;
      await d.sendContext.refreshDiscovery!();
    }
    const ghost = author();
    cleanup.push(async () => ghost.destroy());
    ghost.receive(w.server.snapshot("p").update);
    ghost.append("ghost");
    await d.drafts.journal.queue({
      pageId: "p",
      session: w.catalog.session,
      generation: w.catalog.generation,
      update: ghost.extend(1, " typed"),
      typed: " typed",
      record: untold(" typed"),
    });
    const b = d.open();
    await d.settle();
    await d.send();
    await signInAgain(d);
    await rounds(w, d, 2);
    await d.publish({ session: "session-3" });
    await d.settle();
    await rounds(w, d, 12);
    expect(await d.recovered()).toBe(" typed");
    const from = sends(w);
    await rounds(w, d, 12);
    expect(sends(w)).toBe(from);
    expect(b.text()).toEqual(["alpha"]);
    expect(state(d)).toEqual(EDITABLE);
  });

  it("goes when the person signs out; what they typed and the server never took becomes recovery text", async () => {
    const { w, d } = await setAside();
    const b = d.open();
    await d.settle();
    d.setOnline(() => false);
    expect(b.type(" typed", 0).status).toBe("applied");
    await d.settle();
    b.close();
    await d.settle();
    expect(await origins(d)).toEqual(["remote:1", "local:0"]);
    expect(await signOut(d)).toBe(false);
    expect(await d.recovered()).toBe(" typed");
    expect(await d.allRows()).toEqual([]);
    expect(await scanReplica(d.replica, [" web", "unsaved"])).toEqual([]);
    expect(await scanFiles(d.replica, w.root, [" web", "unsaved"])).toEqual([]);
  });

  // Typing the server accepted is server state: its typed text went with the reply (`acknowledgeRows`). So nothing tells
  // the person that some of it waits here, and what becomes of it depends on what comes back (the README, "Not yet
  // supported").
  describe("that holds the iPad's own typing", () => {
    it("is not shown anywhere while it waits: the page is complete without it, and nothing is offered as recovery text", async () => {
      const { w, d } = await setAside(true);
      for (let launch = 0, now = d; launch < 2; launch++, now = await w.launch()) {
        const b = now.open();
        await now.settle();
        await w.time.advance(PROBE_INTERVAL);
        await now.settle();
        expect(b.text()).toEqual(["alpha"]);
        expect(state(now)).toEqual(EDITABLE);
        expect(await now.recovered()).toBeUndefined();
        expect(await origins(now)).toEqual(["local:1"]);
        await rounds(w, now, 2);
        expect(text(w)).toEqual(["alpha"]);
        now.kill();
      }
    });

    it("is on the page again, and on the server, once the text it was typed into comes back", async () => {
      const { w, d, sendUnsaved } = await setAside(true);
      const b = d.open();
      await d.settle();
      sendUnsaved();
      expect(text(w)).toEqual(["alpha", "unsaved"]);
      await rounds(w, d, 4);
      expect(b.text()).toEqual(["alpha", "unsaved mine"]);
      expect(text(w)).toEqual(b.text());
    });

    it("is on the page again once a downloaded body holds it, and its row goes", async () => {
      const { w, d, whole } = await setAside(true);
      const b = d.open();
      await d.settle();
      w.server.web("p", whole);
      await d.download();
      await d.settle();
      expect(b.text()).toEqual(["alpha", "unsaved mine"]);
      expect(await d.allRows()).toEqual([]);
    });

    it.each(["a restore", "the end of access", "the trash"] as const)("is gone with %s, without recovery text", async (ending) => {
      const { w, d } = await setAside(true);
      if (ending === "a restore") {
        w.server.restoreGeneration("restored");
        await d.publish({ generation: "restored" });
        await d.download();
      } else if (ending === "the end of access") await d.publish({ frames: [] });
      else await d.publish({ frames: [], trash: ["p"] });
      await d.settle();
      expect(await d.allRows()).toEqual([]);
      expect(await d.recovered()).toBeUndefined();
      expect(await scanReplica(d.replica, [" mine"])).toEqual([]);
    });

    it("is gone when the person signs out, who is not told of it: it does not count as unsent work", async () => {
      const { w, d } = await setAside(true);
      expect(await filesNow(w.root, " mine")).not.toEqual([]);
      expect(await signOut(d)).toBe(true);
      expect(await filesNow(w.root, " mine")).toEqual([]);
    });
  });
});

describe("refusals before signing in again", () => {
  /**
   * Answers with `code` until `count` such refusals, then with a `401`, which takes the connection down until the iPad
   * signs in again, as in the app; `again` signs in and answers with `after` from then on.
   */
  function refusals(w: World, d: Launch, count: number, code: string) {
    let refused = 0;
    let ended = false;
    let after: (() => Error | undefined) | undefined;
    d.setOnline(() => !ended || !!after);
    w.fault.send = () => {
      if (after) {
        refused++;
        return after();
      }
      if (refused >= count) {
        ended = true;
        return refuse(401, "session_revoked");
      }
      refused++;
      return refuse(409, code);
    };
    return {
      get refused() {
        return refused;
      },
      get ended() {
        return ended;
      },
      async again(value: () => Error | undefined) {
        refused = 0;
        after = value;
        await signInAgain(d);
      },
    };
  }

  // The two refusals name a server that lacks "unsaved"; the browser sends it back while the iPad signs in again; the
  // server then loses it once more. Three refusals pass again before the typing becomes recovery text, so another
  // replica has the rounds' time to send the text back.
  it("do not count toward the third refusal after it", async () => {
    const { w, d, a } = await opened();
    const before = w.server.snapshot("p").update;
    const web = browser(w);
    web.append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    d.setOnline(() => false);
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    a.close();
    await d.settle();
    await throughTheTrash(w, d, before);
    const answers = refusals(w, d, 2, "document_dependencies_missing");
    d.drafts.sender.resume();
    for (let i = 0; i < 40 && !answers.ended; i++) {
      await d.send();
      await w.time.advance(1_000);
    }
    expect([answers.refused, answers.ended]).toEqual([2, true]);
    web.sendAll();
    let lost = false;
    await answers.again(() => {
      if (!lost) w.server.restore("p", before);
      lost = true;
      return undefined;
    });
    // A second at a time: the sender's own timers send too, never two refusals within one.
    for (let i = 0; i < 60 && (await d.recovered()) === undefined; i++) {
      await d.send();
      await w.time.advance(1_000);
      await d.settle();
    }
    expect(await d.recovered()).toBe(" typed");
    expect(answers.refused).toBe(3);
    expect(await d.rows()).toEqual([]);
    expect(text(w)).toEqual(["alpha"]);
  });

  it("do not count for a page created on this iPad either: three more pass before it blocks", async () => {
    const { w, d, id } = await savedDraft();
    const answers = refusals(w, d, 2, "document_dependencies_missing");
    for (let i = 0; i < 40 && !answers.ended; i++) {
      await d.send();
      await w.time.advance(1_000);
    }
    expect([answers.refused, answers.ended]).toEqual([2, true]);
    await answers.again(() => refuse(409, "document_dependencies_missing"));
    const blocked: unknown[] = [];
    for (let i = 0; i < 60 && blocked.at(-1) !== 1; i++) {
      await d.send();
      await d.settle();
      const [row] = await d.replica.read<{ blocked: number }>("SELECT blocked FROM document_drafts WHERE page_id = ?", [id]);
      if (answers.refused) blocked[answers.refused - 1] = row!.blocked;
      await w.time.advance(1_000);
    }
    expect(blocked).toEqual([0, 0, 1]);
  });

  // Strict requests refused for content they would hide count the same way: two before the `401`, and the first one after
  // signing in again starts a round (read, repair, name) instead of sending the rows without `strict`.
  it("do not count toward the strict refusals after it", async () => {
    const { w, d, a } = await opened([p("alpha")], true);
    expect(a.type(" one", 0).status).toBe("applied");
    await d.settle();
    const answers = refusals(w, d, 2, "document_update_hides_content");
    for (let i = 0; i < 40 && !answers.ended; i++) {
      await d.send();
      await w.time.advance(1_000);
    }
    expect([answers.refused, answers.ended]).toEqual([2, true]);
    let first = true;
    const earlier = d.strictCounts();
    await answers.again(() => {
      if (!first) return undefined;
      first = false;
      return refuse(409, "document_update_hides_content");
    });
    for (let i = 0; i < 10 && (await d.rows()).length; i++) {
      await d.send();
      await w.time.advance(1_000);
    }
    const counts = d.strictCounts();
    expect(counts.fallbacks.refusals - earlier.fallbacks.refusals).toBe(0);
    expect(counts.rounds - earlier.rounds).toBe(1);
    expect(text(w)).toEqual(["alpha one"]);
  });

  // A strict request takes a write unit for each started 512 KiB of the page: five here. A refused one leaves room for a
  // round while the refused ones and the next stay within twelve (5 + 5), and one refused before signing in again takes
  // none of it (5 + 5 + 5).
  it("do not count toward the write units of refused strict requests after it", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const peer = new Y.Doc();
    writeContent(peer.getXmlFragment(DOCUMENT_FIELD), [p("alpha")]);
    peer.getText("bulk").insert(0, "x".repeat(2_300_000));
    w.server.web("p", Y.encodeStateAsUpdate(peer));
    peer.destroy();
    const d = await w.launch();
    await d.download();
    const a = d.open();
    await d.settle();
    expect(a.type(" one", 0).status).toBe("applied");
    await d.settle();
    const answers = refusals(w, d, 1, "document_update_hides_content");
    for (let i = 0; i < 40 && !answers.ended; i++) {
      await d.send();
      await w.time.advance(1_000);
    }
    expect([answers.refused, answers.ended]).toEqual([1, true]);
    let first = true;
    await answers.again(() => {
      if (!first) return undefined;
      first = false;
      return refuse(409, "document_update_hides_content");
    });
    for (let i = 0; i < 10 && (await d.rows()).length; i++) {
      await d.send();
      await w.time.advance(1_000);
    }
    expect(d.strictCounts()).toMatchObject({ refusals: 2, rounds: 2, fallbacks: { units: 0, refusals: 0 } });
    expect(text(w)).toEqual(["alpha one"]);
  });

  // The same session and a new restore generation, which the catalog brings before the next request goes out: the page
  // blocks at the third refusal in the generation, not at the first.
  it("do not count toward the third refusal after a restore from a backup either", async () => {
    const { w, d, a } = await opened();
    expect(a.type(" one", 0).status).toBe("applied");
    await d.settle();
    let refused = 0;
    w.fault.send = () => {
      refused++;
      return refuse(409, "document_dependencies_missing");
    };
    for (let i = 0; i < 40 && refused < 2; i++) {
      await d.send();
      await w.time.advance(1_000);
    }
    expect(refused).toBe(2);
    expect((await d.head())?.blocked).toBeNull();
    d.setOnline(() => false);
    w.server.restoreGeneration("restored");
    await d.publish({ generation: "restored" });
    await d.download();
    await d.settle();
    refused = 0;
    d.setOnline(() => true);
    d.drafts.sender.resume();
    const blocked: unknown[] = [];
    for (let i = 0; i < 60 && !blocked.at(-1); i++) {
      await d.send();
      await d.settle();
      if (refused) blocked[refused - 1] = (await d.head())?.blocked;
      await w.time.advance(1_000);
    }
    expect(blocked).toEqual([null, null, "dependencies"]);
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([" one"]);
  });

  /** A page created on this iPad, saved and not sent, which the catalog lists. */
  async function savedDraft() {
    const w = await world(cleanup, []);
    const d = await w.launch();
    const edits = new SidebarEdits(
      SyncEngine.open(d.replica, { transport: { supportsSidebarCommands: () => true } as SyncTransport, digest: async () => new Uint8Array(32), randomBytes }),
    );
    const id = randomUUID();
    await edits.create({ id, workspaceId: "w", title: "Note", parentId: null, linkInParent: false });
    await d.drafts.save(id, "Typed in Note");
    await d.publish({ frames: [page(id)] });
    await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
    return { w, d, id };
  }
});

describe("a second loss while the first one's row waits for its reply", () => {
  /**
   * The browser types "unsaved"; the server loses it; the iPad journals and sends it, and the reply is lost: the row
   * stays, dispatched. The browser types " more" into it, the person " typed" behind that, and the server loses all of
   * it. What the iPad's stored copy holds beyond the server and that row is " more", which builds on the row.
   */
  async function twice(closed: boolean, strict = false) {
    const { w, d, a } = await opened([p("alpha")], strict);
    const before = w.server.snapshot("p").update;
    const web = browser(w);
    web.append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    w.server.restore("p", before);
    w.fault.send = () => "lose";
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    await d.send();
    await d.settle();
    w.fault.send = failing;
    const [first, ...others] = await d.rows();
    expect(others).toEqual([]);
    expect(first).toMatchObject({ server: true, dispatched: true, typed: "" });
    web.insert(1, "unsaved".length, " more");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    expect(a.text()).toEqual(["alpha", "unsaved more typed"]);
    w.fault.changes = failing;
    w.fault.snapshot = failing;
    w.server.restore("p", before);
    w.server.receipts.clear();
    if (closed) {
      a.close();
      await d.settle();
    }
    const requests: { id: string; update: string }[][] = [];
    w.fault.send = (_pageId, updates) => {
      requests.push([...updates]);
      return undefined;
    };
    d.drafts.sender.resume();
    return { w, d, a, first: first!, requests, before };
  }

  for (const closed of [false, true]) {
    it(`sends the row, then the repair that builds on it, then the typing, with the editor ${closed ? "closed" : "open"}`, async () => {
      const { w, d, a, first, requests } = await twice(closed);
      await rounds(w, d, 4);
      expect(text(w)).toEqual(["alpha", "unsaved more typed"]);
      expect(await d.rows()).toEqual([]);
      expect(await d.recovered()).toBeUndefined();
      if (!closed) expect(a.text()).toEqual(text(w));
      // One refusal, then one request the server takes: the row as it was, under its ID, ahead of the repair.
      expect(requests).toHaveLength(2);
      const [refused, taken] = requests;
      const row = { id: first.operationId, update: Buffer.from(first.bytes).toString("base64url") };
      expect(refused![0]).toEqual(row);
      expect(taken![0]).toEqual(row);
      expect(taken).toHaveLength(refused!.length + 1);
      expect(taken!.slice(2)).toEqual(refused!.slice(1));
    });

    // "What the stored copy holds beyond the server is only what integrates": with a dispatched row too. A remote row on
    // text no copy holds is stored next to the others; the repair leaves it out, so the rounds end.
    it(`repairs only with what integrates on the server and the row, with the editor ${closed ? "closed" : "open"}`, async () => {
      const { w, d, requests } = await twice(closed);
      const ghost = author();
      cleanup.push(async () => ghost.destroy());
      ghost.append("ghost");
      const lost = ghost.extend(0, " never held");
      await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "lost", bytes: lost, origin: "remote" }));
      await rounds(w, d, 4);
      expect(text(w)).toEqual(["alpha", "unsaved more typed"]);
      expect(await d.rows()).toEqual([]);
      expect(requests).toHaveLength(2);
      const holds = (update: string, client: number) => Y.decodeUpdate(Buffer.from(update, "base64url")).structs.some(({ id }) => id.client === client);
      expect(requests.flat().filter(({ update }) => holds(update, ghost.doc.clientID))).toEqual([]);
    });
  }

  // The order the README states, in one write: the dispatched server-state rows the snapshot places, the repair, the
  // other server-state rows, then the person's. IDs and bytes stay; an undispatched row the repair covers goes.
  it.each([true, false])("orders the page's rows, with a repair: %s", async (repaired) => {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch();
    await d.download();
    const server = w.server.snapshot("p").update;
    const target = { session: w.catalog.session, generation: w.catalog.generation };
    const from = (...updates: Uint8Array[]) => {
      const writer = author();
      cleanup.push(async () => writer.destroy());
      for (const update of [server, ...updates]) writer.receive(update);
      return writer;
    };
    const placed = from().append("placed");
    const repair = from(placed).extend(1, " repair");
    const missing = from().append("missing");
    const waiting = from(missing).extend(1, " waiting");
    const other = from().append("other");
    const covered = placed;
    const queue = async (update: Uint8Array, typed: string, options: { server?: boolean; dispatched?: boolean } = {}) => {
      const id = await d.drafts.journal.queue({
        ...target,
        pageId: "p",
        update,
        typed,
        record: options.server ? emptyRecord("server") : untold(typed),
        server: options.server ?? false,
      });
      if (options.dispatched) await d.replica.write((tx) => markDispatched(tx, "p", [id]));
      return id;
    };
    const ids = {
      typed: await queue(from().extend(0, " typed"), " typed", { dispatched: true }),
      waiting: await queue(waiting, "", { server: true, dispatched: true }),
      placed: await queue(placed, "", { server: true, dispatched: true }),
      other: await queue(other, "", { server: true }),
      covered: await queue(covered, "", { server: true }),
      repair: w.newId(),
    };
    const name = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
    const before = new Map((await d.rows()).map((row) => [row.operationId, Buffer.from(row.bytes).toString("hex")]));
    const base = repaired ? Y.mergeUpdates([server, repair]) : server;
    const changed = await d.replica.write(function* (tx) {
      if (repaired)
        yield* prependDocumentEdit(tx, { ...target, pageId: "p", update: repair, typed: "", record: emptyRecord("server"), operationId: ids.repair });
      return yield* serverStateFirst(tx, "p", target, base, repaired ? { operationId: ids.repair, server } : undefined);
    });
    expect(changed).toBe(true);
    const after = await d.rows();
    expect(after.map(({ operationId }) => name.get(operationId))).toEqual(
      repaired ? ["placed", "repair", "waiting", "other", "typed"] : ["waiting", "placed", "other", "typed"],
    );
    for (const { operationId, bytes } of after) if (operationId !== ids.repair) expect(Buffer.from(bytes).toString("hex")).toBe(before.get(operationId));
    // Again, with nothing new: no row moves.
    expect(await d.replica.write((tx) => serverStateFirst(tx, "p", target, base, repaired ? { operationId: ids.repair, server } : undefined))).toBe(false);
  });

  // Two dispatched server-state rows of which the first builds on the second, and a repair that builds on the first: the
  // snapshot places neither row before the other is there, so the server refuses this order, as it refuses the rows
  // without the repair. No way to these rows was found: each loss is journaled ahead of the person's rows and behind the
  // earlier ones, and builds on the server's state then ("the text the first loss builds on is lost too" below).
  it.each(["the second", "the first"] as const)("orders two dispatched rows of which the first builds on the second, with a repair on %s", async (built) => {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch();
    await d.download();
    const server = w.server.snapshot("p").update;
    const target = { session: w.catalog.session, generation: w.catalog.generation };
    const from = (...updates: Uint8Array[]) => {
      const writer = author();
      cleanup.push(async () => writer.destroy());
      for (const update of [server, ...updates]) writer.receive(update);
      return writer;
    };
    const second = from().append("base");
    const first = from(second).extend(1, " needy");
    const repair = (built === "the second" ? from(second) : from(second, first)).extend(1, " repair");
    const names = new Map<string, string>();
    for (const [name, update] of [
      ["first", first],
      ["second", second],
    ] as const) {
      const id = await d.drafts.journal.queue({ ...target, pageId: "p", update, typed: "", record: emptyRecord("server"), server: true });
      await d.replica.write((tx) => markDispatched(tx, "p", [id]));
      names.set(id, name);
    }
    const operationId = w.newId();
    names.set(operationId, "repair");
    await d.replica.write(function* (tx) {
      yield* prependDocumentEdit(tx, { ...target, pageId: "p", update: repair, typed: "", record: emptyRecord("server"), operationId });
      return yield* serverStateFirst(tx, "p", target, Y.mergeUpdates([server, repair]), { operationId, server });
    });
    const rows = await d.rows();
    expect(rows.map(({ operationId: id }) => names.get(id))).toEqual(["second", "repair", "first"]);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, server);
    const taken = rows.every(({ bytes }) => {
      Y.applyUpdate(doc, bytes);
      return !doc.store.pendingStructs && !doc.store.pendingDs;
    });
    doc.destroy();
    expect(taken).toBe(built === "the second");
  });

  // The server loses " second", whose row is sent and fails, and then "first" too, which " second" was typed into.
  for (const closed of [false, true]) {
    for (const typed of [false, true]) {
      it(`loses nothing when the text the first loss builds on is lost too, with the editor ${closed ? "closed" : "open"}${typed ? " and typing in that text" : ""}`, async () => {
        const { w, d, a } = await opened();
        const poll = async () => {
          await w.time.advance(PROBE_INTERVAL);
          await d.settle();
        };
        const start = w.server.snapshot("p").update;
        const web = browser(w);
        web.append("first");
        await poll();
        const middle = w.server.snapshot("p").update;
        web.insert(1, "first".length, " second");
        await poll();
        expect(a.text()).toEqual(["alpha", "first second"]);
        w.fault.send = failing;
        w.server.restore("p", middle);
        await poll();
        await d.send();
        w.server.restore("p", start);
        await poll();
        await d.send();
        if (typed) {
          expect(a.type(" mine", 1).status).toBe("applied");
          await d.settle();
          await d.send();
        }
        if (closed) {
          a.close();
          await d.settle();
        }
        w.fault.send = undefined;
        d.drafts.sender.resume();
        await rounds(w, d, 8);
        const b = closed ? d.open() : a;
        await d.settle();
        await rounds(w, d, 4);
        expect(text(w)).toEqual(["alpha", typed ? "first second mine" : "first second"]);
        expect(b.text()).toEqual(text(w));
        expect(await d.rows()).toEqual([]);
        expect(await d.recovered()).toBeUndefined();
      });
    }
  }

  // "Server state first": a round that repaired or moved a row places nothing, so typing nothing can place becomes
  // recovery text only after three more refusals in which nothing changed, and nothing else with it.
  it("places nothing in the round that repairs, with typing behind it that nothing can place", async () => {
    const { w, d, requests } = await twice(true);
    const ghost = author();
    cleanup.push(async () => ghost.destroy());
    ghost.append("ghost");
    const bytes = ghost.extend(0, " lost");
    await d.drafts.journal.queue({
      pageId: "p",
      session: w.catalog.session,
      generation: w.catalog.generation,
      update: bytes,
      typed: " lost",
      record: untold(" lost"),
    });
    for (let i = 0; i < 60 && (await d.recovered()) === undefined; i++) {
      await d.send();
      await w.time.advance(1_000);
      await d.settle();
    }
    expect(await d.recovered()).toBe(" lost");
    expect(requests).toHaveLength(4);
    await rounds(w, d, 2);
    expect(text(w)).toEqual(["alpha", "unsaved more typed"]);
    expect(await d.rows()).toEqual([]);
  });

  // "A strict resend carries the same IDs and bytes, edit first": server state goes ahead of the edit only after a
  // refusal for missing dependencies, and the strict request after it carries every row as it was.
  it("keeps every row's ID and bytes in the strict requests", async () => {
    const { w, d, requests } = await twice(false, true);
    const earlier = d.strictCounts().strict;
    await rounds(w, d, 4);
    expect(text(w)).toEqual(["alpha", "unsaved more typed"]);
    expect(requests).toHaveLength(2);
    const [refused, taken] = requests;
    expect(taken!.filter(({ id }) => refused!.some((row) => row.id === id))).toEqual(refused);
    expect(d.strictCounts()).toMatchObject({ strict: earlier + 2, refusals: 0 });
    expect(await d.recovered()).toBeUndefined();
  });

  for (const when of ["before", "after"] as const) {
    it(`keeps every row when the app is killed ${when} the round's write`, async () => {
      const { w, d, first } = await twice(true);
      const refused = w.fault.send!;
      // The round's write is the first after the refusal.
      w.fault.send = (...request) => {
        killAtWrite(d, 1, when);
        return refused(...request);
      };
      await d.send().catch(() => undefined);
      await w.time.quiet();
      expect(d.alive()).toBe(false);
      w.fault.send = undefined;
      w.fault.changes = undefined;
      w.fault.snapshot = undefined;
      const e = await w.launch();
      const rows = await e.rows();
      expect(rows.map(({ typed }) => typed)).toEqual(when === "before" ? ["", " typed"] : ["", "", " typed"]);
      expect(rows[0]).toMatchObject({ operationId: first.operationId, dispatched: true });
      const b = e.open();
      await e.settle();
      await rounds(w, e, 4);
      expect(text(w)).toEqual(["alpha", "unsaved more typed"]);
      expect(b.text()).toEqual(text(w));
      expect(await e.rows()).toEqual([]);
      expect(await e.recovered()).toBeUndefined();
    });
  }
});

describe("what the server lost, after signing in again", () => {
  /** The server lost the browser's "unsaved"; the open session journaled it and its request fails. */
  async function journaled() {
    const { w, d, a } = await opened();
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    w.server.restore("p", before);
    w.fault.send = failing;
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    await d.send();
    expect((await d.rows()).map(({ server, typed }) => ({ server, typed }))).toEqual([{ server: true, typed: "" }]);
    return { w, d, a, before };
  }

  it("is sent with the editor closed", async () => {
    const { w, d, a } = await journaled();
    a.close();
    await d.settle();
    w.fault.send = undefined;
    await signInAgain(d);
    d.drafts.sender.resume();
    await rounds(w, d, 2);
    expect(text(w)).toEqual(["alpha", "unsaved"]);
    expect(await d.rows()).toEqual([]);
    expect(w.server.accepted).toHaveLength(1);
  });

  it("is journaled and sent once with the editor open", async () => {
    const { w, d, a } = await journaled();
    await signInAgain(d);
    expect((await d.rows()).map(({ server }) => server)).toEqual([true]);
    for (let i = 0; i < 3; i++) {
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect((await d.rows()).map(({ server }) => server)).toEqual([true]);
    }
    w.fault.send = undefined;
    d.drafts.sender.resume();
    await rounds(w, d, 2);
    expect(text(w)).toEqual(["alpha", "unsaved"]);
    expect(a.text()).toEqual(text(w));
    expect(await d.rows()).toEqual([]);
    expect(w.server.accepted).toHaveLength(1);
  });

  it.each([false, true])("is sent once when the reply is lost after signing in again (then a kill: %s)", async (kill) => {
    const { w, d, a } = await journaled();
    a.close();
    await d.settle();
    await signInAgain(d);
    w.fault.send = () => "lose";
    d.drafts.sender.resume();
    await d.send();
    expect(w.server.accepted).toHaveLength(1);
    if (kill) d.kill();
    const e = kill ? await w.launch() : d;
    w.fault.send = undefined;
    await rounds(w, e, 4);
    expect(text(w)).toEqual(["alpha", "unsaved"]);
    expect(w.server.accepted).toHaveLength(1);
    expect(await e.rows()).toEqual([]);
  });

  it("is sent once when the editor opens while the request is on its way, and typing follows", async () => {
    const { w, d, a } = await journaled();
    a.close();
    await d.settle();
    await signInAgain(d);
    let b: TestPane | undefined;
    w.fault.send = () => {
      b ??= d.open();
      return undefined;
    };
    d.drafts.sender.resume();
    await d.send();
    await d.settle();
    await rounds(w, d, 2);
    expect(b!.type(" typed", 0).status).toBe("applied");
    await d.settle();
    await rounds(w, d, 3);
    expect(text(w)).toEqual(["alpha typed", "unsaved"]);
    expect(b!.text()).toEqual(text(w));
    expect(w.server.accepted).toHaveLength(2);
    expect(await d.rows()).toEqual([]);
  });

  it("stays deleted when another replica brought it back and deleted it before the iPad signs in again", async () => {
    const { w, d, a } = await journaled();
    a.close();
    await d.settle();
    const [row] = await d.rows();
    w.server.web("p", row!.bytes);
    browser(w).remove(1);
    w.fault.send = undefined;
    await signInAgain(d);
    d.drafts.sender.resume();
    await rounds(w, d, 3);
    expect(text(w)).toEqual(["alpha"]);
    expect(await d.rows()).toEqual([]);
  });

  it.each(["no longer lists the page", "lets it only be viewed"] as const)("is not sent when the catalog %s after signing in again", async (access) => {
    const { w, d, a } = await journaled();
    a.close();
    await d.settle();
    w.fault.send = undefined;
    const from = sends(w);
    const gone = access === "no longer lists the page";
    await d.publish({ session: "session-2", frames: gone ? [] : [{ ...page("p"), role: "viewer" }] });
    await d.settle();
    d.drafts.sender.resume();
    await rounds(w, d, 4);
    expect(sends(w)).toBe(from);
    expect(text(w)).toEqual(["alpha"]);
    if (!gone) return;
    await finishSearchPurges(d.replica);
    expect(await d.rows()).toEqual([]);
    expect(await scanReplica(d.replica, ["unsaved"])).toEqual([]);
    expect(await scanFiles(d.replica, w.root, ["unsaved"])).toEqual([]);
  });

  // The stored copy cannot tell whether the server lost the text or has it again, so the row goes once more; the server
  // takes it and its body stays as it was.
  it("is sent exactly once and changes nothing when the server holds it already", async () => {
    const { w, d, a } = await journaled();
    a.close();
    await d.settle();
    const [row] = await d.rows();
    w.server.web("p", row!.bytes);
    const held = w.server.snapshot("p").update;
    w.fault.send = undefined;
    await signInAgain(d);
    d.drafts.sender.resume();
    await rounds(w, d, 4);
    expect(w.server.accepted.map(({ update }) => update)).toEqual([Buffer.from(row!.bytes).toString("base64url")]);
    expect(Buffer.from(w.server.snapshot("p").update).equals(Buffer.from(held))).toBe(true);
    expect(await d.rows()).toEqual([]);
  });

  // Against the server's own copy the row is contained as before, and goes.
  it("is not sent when the server's own copy places the rows and holds it", async () => {
    const { w, d, a } = await journaled();
    const [row] = await d.rows();
    // Typed into text only the server's copy holds: the stored copy cannot place it, so the sender asks the server.
    const other = author();
    cleanup.push(async () => other.destroy());
    w.server.web("p", row!.bytes);
    other.receive(w.server.snapshot("p").update);
    const elsewhere = other.append("elsewhere");
    a.close();
    await d.settle();
    w.server.web("p", elsewhere);
    await d.drafts.journal.queue({
      pageId: "p",
      session: w.catalog.session,
      generation: w.catalog.generation,
      update: other.extend(2, " typed"),
      typed: " typed",
      record: untold(" typed"),
    });
    w.fault.send = undefined;
    await signInAgain(d);
    d.drafts.sender.resume();
    await rounds(w, d, 2);
    expect(text(w)).toEqual(["alpha", "unsaved", "elsewhere typed"]);
    expect(w.server.accepted).toHaveLength(1);
    expect(await d.rows()).toEqual([]);
  });

  for (const when of ["before", "after"] as const) {
    it(`is sent after a kill ${when} the write that signs its row in again`, async () => {
      const { w, d, a } = await journaled();
      a.close();
      await d.settle();
      w.fault.send = undefined;
      d.setOnline(() => false);
      await signInAgain(d);
      d.setOnline(() => true);
      d.drafts.sender.resume();
      killAtWrite(d, 1, when);
      await d.send().catch(() => undefined);
      await w.time.quiet();
      expect(d.alive()).toBe(false);
      const e = await w.launch();
      expect((await e.rows()).map(({ server, session }) => ({ server, session }))).toEqual([
        { server: true, session: when === "before" ? "session" : "session-2" },
      ]);
      await rounds(w, e, 2);
      expect(text(w)).toEqual(["alpha", "unsaved"]);
      expect(await e.rows()).toEqual([]);
      expect(w.server.accepted).toHaveLength(1);
    });
  }
});

describe("what the server loses right after it took it from the iPad", () => {
  // The iPad has the reply and no read of the server's state since: what it sent counts as state the server held.
  for (const strict of [false, true]) {
    for (const read of [false, true]) {
      it.each(["typing", "a deletion"] as const)(
        `is found by the next read and sent again, once: %s (strict ${strict}, a read in between: ${read})`,
        async (edit) => {
          const { w, d, a } = await opened([p("alpha bravo"), p("keep")], strict);
          await rounds(w, d, 1);
          const before = w.server.snapshot("p").update;
          const status = edit === "typing" ? a.type(" mine", 0).status : a.remove(0, "alpha".length, "alpha bravo".length).status;
          expect(status).toBe("applied");
          await d.settle();
          await d.send();
          expect(await d.rows()).toEqual([]);
          const sent = [edit === "typing" ? "alpha bravo mine" : "alpha", "keep"];
          expect(text(w)).toEqual(sent);
          if (read) {
            await w.time.advance(PROBE_INTERVAL);
            await d.settle();
          }
          w.server.restore("p", before);
          w.server.receipts.clear();
          browser(w).append("later");
          const requests = sends(w);
          await rounds(w, d, 4);
          expect(text(w)).toEqual([...sent, "later"]);
          expect(a.text()).toEqual(text(w));
          expect(sends(w) - requests).toBe(1);
          expect(await d.recovered()).toBeUndefined();
          expect(state(d)).toEqual(EDITABLE);
        },
      );
    }
  }

  it("leaves nothing of what was sent in a session whose access ends before the next read", async () => {
    const { w, d, a } = await opened([p("alpha"), p("keep")], false);
    await rounds(w, d, 1);
    expect(a.type(" mine", 0).status).toBe("applied");
    await d.settle();
    await d.send();
    expect(text(w)).toEqual(["alpha mine", "keep"]);
    const session = d.sessions.session("p") as unknown as { taken: Uint8Array[] };
    expect(session.taken.length).toBe(1);
    await d.publish({ frames: [] });
    await d.settle();
    await finishSearchPurges(d.replica);
    expect(await scanReplica(d.replica, [" mine"])).toEqual([]);
    // The pane is still open and keeps its session.
    expect(session.taken).toEqual([]);
  });
});

// Known fault (the README, "Not yet supported"), on `main` too. The browser sends only what it typed last, which builds on
// text the server lost: the server's copy keeps it waiting, and the iPad's repair does not copy it behind the moved text.
it.fails.each([false, true])(
  "FAULT: keeps what a browser typed behind text the iPad moved, when it also builds on text the server lost (strict: %s)",
  async (strict) => {
    const { w, d, a } = await opened([p("alpha"), p(" keep")], strict);
    const before = w.server.snapshot("p").update;
    const web = browser(w);
    web.append("unsaved");
    await rounds(w, d, 1);
    w.fault.send = failing;
    expect(a.edit({ type: "joinBackward", at: { block: a.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("applied");
    await d.settle();
    w.server.restore("p", before);
    web.insert(1, " keep".length, " word");
    w.fault.send = undefined;
    d.drafts.sender.resume();
    await rounds(w, d, 6);
    expect(await d.rows()).toEqual([]);
    expect(text(w)).toEqual(["alpha keep word", "unsaved"]);
  },
);

describe("a naming row next to typing nothing can place", () => {
  /**
   * Strict: the iPad makes `first` in the page and types " Y" into the browser's "unsaved" behind it, in the same build
   * or the next one, and the browser deletes the page, or with `kept` all but its first paragraph, where the iPad typed
   * `kept`. The refusal's round moves the typing that is hidden to the recovery text and journals the row that names it,
   * with what else of the iPad's arrived deleted; the requests after it fail. The trash hold purges the iPad's copy, and
   * the server loses "unsaved" and the deletions. Without `again`, the rounds go on; `again` ends the generation first,
   * so that restore reconciliation places the rows on what the server has.
   */
  async function named(first: (pane: TestPane) => void, options: { builds: 1 | 2; again?: boolean; body?: readonly ContentNode[]; kept?: string }) {
    const { w, d, a } = await opened(options.body ?? [p("alpha"), p("keep")], true);
    const before = w.server.snapshot("p").update;
    const web = browser(w);
    web.append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    let online = false;
    d.setOnline(() => online);
    let pane = a;
    first(pane);
    await d.settle();
    if (options.builds === 2) {
      pane.close();
      await d.settle();
      pane = d.open();
      await d.settle();
    }
    expect(pane.type(" Y").status).toBe("applied");
    await d.settle();
    pane.close();
    await d.settle();
    for (let index = web.doc.getXmlFragment(DOCUMENT_FIELD).length - 1; index >= (options.kept ? 1 : 0); index--) web.remove(index);
    let answered = 0;
    w.fault.send = () => (++answered > 1 ? failing() : undefined);
    online = true;
    d.drafts.sender.resume();
    await d.send();
    const recovered = await d.recovered();
    expect((await d.rows()).map(({ typed }) => typed).join("")).toBe(options.kept ?? "");
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, named: 1 });
    await throughTheTrash(w, d, before);
    if (options.again) {
      w.server.restoreGeneration("restored");
      await d.publish({ generation: "restored" });
      await d.download();
    }
    w.fault.send = undefined;
    d.drafts.sender.resume();
    await rounds(w, d, 6);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBe(recovered);
    return { text: text(w), recovered: recovered?.replace(/\s+/g, "") };
  }
  const typing = (pane: TestPane) => expect(pane.type(" X", 1).status).toBe("applied");
  const join = (pane: TestPane) => expect(pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("applied");

  // One build's rows share their fate here, as when they were one row: " X" is recovery text, so it goes with the naming
  // row that took it off the page.
  it.each([
    ["the refusal rounds", false],
    ["a restore", true],
  ])("shows typing that is recovery text only there after %s, when one build typed it all", async (_, again) => {
    expect(await named(typing, { builds: 1, again })).toEqual({ text: ["alpha", "keep"], recovered: "XY" });
  });

  // Known fault (the README, "Not yet supported"), to fix before the editor is switched on: nothing can place the naming
  // row, as it names " Y" too, and it goes; " X", which another build typed, stays without it and shows twice.
  it.fails.each([
    ["the refusal rounds", false],
    ["a restore", true],
  ])("FAULT: typing that is recovery text shows on the page too after %s, when two builds typed it", async (_, again) => {
    expect(await named(typing, { builds: 2, again })).toEqual({ text: ["alpha", "keep"], recovered: "XY" });
  });

  // Why another build's row stays: it can hold typing that is on the page alone, here " kept", merged with the " X" that
  // is recovery text. Bound to the naming row, " kept" would leave a page that has its place.
  it.each([
    ["the refusal rounds", false],
    ["a restore", true],
  ])("keeps typing another build made next to typing that is recovery text on the page after %s", async (_, again) => {
    const result = await named(
      (pane) => {
        typing(pane);
        expect(pane.type(" kept", 0).status).toBe("applied");
      },
      { builds: 2, again, kept: " kept" },
    );
    expect(result.text[0]).toBe("alpha kept");
    expect(result.recovered).toBe("XY");
  });

  // Why the naming row is not cut to the items that can be placed: it names copies too. The iPad joined "beta" into
  // "alpha"; the server lost the browser's deletion, so the join deletes the "beta" that is back, and only the copy is left.
  it.each([1, 2] as const)("keeps text the iPad moved and the naming row names, with %s build(s)", async (builds) => {
    const result = await named(join, { builds, body: [p("alpha"), p("beta")] });
    expect(occurrences(result.text.join(" ").replace("alphabeta", "alpha beta"), "beta")).toBe(1);
    expect(result.recovered).toBe("Y");
  });
});
