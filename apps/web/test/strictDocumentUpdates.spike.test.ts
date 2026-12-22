import { type Node as PMNode } from "@tiptap/pm/model";
import { type EditorState } from "@tiptap/pm/state";
import * as Y from "yjs";
import { describe, expect, test, vi } from "vitest";
import { MoveTracker } from "../../../packages/document-model/src/index";
import { apply, bindDocument, blocksInOrder, clone, deleteKey, enter, range, schema, serialized, webPeer } from "./documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

/**
 * SPIKE for the strict mode of the device Document update route (apps/server/src/mobile/documents/README.md,
 * "Strict updates"). Throwaway: the permanent tests go to the server against the real route.
 *
 * `stage` stages a batch the way `applyDocumentUpdates` does (a fresh Y.Doc from the server's encoded state, each
 * update applied in order) and runs the proposed check: refuse when a fresh update leaves content it inserts deleted
 * on arrival, or deletes existing content, unless the batch's delete sets name that content. Content: sequence items
 * (no `parentSub`) holding text, an embed or a node. The browser is y-tiptap's sync plugin on a ProseMirror state
 * (the web's harness), the server a document that collects garbage, the iPad the document model with its real
 * `MoveTracker` on a document that keeps deleted content.
 */

const CONTENT_REFS = new Set([4, 5, 7]); // ContentString, ContentEmbed, ContentType
const PARENT_SUB = 0b10_0000; // Item info BIT6: the item is a map entry (an attribute)
type Reason = "arrives_deleted" | "deletes_unnamed";
type Finding = { id: string; reason: Reason; client: number; clock: number; len: number };
type DeleteSet = ReturnType<typeof Y.createDeleteSet>;

function decode(bytes: Uint8Array) {
  const infos: number[] = [];
  class Capture extends Y.UpdateDecoderV1 {
    readInfo() {
      const info = super.readInfo();
      infos.push(info);
      return info;
    }
  }
  const { structs, ds } = Y.decodeUpdateV2(bytes, Capture as unknown as typeof Y.UpdateDecoderV2);
  return { structs, ds, infos };
}

/** Read-only walk over the store's structs covering [from, to) of one client. */
function walk(doc: Y.Doc, client: number, from: number, to: number, visit: (struct: Y.Item | Y.GC, start: number, end: number) => void) {
  const structs = doc.store.clients.get(client);
  if (!structs) return;
  for (let i = Y.findIndexSS(structs, from); i < structs.length; i++) {
    const struct = structs[i]!;
    if (struct.id.clock >= to) break;
    visit(struct, Math.max(from, struct.id.clock), Math.min(to, struct.id.clock + struct.length));
  }
}

function covered(ds: DeleteSet, { client, clock, len }: Finding) {
  const ranges = ds.clients.get(client) ?? [];
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = ranges[mid]!;
    if (r.clock + r.len <= clock) lo = mid + 1;
    else if (r.clock > clock) hi = mid - 1;
    else return r.clock + r.len >= clock + len;
  }
  return false;
}

type Row = { id: string; bytes: Uint8Array };
let rowCount = 0;
const row = (bytes: Uint8Array): Row => ({ id: `u${++rowCount}`, bytes });

/** Stages `rows` on the server's state as `applyDocumentUpdates` does. Strict: the first unnamed finding, or none. */
function stage(server: Y.Doc, rows: Row[], strict = true) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(server));
  const findings: Finding[] = [];
  const named: DeleteSet[] = [];
  let current: string | undefined;
  // Runs inside the update's transaction after its delete set is complete and before the collection (gc) replaces
  // deleted items: their content and parent are still readable.
  const observe = (transaction: Y.Transaction) => {
    if (transaction.local || current === undefined) return;
    for (const [client, items] of transaction.deleteSet.clients) {
      const before = transaction.beforeState.get(client) ?? 0;
      for (const { clock, len } of items) {
        const end = Math.min(clock + len, before);
        if (clock >= end) continue;
        walk(doc, client, clock, end, (struct, start, stop) => {
          if (struct instanceof Y.Item && struct.parentSub === null && CONTENT_REFS.has(struct.content.getRef()))
            findings.push({ id: current!, reason: "deletes_unnamed", client, clock: start, len: stop - start });
        });
      }
    }
  };
  if (strict) doc.on("beforeObserverCalls", observe);
  for (const { id, bytes } of rows) {
    const decoded = strict ? decode(bytes) : undefined;
    const before = new Map<number, number>();
    if (decoded) {
      named.push(decoded.ds);
      for (const struct of decoded.structs) if (!before.has(struct.id.client)) before.set(struct.id.client, Y.getState(doc.store, struct.id.client));
    }
    current = id;
    Y.applyUpdate(doc, bytes);
    current = undefined;
    if (doc.store.pendingStructs || doc.store.pendingDs) return { refused: "document_dependencies_missing" as const, findings, doc };
    if (!decoded) continue;
    decoded.structs.forEach((struct, i) => {
      const info = decoded.infos[i]!;
      if (!(struct instanceof Y.Item) || !CONTENT_REFS.has(info & 0b1_1111) || info & PARENT_SUB) return;
      const { client, clock } = struct.id;
      const from = Math.max(clock, before.get(client)!);
      const to = clock + struct.length;
      if (from < to)
        walk(doc, client, from, to, (stored, start, stop) => {
          if (stored.deleted) findings.push({ id, reason: "arrives_deleted", client, clock: start, len: stop - start });
        });
    });
  }
  const all = Y.mergeDeleteSets(named);
  const unnamed = findings.find((finding) => !covered(all, finding));
  return { refused: unnamed ? ({ id: unnamed.id, reason: unnamed.reason } as const) : undefined, findings, doc };
}

