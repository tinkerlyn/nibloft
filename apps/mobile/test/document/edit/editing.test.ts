import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DocumentEditing } from "../../../src/document/edit/editing";
import { appendDocumentEdit, prependDocumentEdit } from "../../../src/document/edit/journal";
import type { RemoteWire } from "../../../src/document/edit/remote";
import { holdDocumentEdits } from "../../../src/policy/document-access";
import { blockText, type Delivery } from "../../../src/document/input/protocol";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, occurrences, paragraphs, world, type Launch, type World } from "./session-fixture";
import { ViewModel } from "./view";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

/**
 * The editor screen's sessions (`DocumentEditing`) and the drafts' helpers it uses, on a real replica, journal and
 * sender against the fake Document routes.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const { paragraph, node } = content;
const p = (value: string) => paragraph(null, value);

function seed(w: World, body: readonly ContentNode[], pageId = "p") {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  w.server.web(pageId, Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

/** The screen's registry on the launch's replica, drafts and sender, as `openDocumentEditing` builds it. */
function screen(w: World, d: Launch) {
  const wire: RemoteWire = {
    changes: async (generation, documents, beforeSend) => {
      await beforeSend();
      beforeSend.checkAtDispatch?.();
      return w.server.changes(generation, documents);
    },
    snapshot: async (pageId, generation, stateVector, beforeSend) => {
      await beforeSend();
      beforeSend.checkAtDispatch?.();
      return w.server.snapshotAt(pageId, generation, stateVector);
    },
  };
  const held: string[] = [];
  const editing = new DocumentEditing(
    {
      replica: d.replica,
      drafts: d.drafts,
      downloads: {
        holdForEditing: (pageId) => {
          held.push(pageId);
          return () => void held.splice(held.indexOf(pageId), 1);
        },
      },
      wire,
      available: d.alive,
      active: () => true,
      newId: w.newId,
      tracking: { user: { id: "ipad", name: "iPad" }, now: w.time.real },
      timers: w.time.timers,
      clock: w.time.now,
    },
    "https://notes.example.com",
  );
  cleanup.push(async () => editing.destroy());
  return { editing, held };
}

/** A pane as the editor screen holds one: the display a Swift view would show, from the deliveries it gets. */
function pane(editing: DocumentEditing, pageId = "p") {
  let view: ViewModel | undefined;
  let sequence = 0;
  const deliveries: Delivery[] = [];
  const opened = editing.open(pageId, (delivery) => {
    deliveries.push(delivery);
    if (delivery.type === "snapshot") view = new ViewModel(delivery.snapshot);
    else view?.receive(delivery);
  });
  const lastText = () => view!.blocks.findLastIndex((block) => block.kind !== "card" && block.kind !== "divider");
  return {
    opened,
    deliveries,
    get view() {
      return view;
    },
    text: () => view?.blocks.map(blockText) ?? [],
    type(text: string) {
      const block = view!.blocks[lastText()]!;
      const at = deliveries.length;
      opened.receive({
        type: "edits",
        revision: view!.revision,
        edits: [{ sequence: ++sequence, edit: { type: "insert", at: { block: block.ref, offset: blockText(block).length }, text } }],
      });
      const acks = deliveries.slice(at).find((delivery) => delivery.type === "acks");
      return acks?.type === "acks" ? acks.acks[0] : undefined;
    },
  };
}

async function settle(w: World, d: Launch, editing: DocumentEditing, pageId = "p") {
  await w.time.advance(0);
  await editing.sessions.session(pageId)?.settled();
  await d.drafts.journal.settled();
  await w.time.advance(0);
}

