import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { endAccountDocumentAccess } from "../../../src/document/edit/access";
import { DocumentEditing } from "../../../src/document/edit/editing";
import { appendDocumentEdit, prependDocumentEdit } from "../../../src/document/edit/journal";
import type { RemoteWire } from "../../../src/document/edit/remote";
import { holdDocumentEdits } from "../../../src/policy/document-access";
import { blockText, type Delivery } from "../../../src/document/input/protocol";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import type { SelectOption } from "../../../src/reuse/database";
import { tIn } from "../../../src/reuse/i18n";
import { purgeReplicaDerivedData } from "../../../src/storage";
import type { PageFrame } from "../../../src/sync/types";
import { page } from "../../downloads/fixtures";
import { refuse } from "./fake-server";
import { scanFiles } from "./replica-scan";
import { author, occurrences, paragraphs, RESTORED, world, type Launch, type World } from "./session-fixture";
import { ViewModel } from "./view";
import { emptyRecord } from "../../../src/document/edit/record";
import { untold } from "./record-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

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
  // A closed pane leaves nothing on a session that another pane keeps open.
  const listening = () => (Reflect.get(editing.sessions.session("p")!, "listeners") as Set<unknown>).size;
  const before = listening();
  const b = pane(editing);
  expect(listening()).toBeGreaterThan(before);
  a.opened.close();
  expect(editing.sessions.session("p")).toBeDefined();
  expect(listening()).toBe(before);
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
  seed(w, [p("alpha"), node("tabsBlock", {}, node("tabsPanel", { title: "Tab" }, p("inside the tab")))]);
  const d = await w.launch();
  await d.download();
  const { editing } = screen(w, d);
  const a = pane(editing);
  await settle(w, d, editing);
  const card = a.view!.blocks.find((block) => block.kind === "card")!;
  expect(card).toBeDefined();
  const sheet = editing.card("p", card.ref);
  expect(sheet?.block.kind).toBe("tabs");
  expect(sheet?.label).toBe(card.label);
  expect(JSON.stringify(sheet?.block)).toContain("inside the tab");
  expect(editing.card("p", "not a ref")).toBeUndefined();
  a.opened.close();
  expect(editing.card("p", card.ref)).toBeUndefined();
});

it("shows a link's title on the open page as soon as it is known, and again once the page is renamed", async () => {
  const w = await world(cleanup);
  seed(w, [
    paragraph(null, "see ", node("pageLink", { pageId: "target" })),
    node("tabsBlock", {}, node("tabsPanel", { title: "Tab" }, paragraph(null, node("pageLink", { pageId: "target" })))),
  ]);
  const d = await w.launch();
  await d.download();
  const { editing } = screen(w, d);
  const labels = (pageTitle: () => string | null | undefined) =>
    editing.setLabels({ t: (key) => tIn("en", key), locale: "en", dateOrder: "mdy", pageTitle, pluginName: () => undefined });
  labels(() => undefined);
  const a = pane(editing);
  await settle(w, d, editing);
  const shown = () => JSON.stringify(a.view!.blocks);
  expect(shown().split("…")).toHaveLength(3);
  for (const title of ["Reading list", "Renamed"]) {
    labels(() => title);
    // In the text at once, in the card with its next refresh.
    expect(shown().split(title)).toHaveLength(2);
    await vi.waitFor(() => expect(shown().split(title)).toHaveLength(3), 5000);
  }
  labels(() => null);
  await vi.waitFor(() => expect(shown().split("🔒 Page not found")).toHaveLength(3), 5000);
  expect(shown()).not.toContain("Renamed");
  expect(await d.drafts.editorBlock("p")).toMatchObject({ draft: false });
});