// ---------------------------------------------------------------------------------------------------------------
// Replicas

const p = (text: string) => schema.node("paragraph", null, text ? schema.text(text) : undefined);
const li = (text: string) => schema.node("listItem", null, [p(text)]);
const ul = (...items: PMNode[]) => schema.node("bulletList", null, items);
const docOf = (...nodes: PMNode[]) => schema.node("doc", null, nodes);

function ipadOf(source: Y.Doc, clientID = 900) {
  const doc = new Y.Doc({ gc: false });
  doc.clientID = clientID;
  doc.getXmlFragment("default");
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
  const tracker = new MoveTracker(doc);
  const model = bindDocument(doc.getXmlFragment("default"));
  const rows: Row[] = [];
  // A row per local transaction (an edit or a repair), as the iPad's journal has it; applied server state is not one.
  doc.on("update", (update: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
    if (transaction.local) rows.push(row(update));
  });
  return { doc, tracker, model, rows };
}
type Ipad = ReturnType<typeof ipadOf>;

/** What `to` lacks of `from`, applied (a browser save to the room, or the server's room to the browser). */
const sync = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
/** The iPad reads the server (a snapshot difference) and repairs; the repair's rows join the unsent ones. */
function read(ipad: Ipad, server: Y.Doc) {
  sync(server, ipad.doc);
  ipad.tracker.repair(Y.snapshot(server));
}
/** Sends the unsent rows; on acceptance the server applies them and they are acknowledged. */
function send(ipad: Ipad, server: Y.Doc, strict = true) {
  const result = stage(server, ipad.rows, strict);
  if (!result.refused) {
    for (const { bytes } of ipad.rows) Y.applyUpdate(server, bytes);
    ipad.rows.splice(0);
  }
  return result.refused;
}

const textOf = (doc: Y.Doc) =>
  doc
    .getXmlFragment("default")
    .toArray()
    .map((node) => (node as Y.XmlElement).toString().replace(/<[^>]+>/g, ""));
const startOf = (state: EditorState, index: number) => {
  let pos = 1;
  for (let i = 0; i < index; i++) pos += state.doc.child(i).nodeSize;
  return pos;
};
const endOf = (state: EditorState, index: number) => startOf(state, index) + state.doc.child(index).content.size;

function setup(base: PMNode) {
  const seed = serialized(base, 1);
  const server = clone(seed, 2);
  const webDoc = clone(seed, 3);
  const view = webPeer(webDoc);
  const ipad = ipadOf(seed);
  return { server, webDoc, view, ipad };
}
const blocks = (ipad: Ipad) => ipad.model.project().blocks;
const textBlockRef = (ipad: Ipad, index: number) => blocksInOrder(blocks(ipad)).filter((block) => block.kind === "text-block")[index]!.ref;
const type = (ipad: Ipad, index: number, offset: number, text: string) =>
  expect(apply(ipad.model, { type: "replaceText", range: range(textBlockRef(ipad, index), offset), text })).toMatchObject({ ok: true });
const join = (ipad: Ipad, first: number) =>
  expect(apply(ipad.model, { type: "joinBlocks", block: blocks(ipad)[first]!.ref, next: blocks(ipad)[first + 1]!.ref })).toMatchObject({ ok: true });