it("opens a session only while a pane shows the page, and closes it with the last pane", async () => {
  const w = await world(cleanup);
  seed(w, [p("alpha")]);
  const d = await w.launch();
  await d.download();
  const { editing, held } = screen(w, d);
  const a = pane(editing);
  await settle(w, d, editing);
  expect(a.text()).toEqual(["alpha"]);
  expect(editing.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
  expect(held).toEqual(["p"]);
  const b = pane(editing);
  a.opened.close();
  expect(editing.sessions.session("p")).toBeDefined();
  b.opened.close();
  // The page left the screen: its session is closed, its download hold released, and no card can be read from it.
  expect(editing.sessions.session("p")).toBeUndefined();
  expect(held).toEqual([]);
});

it("tells the screen once its sessions are destroyed, so a page still on screen asks for them again", async () => {
  const w = await world(cleanup);
  seed(w, [p("alpha")]);
  const d = await w.launch();
  await d.download();
  const { editing } = screen(w, d);
  const a = pane(editing);
  await settle(w, d, editing);
  const destroyed = vi.fn();
  const stop = editing.onDestroyed(destroyed);
  const stopped = vi.fn();
  editing.onDestroyed(stopped)();
  editing.destroy();
  editing.destroy();
  expect(destroyed).toHaveBeenCalledTimes(1);
  expect(stopped).not.toHaveBeenCalled();
  expect(a.opened.session.state).toEqual({ status: "closed" });
  // Asked after the fact, it answers at once.
  const late = vi.fn();
  editing.onDestroyed(late);
  expect(late).toHaveBeenCalledTimes(1);
  stop();
});

it("reads a card's block for its sheet, named as the card is", async () => {
  const w = await world(cleanup);
  seed(w, [p("alpha"), node("callout", { emoji: "💡" }, p("inside the callout"))]);
  const d = await w.launch();
  await d.download();
  const { editing } = screen(w, d);
  const a = pane(editing);
  await settle(w, d, editing);
  const card = a.view!.blocks.find((block) => block.kind === "card")!;
  expect(card).toBeDefined();
  const sheet = editing.card("p", card.ref);
  expect(sheet?.block.kind).toBe("callout");
  expect(sheet?.label).toBe(card.label);
  expect(JSON.stringify(sheet?.block)).toContain("inside the callout");
  expect(editing.card("p", "not a ref")).toBeUndefined();
  a.opened.close();
  expect(editing.card("p", card.ref)).toBeUndefined();
});

it("shows a sender block with the unsent typing for Copy, and Discard reopens the page without it", async () => {
  const w = await world(cleanup);
  seed(w, [p("alpha")]);
  const d = await w.launch();
  await d.download();
  const { editing } = screen(w, d);
  const a = pane(editing);
  await settle(w, d, editing);
  expect(a.type(" typed")?.status).toBe("applied");
  await settle(w, d, editing);
  w.fault.send = () => refuse(400, "invalid_input");
  await d.send();
  await settle(w, d, editing);
  expect(await d.drafts.editorBlock("p")).toEqual({ blocked: "rejected", blockedCatalog: expect.anything(), draft: false });
  expect(editing.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "rejected" });
  expect(await d.drafts.editorTyped("p")).toBe(" typed");
  expect(a.type(" more")).toMatchObject({ status: "refused", reason: "read-only" });

  expect(await d.drafts.editorServerRows("p")).toBe(false);
  const reset = vi.spyOn(d.drafts.sender, "reset");
  await d.drafts.discardEdits("p");
  // The sender forgets the page's waits and refusal counts with the rows.
  expect(reset).toHaveBeenCalledWith("p");
  editing.sessions.session("p")!.retry();
  await settle(w, d, editing);
  expect(await d.drafts.editorBlock("p")).toEqual({ blocked: null, blockedCatalog: null, draft: false });
  expect(await d.drafts.editorTyped("p")).toBe("");
  expect(editing.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
  // The editing document was built again from the replica: the discarded typing is gone from the display too.
  expect(a.text()).toEqual(["alpha"]);
  w.fault.send = undefined;
  expect(a.type(" after")?.status).toBe("applied");
  await settle(w, d, editing);
  await d.send();
  expect(paragraphs(w.server.doc("p"))).toEqual(["alpha after"]);
  expect(occurrences(paragraphs(w.server.doc("p")).join("\n"), "typed")).toBe(0);
});

it("keeps a team page's edits and their block when access ends under the banner: no Copy, and Discard says it did nothing", async () => {
  const w = await world(cleanup, undefined, { team: true });
  seed(w, [p("alpha")]);
  const d = await w.launch();
  await d.download();
  const { editing } = screen(w, d);
  const a = pane(editing);
  await settle(w, d, editing);
  expect(a.type(" typed")?.status).toBe("applied");
  await settle(w, d, editing);
  w.fault.send = () => refuse(400, "invalid_input");
  await d.send();
  await settle(w, d, editing);
  expect(await d.drafts.editorTyped("p")).toBe(" typed");
  const stored = () =>
    d.replica.read(
      `SELECT u.operation_id, u.bytes, e.typed, h.blocked FROM document_updates u JOIN document_edits e USING (page_id, operation_id)
       LEFT JOIN document_heads h USING (page_id) WHERE u.page_id = 'p' AND u.acknowledged = 0`,
    );
  const before = await stored();
  expect(before).toMatchObject([{ typed: " typed", blocked: "rejected" }]);
  const changed = vi.fn();
  cleanup.push(async () => stop());
  const stop = d.drafts.subscribeEditor("p", changed);
  const reset = vi.spyOn(d.drafts.sender, "reset");

  await d.replica.write((tx) => holdDocumentEdits(tx, { pageId: "p", workspaceId: "w" }, w.catalog.generation));
  expect(changed).toHaveBeenCalled();
  expect(await d.drafts.editorBlock("p")).toBeUndefined();
  expect(await d.drafts.editorTyped("p")).toBeUndefined();
  expect(await d.drafts.editorServerRows("p")).toBe(false);
  await expect(d.drafts.discardEdits("p")).rejects.toMatchObject({ code: "forbidden" });
  expect(reset).not.toHaveBeenCalled();
  expect(await stored()).toEqual(before);
});

it("gives no typing to a Copy whose read a lock overtakes", async () => {
  const w = await world(cleanup, undefined, { team: true });
  seed(w, [p("alpha")]);
  const d = await w.launch();
  await d.download();
  const { editing } = screen(w, d);
  const a = pane(editing);
  await settle(w, d, editing);
  a.type(" typed");
  await settle(w, d, editing);
  const read = d.replica.readSnapshot.bind(d.replica);
  vi.spyOn(d.replica, "readSnapshot").mockImplementationOnce(async (work) => {
    const value = await read(work);
    await d.replica.write((tx) => holdDocumentEdits(tx, { pageId: "p", workspaceId: "w" }, w.catalog.generation));
    return value;
  });
  expect(await d.drafts.editorTyped("p")).toBeUndefined();
});

it("offers one line of typing per unsent row for Copy, without the rows that give back text the server lost", async () => {
  const w = await world(cleanup);
  seed(w, [p("alpha")]);
  const d = await w.launch();
  await d.download();
  const { editing } = screen(w, d);
  const a = pane(editing);
  await settle(w, d, editing);
  expect(a.type(" first")?.status).toBe("applied");
  await settle(w, d, editing);
  w.fault.send = () => refuse(400, "invalid_input");
  await d.send();
  await settle(w, d, editing);
  expect(await d.drafts.editorServerRows("p")).toBe(false);
  const writer = author();
  const entry = { pageId: "p", session: w.catalog.session, generation: w.catalog.generation };
  await d.replica.write(function* (tx) {
    yield* appendDocumentEdit(tx, { ...entry, operationId: w.newId(), update: writer.append("second line"), typed: "second line" });
    yield* appendDocumentEdit(tx, { ...entry, operationId: w.newId(), update: writer.extend(0, "!"), typed: "" });
    yield* prependDocumentEdit(tx, { ...entry, operationId: w.newId(), update: writer.append("the server lost this"), typed: "the server lost this" });
  });
  writer.destroy();
  expect(await d.drafts.editorTyped("p")).toBe(" first\nsecond line");
  expect(await d.drafts.editorServerRows("p")).toBe(true);
});

it("leaves a page created on this iPad to the drafts' Discard", async () => {
  const w = await world(cleanup);
  seed(w, [p("alpha")]);
  const d = await w.launch();
  await d.download();
  await d.replica.write(function* (tx) {
    yield* tx.run(
      { table: "document_drafts", key: "p" },
      "INSERT INTO document_drafts(page_id, create_id, session, generation, database_id, blocked) VALUES ('p', 'create', ?, ?, NULL, 0)",
      [w.catalog.session, w.catalog.generation],
    );
    yield* tx.run(
      { table: "document_heads", key: "p" },
      "INSERT INTO document_heads(page_id, generation, sequence, revision, blocked) VALUES ('p', ?, '0', '', 'rejected')",
      [w.catalog.generation],
    );
  });
  // The screen offers no Discard for it; called anyway, Discard says it did nothing rather than report a discard.
  expect(await d.drafts.editorBlock("p")).toEqual({ blocked: "rejected", blockedCatalog: null, draft: true });
  await expect(d.drafts.discardEdits("p")).rejects.toThrow("discarded through its draft");
  expect(await d.drafts.editorBlock("p")).toEqual({ blocked: "rejected", blockedCatalog: null, draft: true });
});

it("reopens restored sessions once sync acknowledges the restore", async () => {
  const w = await world(cleanup);
  seed(w, [p("alpha")]);
  const d = await w.launch();
  await d.download();
  let restored = true;
  Object.defineProperty(d.replica, "restoredFromBackup", { get: () => restored, configurable: true });
  const { editing } = screen(w, d);
  const a = pane(editing);
  await settle(w, d, editing);
  expect(editing.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "restored" });
  restored = false;
  await d.replica.acknowledgeRestore();
  await settle(w, d, editing);
  expect(editing.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
  expect(a.type(" ok")?.status).toBe("applied");
});
