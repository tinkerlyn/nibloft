import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DocumentEditing } from "../../../src/document/edit/editing";
import type { RemoteWire } from "../../../src/document/edit/remote";
import { blockText, type Delivery } from "../../../src/document/input/protocol";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { occurrences, paragraphs, world, type Launch, type World } from "./session-fixture";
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
  expect(await d.drafts.editorBlock("p")).toEqual({ blocked: "rejected", blockedCatalog: expect.anything() });
  expect(editing.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "rejected" });
  expect(await d.drafts.editorTyped("p")).toBe(" typed");
  expect(a.type(" more")).toMatchObject({ status: "refused", reason: "read-only" });

  await d.drafts.discardEdits("p");
  editing.sessions.session("p")!.retry();
  await settle(w, d, editing);
  expect(await d.drafts.editorBlock("p")).toEqual({ blocked: null, blockedCatalog: null });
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
  await d.drafts.discardEdits("p");
  expect(await d.drafts.editorBlock("p")).toEqual({ blocked: "rejected", blockedCatalog: null });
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