// ---------------------------------------------------------------------------------------------------------------

describe("dead on arrival: the iPad types into a paragraph the browser joined away (real Backspace)", () => {
  test("refused; after the read the iPad's follow repair names the typing and the batch passes", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("Alpha line"), p("Beta line")));
    type(ipad, 1, 9, " ipad");
    expect(deleteKey(view, "Backspace", startOf(view.state, 1))).toBe(true);
    sync(webDoc, server);
    expect(textOf(server)).toEqual(["Alpha lineBeta line"]);
    const typing = [...ipad.rows];
    expect(send(ipad, server)).toEqual({ id: typing[0]!.id, reason: "arrives_deleted" });
    // Without strict mode the same batch is taken and the typing shows nowhere (today's loss).
    expect(textOf(stage(server, typing, false).doc)).toEqual(["Alpha lineBeta line"]);
    read(ipad, server);
    expect(ipad.rows.length).toBeGreaterThan(typing.length); // the typing row plus the follow repair
    expect(send(ipad, server)).toBeUndefined();
    expect(textOf(server)).toEqual(["Alpha lineBeta line ipad"]);
    sync(server, webDoc);
    view.destroy();
  });

  test("the same batch with a hand-made delete set naming the dead characters passes", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("Alpha line"), p("Beta line")));
    type(ipad, 1, 9, " ipad");
    expect(deleteKey(view, "Backspace", startOf(view.state, 1))).toBe(true);
    sync(webDoc, server);
    const typing = ipad.rows.splice(0);
    // A zero-struct update whose delete set names exactly the typed characters (the device knowingly drops them),
    // made by deleting them in a copy of the iPad's document.
    const copy = new Y.Doc({ gc: false });
    copy.clientID = 950;
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(ipad.doc));
    const named: Uint8Array[] = [];
    copy.on("update", (update: Uint8Array) => named.push(update));
    const text = (copy.getXmlFragment("default").get(1) as Y.XmlElement).get(0) as Y.XmlText;
    text.delete(9, 5);
    expect(Y.decodeUpdate(named[0]!).structs).toHaveLength(0);
    const drop = row(named[0]!);
    const partial = new Y.Doc({ gc: false });
    Y.applyUpdate(partial, Y.encodeStateAsUpdate(ipad.doc));
    const part: Uint8Array[] = [];
    partial.on("update", (update: Uint8Array) => part.push(update));
    ((partial.getXmlFragment("default").get(1) as Y.XmlElement).get(0) as Y.XmlText).delete(9, 3);
    expect(stage(server, typing).refused).toEqual({ id: typing[0]!.id, reason: "arrives_deleted" });
    expect(stage(server, [...typing, drop]).refused).toBeUndefined();
    // Naming only part of it is not enough; and the names may come before or after the typing in the batch only when
    // the server already holds what they name.
    expect(stage(server, [...typing, row(part[0]!)]).refused).toEqual({ id: typing[0]!.id, reason: "arrives_deleted" });
    expect(stage(server, [drop, ...typing]).refused).toBe("document_dependencies_missing");
    view.destroy();
  });
});

describe("kills unseen content: the iPad joins a paragraph the browser is typing into", () => {
  test("refused; after the read the iPad's rescue names the browser's typing and the batch keeps it", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("Alpha line"), p("Beta line")));
    join(ipad, 0);
    view.dispatch(view.state.tr.insertText(" browser", endOf(view.state, 1)));
    sync(webDoc, server);
    const joinRows = [...ipad.rows];
    expect(send(ipad, server)).toEqual({ id: joinRows[0]!.id, reason: "deletes_unnamed" });
    // Without strict mode the join is taken and the browser's typing is gone for good.
    expect(textOf(stage(server, joinRows, false).doc)).toEqual(["Alpha lineBeta line"]);
    read(ipad, server);
    expect(send(ipad, server)).toBeUndefined();
    expect(textOf(server)).toEqual(["Alpha lineBeta line browser"]);
    sync(server, webDoc);
    view.destroy();
  });

  test("liveness: refused while the browser types between each read and send, accepted at the first quiet round", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("Alpha line"), p("Beta line")));
    join(ipad, 0);
    let requests = 0;
    let refusals = 0;
    for (let round = 0; round < 10; round++) {
      if (round < 4) {
        // The browser types after the iPad's last read: unseen again.
        view.dispatch(view.state.tr.insertText(`${round}`, endOf(view.state, view.state.doc.childCount - 1)));
        sync(webDoc, server);
      }
      requests++;
      if (!send(ipad, server)) break;
      refusals++;
      requests++; // the snapshot read
      read(ipad, server);
    }
    expect({ refusals, requests }).toEqual({ refusals: 4, requests: 9 });
    expect(textOf(server)).toEqual(["Alpha lineBeta line0123"]);
    view.destroy();
  });
});