it("shows the key and the status of a linked item as they are now, and neither once it can't be read any more", async () => {
  const w = await world(cleanup);
  seed(w, [paragraph(null, "see ", node("pageLink", { pageId: "target", title: "Stored" }))]);
  const d = await w.launch();
  await d.download();
  const { editing } = screen(w, d);
  const labels = (title: string | null | false, status?: SelectOption) =>
    editing.setLabels({ t: (key) => tIn("en", key), locale: "en", dateOrder: "mdy", pageTitle: () => title, pageItem: () => ({ key: "WEB-12", status }) });
  labels("Fix login", { id: "o", name: "Open", color: "gray", group: "todo" });
  const a = pane(editing);
  await settle(w, d, editing);
  const link = () => a.view!.blocks[0]!.runs.find((run) => run.atom)!.atom;
  const page = { kind: "known", href: "/page/target", page: true };
  expect(link()).toEqual({
    ...page,
    label: "WEB-12 Fix login",
    item: { key: "WEB-12", status: { name: "Open", color: "gray", group: "todo" } },
    spoken: "WEB 12, Fix login, Open",
  });
  // Another status changes no word of the label, and is shown all the same.
  labels("Fix login", { id: "d", name: "Done", color: "green", group: "done" });
  expect(link()).toMatchObject({ label: "WEB-12 Fix login", item: { status: { name: "Done", group: "done" } } });
  // The native view knows five categories: one that only a newer server knows is shown as "to do".
  labels("Fix login", { id: "p", name: "Paused", color: "gray", group: "paused" as "todo" });
  expect(link()).toMatchObject({ item: { status: { name: "Paused", group: "todo" } } });
  labels(null);
  expect(link()).toEqual({ ...page, label: "🔒 Page not found" });
  labels(false);
  expect(link()).toEqual({ ...page, label: "Not on this iPad" });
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

it("keeps the discarded typing in no file of the replica, its write-ahead log included", async () => {
  const w = await world(cleanup);
  seed(w, [p("alpha")]);
  const d = await w.launch();
  await d.download();
  const { editing } = screen(w, d);
  const a = pane(editing);
  await settle(w, d, editing);
  w.fault.send = () => refuse(500, "internal");
  expect(a.type(" typed secret")?.status).toBe("applied");
  await settle(w, d, editing);
  a.opened.close();
  await settle(w, d, editing);
  expect(await d.drafts.editorTyped("p")).toBe(" typed secret");
  expect(await scanFiles(d.replica, w.root, ["typed secret"])).not.toEqual([]);

  await d.drafts.discardEdits("p");
  expect(await scanFiles(d.replica, w.root, ["typed secret"])).toEqual([]);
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
    yield* appendDocumentEdit(tx, {
      ...entry,
      operationId: w.newId(),
      update: writer.append("second line"),
      typed: "second line",
      record: untold("second line"),
    });
    yield* appendDocumentEdit(tx, { ...entry, operationId: w.newId(), update: writer.extend(0, "!"), typed: "", record: untold() });
    yield* prependDocumentEdit(tx, {
      ...entry,
      operationId: w.newId(),
      update: writer.append("the server lost this"),
      typed: "the server lost this",
      record: emptyRecord("server"),
    });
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

/** The server's text in the page and in its card. */
const TOKENS = ["qzxownerword", "qzxcardword"];

/**
 * The paths from `root` to the page's text: strings, bytes and Yjs documents reached through properties, maps, sets and
 * arrays, and what the registered documents' getters return. `skip`: the account's own stores and the test's clock,
 * which the editing is given and does not own.
 */
function pathsToText(root: object, skip = new Set(["replica", "drafts", "options", "timers", "clock", "wire", "downloads"])): string[] {
  const found = new Set<string>();
  const seen = new Set<unknown>();
  const visit = (value: unknown, path: string) => {
    if (
      typeof value === "string"
        ? TOKENS.some((token) => value.includes(token))
        : value instanceof Uint8Array && TOKENS.some((token) => Buffer.from(value).includes(token))
    )
      return void found.add(path);
    if (typeof value === "function" && path.startsWith(".documents")) return visit((value as () => unknown)(), `${path}()`);
    // Every path to a document counts, not only the first.
    if (value instanceof Y.Doc) return visit(value.getXmlFragment(DOCUMENT_FIELD).toString(), `${path}:doc`);
    if (typeof value !== "object" || value === null || value instanceof Uint8Array || seen.has(value)) return;
    seen.add(value);
    if (value instanceof Map) return value.forEach((entry, key) => visit(entry, `${path}[${String(key)}]`));
    if (value instanceof Set) return value.forEach((entry) => visit(entry, `${path}{}`));
    for (const [key, entry] of Object.entries(value)) if (!skip.has(key)) visit(entry, `${path}.${key}`);
  };
  visit(root, "");
  return [...found];
}

/** Two panes on a page holding the owner's text and a card, with typing unsent; every accessor finds the text first. */
async function openedWithCard() {
  const w = await world(cleanup);
  seed(w, [p("Owner qzxownerword"), node("tabsBlock", {}, node("tabsPanel", { title: "Tab" }, p("Card qzxcardword"))), p("tail")]);
  const d = await w.launch();
  await d.download();
  const { editing } = screen(w, d);
  const panes = [pane(editing), pane(editing)];
  await settle(w, d, editing);
  expect(panes[0]!.type(" ownunsent")?.status).toBe("applied");
  await settle(w, d, editing);
  const card = panes[0]!.view!.blocks.find((block) => block.kind === "card")!;
  expect(JSON.stringify(editing.card("p", card.ref))).toContain("qzxcardword");
  for (const { opened } of panes) expect(JSON.stringify(opened.snapshot())).toContain("qzxownerword");
  // The registered document, the session's own and the panes' are all within the walk's reach while the page is open.
  const paths = pathsToText(editing);
  expect(paths.some((path) => path.startsWith(".documents[p]"))).toBe(true);
  expect(paths.some((path) => path.startsWith(".sessions"))).toBe(true);
  return { w, d, editing, panes, card };
}
type Opened = Awaited<ReturnType<typeof openedWithCard>>;

/** Nothing of the page is reachable through any accessor of the editing, its session or its panes. */
function expectForgotten({ editing, panes, card }: Opened) {
  expect(editing.card("p", card.ref)).toBeUndefined();
  for (const { opened, deliveries } of panes) {
    expect(opened.snapshot()).toBeUndefined();
    const from = deliveries.length;
    const target = { block: card.ref, offset: 0 };
    opened.receive({ type: "edits", revision: 1, edits: [{ sequence: 99, edit: { type: "insert", at: target, text: "x" } }] });
    // A closed pane gets nothing any more; the pane of an ended session has its typing refused.
    for (const delivery of deliveries.slice(from)) expect(delivery).toEqual({ type: "acks", acks: [{ sequence: 99, status: "refused", reason: "read-only" }] });
    expect(pathsToText(opened)).toEqual([]);
  }
  expect(pathsToText(editing)).toEqual([]);
}

describe("what the editing still reaches of a page once its session is no longer open", () => {
  const endings: { name: string; end: (s: Opened) => Promise<unknown>; status: string }[] = [
    { name: "the catalog stops listing the page", end: ({ d }) => d.publish({ frames: [] }), status: "ended" },
    { name: "the page moves to the trash", end: ({ d }) => d.publish({ frames: [], trash: ["p"] }), status: "ended" },
    {
      name: "the page becomes another type",
      end: ({ d }) => d.publish({ frames: [{ ...page("p"), pageType: "whiteboard" } as PageFrame] }),
      status: "unsupported",
    },
    {
      name: "the server is restored to another generation",
      end: async ({ w, d }) => {
        w.server.restoreGeneration(RESTORED);
        await d.publish({ generation: RESTORED });
      },
      status: "waiting",
    },
    {
      name: "the server refuses the page as no Document",
      end: async ({ w, d }) => {
        w.fault.send = () => refuse(409, "unsupported_page_type");
        await d.send();
      },
      status: "unsupported",
    },
    {
      name: "the account's recovery destroys the sessions and scrubs the replica",
      end: ({ d, editing }) => {
        editing.destroy();
        return d.replica.write(function* (tx) {
          yield* endAccountDocumentAccess(tx);
          yield* purgeReplicaDerivedData(tx);
        });
      },
      status: "closed",
    },
    {
      name: "the last pane closes",
      end: async ({ panes }) => {
        for (const { opened } of panes) opened.close();
      },
      status: "closed",
    },
  ];
  for (const { name, end, status } of endings) {
    it(`${name}: nothing of it, through any accessor`, async () => {
      const s = await openedWithCard();
      const { session } = s.panes[0]!.opened;
      await end(s);
      await settle(s.w, s.d, s.editing);
      expect(session.state.status).toBe(status);
      expectForgotten(s);
    });
  }

  it("the account closing under an open session, as it reads the replica again: nothing of it either", async () => {
    const s = await openedWithCard();
    s.d.kill();
    s.editing.sessions.session("p")!.retry();
    await settle(s.w, s.d, s.editing);
    expect(s.editing.sessions.session("p")!.state).toEqual({ status: "ended" });
    expectForgotten(s);
  });

  it("reads no card from the document a session destroyed to build it again, and reads the new one", async () => {
    const { w, d, editing, panes, card } = await openedWithCard();
    const session = editing.sessions.session("p")!;
    session.retry();
    // Between the two documents the session still says it is open.
    expect(session.state.status).toBe("open");
    expect(editing.card("p", card.ref)).toBeUndefined();
    await settle(w, d, editing);
    const again = panes[0]!.view!.blocks.find((block) => block.kind === "card")!;
    expect(JSON.stringify(editing.card("p", again.ref))).toContain("qzxcardword");
  });

  it("closing one pane of an open page forgets nothing", async () => {
    const { editing, panes, card } = await openedWithCard();
    panes[0]!.opened.close();
    expect(JSON.stringify(editing.card("p", card.ref))).toContain("qzxcardword");
  });

  it("opens the page again once access returns, in the pane that stayed open: its card reads and typing is taken", async () => {
    const s = await openedWithCard();
    const { w, d, editing, panes } = s;
    await d.publish({ frames: [], trash: ["p"] });
    await settle(w, d, editing);
    expectForgotten(s);
    const states: string[] = [];
    editing.sessions.session("p")!.subscribe(({ status }) => states.push(status));
    await d.publish({ frames: [page("p")], trash: [] });
    await settle(w, d, editing);
    await d.download();
    await settle(w, d, editing);
    // The trash's block on the typing lifts with the sender's next pass; until then the page opens read-only.
    await d.send();
    await settle(w, d, editing);
    expect(editing.sessions.session("p")!.state).toEqual({ status: "open", readOnly: null });
    // One opening, and one change of its read-only state; then it rests.
    expect(states).toEqual(["waiting", "open", "open"]);
    const seen = states.length;
    await w.time.advance(60_000);
    expect(states).toHaveLength(seen);
    const card = panes[0]!.view!.blocks.find((block) => block.kind === "card")!;
    expect(JSON.stringify(editing.card("p", card.ref))).toContain("qzxcardword");
    expect(panes[0]!.text().at(-1)).toBe("tail ownunsent");
    expect(panes[0]!.type(" again")?.status).toBe("applied");
    await settle(w, d, editing);
    // Ended again, it is forgotten again.
    await d.publish({ frames: [] });
    await settle(w, d, editing);
    expectForgotten({ ...s, card });
  });
});