describe("accepted: ordinary concurrency", () => {
  test("concurrent typing in a live paragraph", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("Alpha line"), p("Beta line")));
    type(ipad, 0, 5, " ipad");
    view.dispatch(view.state.tr.insertText(" web", endOf(view.state, 0)));
    sync(webDoc, server);
    expect(send(ipad, server)).toBeUndefined();
    expect(textOf(server)).toEqual(["Alpha ipad line web", "Beta line"]);
    view.destroy();
  });

  test("concurrent deletes of the same and of neighbouring text", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("Alpha line"), p("Beta line")));
    expect(apply(ipad.model, { type: "replaceText", range: range(textBlockRef(ipad, 0), 0, 6), text: "" })).toMatchObject({ ok: true });
    view.dispatch(view.state.tr.delete(startOf(view.state, 0) + 3, startOf(view.state, 0) + 8));
    sync(webDoc, server);
    expect(send(ipad, server)).toBeUndefined();
    view.destroy();
  });

  test("concurrent attribute and edit-stamp writes on the same block, and a stamp on a block the browser deleted", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("Alpha line"), p("Beta line")));
    const [first, second] = ipad.doc.getXmlFragment("default").toArray() as Y.XmlElement[];
    ipad.doc.transact(() => {
      first!.setAttribute("editedBy", "ipad");
      first!.setAttribute("editedAt", 1 as never);
      first!.setAttribute("textAlign", "right");
      second!.setAttribute("editedBy", "ipad");
    });
    const firstNode = view.state.doc.child(0);
    view.dispatch(view.state.tr.setNodeMarkup(0, undefined, { ...firstNode.attrs, editedBy: "web", editedAt: 2, textAlign: "center" }));
    view.dispatch(view.state.tr.delete(startOf(view.state, 1) - 1, endOf(view.state, 1) + 1)); // the browser deletes block 2
    sync(webDoc, server);
    const result = stage(server, ipad.rows);
    // Map entries lose last-writer-wins conflicts or land on a deleted block: never content.
    expect(result.refused).toBeUndefined();
    view.destroy();
  });

  test("the iPad's setBlockType and heading level against the browser's", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("Alpha line"), p("Beta line")));
    expect(apply(ipad.model, { type: "setBlockType", block: blocks(ipad)[0]!.ref, blockType: "heading", level: 2 })).toMatchObject({ ok: true });
    view.dispatch(view.state.tr.setBlockType(startOf(view.state, 0), startOf(view.state, 0), schema.nodes.heading!, { level: 3 }));
    sync(webDoc, server);
    const result = stage(server, ipad.rows);
    // Reported, not asserted: whether a block type change is a node replacement on both sides.
    console.log("setBlockType vs browser heading:", result.refused ?? "accepted", textOf(server));
    view.destroy();
  });
});

describe("formatting marks (decided: not content)", () => {
  test("the browser bolds text in a paragraph the iPad joins: accepted, the bold goes with the original", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("Alpha line"), p("Beta line")));
    join(ipad, 0);
    view.dispatch(view.state.tr.addMark(startOf(view.state, 1), startOf(view.state, 1) + 4, schema.marks.bold!.create()));
    sync(webDoc, server);
    const result = stage(server, ipad.rows);
    expect(result.refused).toBeUndefined();
    // The join's own deletions are findings it names; the browser's (client 3) bold items are no finding.
    expect(result.findings.filter((f) => f.client === 3)).toEqual([]);
    view.destroy();
  });

  test("the iPad bolds text in a paragraph the browser joined away: accepted, the iPad's bold arrives deleted", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("Alpha line"), p("Beta line")));
    expect(apply(ipad.model, { type: "toggleMark", range: range(textBlockRef(ipad, 1), 0, 4), mark: "bold" })).toMatchObject({ ok: true });
    expect(deleteKey(view, "Backspace", startOf(view.state, 1))).toBe(true);
    sync(webDoc, server);
    expect(stage(server, ipad.rows).refused).toBeUndefined();
    view.destroy();
  });
});

describe("realistic browser edits through the real binding meeting the iPad's typing", () => {
  test("browser Enter in the middle of the paragraph the iPad types at the end of", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("Alpha line"), p("Beta line")));
    type(ipad, 0, 10, " ipad");
    view.dispatch(enter(view.state, startOf(view.state, 0) + 5)!);
    sync(webDoc, server);
    const result = stage(server, ipad.rows);
    console.log("browser Enter mid / iPad types at end:", result.refused ?? "accepted", textOf(result.doc));
    expect(result.refused).toBeUndefined();
    view.destroy();
  });

  test("browser Enter at the start of the paragraph the iPad types into", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("Alpha line"), p("Beta line")));
    type(ipad, 0, 5, " ipad");
    view.dispatch(enter(view.state, startOf(view.state, 0))!);
    sync(webDoc, server);
    const result = stage(server, ipad.rows);
    console.log("browser Enter at start / iPad types mid:", result.refused ?? "accepted", textOf(result.doc));
    view.destroy();
  });

  test("browser Backspace-join of the paragraph the iPad types into: refused; into the paragraph it joins into: accepted", () => {
    const into = setup(docOf(p("Alpha line"), p("Beta line")));
    type(into.ipad, 0, 5, " ipad");
    expect(deleteKey(into.view, "Backspace", startOf(into.view.state, 1))).toBe(true);
    sync(into.webDoc, into.server);
    expect(stage(into.server, into.ipad.rows).refused).toBeUndefined();
    into.view.destroy();
    const away = setup(docOf(p("Alpha line"), p("Beta line")));
    type(away.ipad, 1, 2, " ipad");
    expect(deleteKey(away.view, "Backspace", startOf(away.view.state, 1))).toBe(true);
    sync(away.webDoc, away.server);
    expect(stage(away.server, away.ipad.rows).refused).toMatchObject({ reason: "arrives_deleted" });
    away.view.destroy();
  });

  test("browser rewrites a word in the paragraph the iPad types into", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("the cat sat on the mat"), p("Beta line")));
    type(ipad, 0, 22, " ipad");
    const s = startOf(view.state, 0);
    view.dispatch(view.state.tr.insertText("dog", s + 4, s + 7));
    sync(webDoc, server);
    const result = stage(server, ipad.rows);
    console.log("browser rewrite / iPad types:", result.refused ?? "accepted", textOf(result.doc));
    expect(result.refused).toBeUndefined();
    view.destroy();
  });

  test("browser replaces the whole paragraph text (select all in the block, type)", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("the cat sat on the mat"), p("Beta line")));
    type(ipad, 0, 22, " ipad");
    view.dispatch(view.state.tr.insertText("something else", startOf(view.state, 0), endOf(view.state, 0)));
    sync(webDoc, server);
    const result = stage(server, ipad.rows);
    console.log("browser replaces paragraph text / iPad types:", result.refused ?? "accepted", textOf(result.doc));
    view.destroy();
  });

  test("browser types into a paragraph of two text nodes (y-tiptap merges the second away) while the iPad types into the second", () => {
    const base = new Y.Doc();
    base.clientID = 1;
    const paragraph = new Y.XmlElement("paragraph");
    base.getXmlFragment("default").insert(0, [paragraph]);
    paragraph.insert(0, [new Y.XmlText("web")]);
    const writer = clone(base, 900);
    (writer.getXmlFragment("default").get(0) as Y.XmlElement).insert(1, [new Y.XmlText("ipad")]);
    sync(writer, base);
    const server = clone(base, 2);
    const webDoc = clone(base, 3);
    const view = webPeer(webDoc);
    const ipad = ipadOf(base, 901);
    type(ipad, 0, 7, "Z");
    view.dispatch(view.state.tr.insertText("W", endOf(view.state, 0)));
    sync(webDoc, server);
    const result = stage(server, ipad.rows);
    console.log("two text nodes merged by the browser / iPad types into the second:", result.refused ?? "accepted", textOf(result.doc));
    view.destroy();
  });

  test("browser Enter in a list item the iPad types at the end of", () => {
    const { server, webDoc, view, ipad } = setup(docOf(ul(li("one"), li("two"))));
    type(ipad, 0, 3, " ipad");
    const tr = enter(view.state, 4);
    if (tr) view.dispatch(tr);
    sync(webDoc, server);
    const result = stage(server, ipad.rows);
    console.log("browser list Enter / iPad types in item:", result.refused ?? "accepted", textOf(result.doc));
    view.destroy();
  });
});

describe("what the iPad must add: own nodes that die with their parent", () => {
  test("the iPad's Enter makes a list item; the browser deletes the whole list: refused, and still refused after the read", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("Intro"), ul(li("one"), li("two"))));
    expect(apply(ipad.model, { type: "splitBlock", block: textBlockRef(ipad, 2), offset: 3 })).toMatchObject({ ok: true });
    type(ipad, 3, 0, "three");
    const list = view.state.doc.child(1);
    view.dispatch(view.state.tr.delete(startOf(view.state, 1) - 1, startOf(view.state, 1) - 1 + list.nodeSize));
    sync(webDoc, server);
    const first = send(ipad, server);
    expect(first).toMatchObject({ reason: "arrives_deleted" });
    read(ipad, server);
    const second = stage(server, ipad.rows);
    const unnamed = second.findings.filter(
      (f) => !Y.isDeleted(Y.mergeDeleteSets(ipad.rows.map((r) => Y.decodeUpdate(r.bytes).ds)), { client: f.client, clock: f.clock }),
    );
    console.log(
      "own list item under a deleted list, after read and repair:",
      second.refused ?? "accepted",
      "unnamed:",
      JSON.stringify(unnamed),
      textOf(server),
    );
    view.destroy();
  });

  test("the iPad inserts a hard break in a paragraph the browser joins away", () => {
    const { server, webDoc, view, ipad } = setup(docOf(p("Alpha line"), p("Beta line")));
    expect(apply(ipad.model, { type: "insertHardBreak", block: textBlockRef(ipad, 1), offset: 4 })).toMatchObject({ ok: true });
    expect(deleteKey(view, "Backspace", startOf(view.state, 1))).toBe(true);
    sync(webDoc, server);
    expect(send(ipad, server)).toMatchObject({ reason: "arrives_deleted" });
    read(ipad, server);
    const second = stage(server, ipad.rows);
    console.log("own hard break in a joined-away paragraph, after read and repair:", second.refused ?? "accepted", textOf(second.doc));
    view.destroy();
  });
});

describe("the collected and the uncollected server", () => {
  for (const gc of [true, false]) {
    test(`dead typing is found whether the server collected the deleted paragraph (gc: ${gc})`, () => {
      const seed = serialized(docOf(p("Alpha line"), p("Beta line")), 1);
      const server = new Y.Doc({ gc });
      server.clientID = 2;
      Y.applyUpdate(server, Y.encodeStateAsUpdate(seed));
      const webDoc = clone(seed, 3);
      const view = webPeer(webDoc);
      const ipad = ipadOf(seed);
      type(ipad, 1, 9, " ipad");
      expect(deleteKey(view, "Backspace", startOf(view.state, 1))).toBe(true);
      sync(webDoc, server);
      expect(stage(server, ipad.rows).refused).toMatchObject({ reason: "arrives_deleted" });
      view.destroy();
    });
  }
});

describe("cost", () => {
  test("strict staging against plain staging on a large Document", () => {
    const seed = new Y.Doc();
    seed.clientID = 1;
    seed.transact(() => {
      for (let i = 0; i < 1500; i++) {
        const node = new Y.XmlElement("paragraph");
        node.insert(0, [new Y.XmlText(`${i} `.padEnd(200, "lorem ipsum "))]);
        seed.getXmlFragment("default").push([node]);
      }
    });
    const server = clone(seed, 2);
    const device = ipadOf(seed);
    const typing: Row[] = [];
    for (let i = 0; i < 16; i++) {
      const at = device.rows.length;
      type(device, i * 50, 10, `edit ${i}`);
      typing.push(...device.rows.slice(at));
    }
    // A delete of 500 paragraphs: the worst case for the kill walk (every deleted item is visited).
    const wide = ipadOf(seed, 901);
    wide.doc.transact(() => wide.doc.getXmlFragment("default").delete(0, 500));
    const time = (rows: Row[], strict: boolean) => {
      const runs: number[] = [];
      for (let i = 0; i < 15; i++) {
        const start = performance.now();
        stage(server, rows, strict);
        runs.push(performance.now() - start);
      }
      return runs.sort((a, b) => a - b)[7]!;
    };
    const report = {
      bytes: Y.encodeStateAsUpdate(server).length,
      typing16: { plain: time(typing, false), strict: time(typing, true) },
      delete500: { plain: time(wide.rows, false), strict: time(wide.rows, true) },
    };
    console.log("median ms over 15 runs:", JSON.stringify(report));
    expect(stage(server, wide.rows).refused).toBeUndefined();
  });
});
