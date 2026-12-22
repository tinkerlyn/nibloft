import { readFileSync, writeFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import { env } from "node:process";
import { type Node as PMNode } from "@tiptap/pm/model";
import { type EditorState } from "@tiptap/pm/state";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { MoveTracker } from "../../../packages/document-model/src/index";
import { apply, bindDocument, blocksInOrder, clone, deleteKey, enter, range, schema, serialized, webPeer, type FakeView } from "./documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

/**
 * The update bytes the server's strict-update tests replay (apps/server/test/mobile-documents-strict.test.ts): the web's
 * real binding (y-tiptap's sync plugin on a ProseMirror state) meets the iPad's document model, and the iPad's move
 * repairs (`MoveTracker`) answer what it read. The server decides; this file only records what each side writes, and
 * fails when the binding or the model writes something else. Rewrite with
 * `UPDATE_DOCUMENT_FIXTURES=1 pnpm --filter @nibloft/web test test/strictDocumentUpdateFixtures.test.ts`.
 *
 * Per scenario: `seed`, the stored body both sides start from; `browser`, what the browser saves to the room after its
 * edit; `device`, the iPad's journal rows for its edit (one per local transaction); `repair`, the rows its repair writes
 * after reading `seed` + `browser`; and where a repair leaves the iPad's own content deleted, rows that name it:
 * `names` (every own unit that is deleted), `namesText` (only its characters), `namesNodes` (only its nodes).
 */

const p = (text: string) => schema.node("paragraph", null, text ? schema.text(text) : undefined);
const li = (text: string) => schema.node("listItem", null, [p(text)]);
const ul = (...items: PMNode[]) => schema.node("bulletList", null, items);
const docOf = (...nodes: PMNode[]) => schema.node("doc", null, nodes);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

function ipadOf(source: Y.Doc, clientID = 900) {
  const doc = new Y.Doc({ gc: false });
  doc.clientID = clientID;
  doc.getXmlFragment("default");
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
  const tracker = new MoveTracker(doc);
  const model = bindDocument(doc.getXmlFragment("default"));
  const rows: Uint8Array[] = [];
  // A row per local transaction (an edit or a repair), as the iPad's journal has it; applied server state is not one.
  doc.on("update", (update: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
    if (transaction.local) rows.push(update);
  });
  return { doc, tracker, model, rows };
}
type Ipad = ReturnType<typeof ipadOf>;

const diff = (from: Y.Doc, to: Y.Doc) => Y.encodeStateAsUpdate(from, Y.encodeStateVector(to));
const startOf = (state: EditorState, index: number) => {
  let pos = 1;
  for (let i = 0; i < index; i++) pos += state.doc.child(i).nodeSize;
  return pos;
};
const endOf = (state: EditorState, index: number) => startOf(state, index) + state.doc.child(index).content.size;
const blocks = (ipad: Ipad) => ipad.model.project().blocks;
const textBlock = (ipad: Ipad, index: number) => blocksInOrder(blocks(ipad)).filter((block) => block.kind === "text-block")[index]!.ref;
const ok = (result: unknown) => expect(result).toMatchObject({ ok: true });
const type = (ipad: Ipad, index: number, offset: number, text: string) =>
  ok(apply(ipad.model, { type: "replaceText", range: range(textBlock(ipad, index), offset), text }));
const join = (ipad: Ipad, first: number) => ok(apply(ipad.model, { type: "joinBlocks", block: blocks(ipad)[first]!.ref, next: blocks(ipad)[first + 1]!.ref }));

/**
 * A zero-struct update whose delete set lists `ranges`: how a device names content it has seen. Yjs's v1 encoding: no
 * structs, then per client its ID and its ranges as clock and length, all as unsigned varints.
 */
function naming(ranges: { client: number; clock: number; len: number }[]) {
  const bytes: number[] = [];
  const varuint = (value: number) => {
    while (value > 0x7f) {
      bytes.push(0x80 | (value & 0x7f));
      value = Math.floor(value / 128);
    }
    bytes.push(value);
  };
  const byClient = new Map<number, { clock: number; len: number }[]>();
  for (const { client, clock, len } of ranges) byClient.set(client, [...(byClient.get(client) ?? []), { clock, len }]);
  varuint(0);
  varuint(byClient.size);
  for (const [client, list] of byClient) {
    varuint(client);
    varuint(list.length);
    for (const { clock, len } of list.sort((a, b) => a.clock - b.clock)) {
      varuint(clock);
      varuint(len);
    }
  }
  const update = Uint8Array.from(bytes);
  const { structs, ds } = Y.decodeUpdate(update);
  expect(structs).toHaveLength(0);
  expect([...ds.clients].flatMap(([client, list]) => list.map(({ clock, len }) => ({ client, clock, len })))).toEqual(
    [...byClient].flatMap(([client, list]) => list.map(({ clock, len }) => ({ client, clock, len }))),
  );
  return update;
}

/** The iPad's own units its document shows deleted, by kind. */
function ownDeleted(ipad: Ipad) {
  const text: { client: number; clock: number; len: number }[] = [];
  const nodes: typeof text = [];
  for (const struct of ipad.doc.store.clients.get(ipad.doc.clientID) ?? []) {
    if (!(struct instanceof Y.Item) || !struct.deleted || struct.parentSub !== null) continue;
    const range = { client: struct.id.client, clock: struct.id.clock, len: struct.length };
    if (struct.content instanceof Y.ContentString) text.push(range);
    else if (struct.content instanceof Y.ContentType) nodes.push(range);
  }
  return { text, nodes };
}

type Scenario = { base?: PMNode; device: (ipad: Ipad) => void; browser: (view: FakeView) => void; repair?: boolean; names?: boolean };

function record({ base, device, browser, repair, names }: Scenario, seed = serialized(base!, 1)) {
  const server = clone(seed, 2);
  const webDoc = clone(seed, 3);
  const view = webPeer(webDoc);
  const ipad = ipadOf(seed);
  device(ipad);
  const deviceRows = ipad.rows.splice(0);
  browser(view);
  const browserUpdate = diff(webDoc, server);
  Y.applyUpdate(server, browserUpdate);
  view.destroy();
  const result: Record<string, unknown> = { seed: b64(Y.encodeStateAsUpdate(seed)), browser: b64(browserUpdate), device: deviceRows.map(b64) };
  if (repair) {
    // The iPad reads the server and repairs against what it read.
    Y.applyUpdate(ipad.doc, diff(server, ipad.doc));
    ipad.tracker.repair(Y.snapshot(server));
    result.repair = ipad.rows.splice(0).map(b64);
  }
  if (names) {
    const { text, nodes } = ownDeleted(ipad);
    result.names = b64(naming([...text, ...nodes]));
    result.namesText = b64(naming(text));
    result.namesNodes = b64(naming(nodes));
  }
  return result;
}

const prose = () => docOf(p("Alpha line"), p("Beta line"));

const scenarios: Record<string, Scenario> = {
  // The iPad types at the end of the second paragraph; the browser's Backspace joins it into the first.
  joinedAway: {
    base: prose(),
    device: (ipad) => type(ipad, 1, 9, " ipad"),
    browser: (view) => expect(deleteKey(view, "Backspace", startOf(view.state, 1))).toBe(true),
    repair: true,
  },
  // The iPad joins the second paragraph into the first; the browser types at the end of the second.
  joinOverTyping: {
    base: prose(),
    device: (ipad) => join(ipad, 0),
    browser: (view) => view.dispatch(view.state.tr.insertText(" browser", endOf(view.state, 1))),
    repair: true,
  },
  // The iPad types into the first paragraph; the browser joins the second into it.
  joinedInto: {
    base: prose(),
    device: (ipad) => type(ipad, 0, 5, " ipad"),
    browser: (view) => expect(deleteKey(view, "Backspace", startOf(view.state, 1))).toBe(true),
  },
  enterMiddle: {
    base: prose(),
    device: (ipad) => type(ipad, 0, 10, " ipad"),
    browser: (view) => view.dispatch(enter(view.state, startOf(view.state, 0) + 5)!),
  },
  enterStart: {
    base: prose(),
    device: (ipad) => type(ipad, 0, 5, " ipad"),
    browser: (view) => view.dispatch(enter(view.state, startOf(view.state, 0))!),
  },
  wordRewritten: {
    base: docOf(p("the cat sat on the mat"), p("Beta line")),
    device: (ipad) => type(ipad, 0, 22, " ipad"),
    browser: (view) => view.dispatch(view.state.tr.insertText("dog", startOf(view.state, 0) + 4, startOf(view.state, 0) + 7)),
  },
  paragraphReplaced: {
    base: docOf(p("the cat sat on the mat"), p("Beta line")),
    device: (ipad) => type(ipad, 0, 22, " ipad"),
    browser: (view) => view.dispatch(view.state.tr.insertText("something else", startOf(view.state, 0), endOf(view.state, 0))),
  },
  listEnter: {
    base: docOf(ul(li("one"), li("two"))),
    device: (ipad) => type(ipad, 0, 3, " ipad"),
    browser: (view) => view.dispatch(enter(view.state, 4)!),
  },
  concurrentTyping: {
    base: prose(),
    device: (ipad) => type(ipad, 0, 5, " ipad"),
    browser: (view) => view.dispatch(view.state.tr.insertText(" web", endOf(view.state, 0))),
  },
  concurrentDeletes: {
    base: prose(),
    device: (ipad) => ok(apply(ipad.model, { type: "replaceText", range: range(textBlock(ipad, 0), 0, 6), text: "" })),
    browser: (view) => view.dispatch(view.state.tr.delete(startOf(view.state, 0) + 3, startOf(view.state, 0) + 8)),
  },
  // Edit stamps and an alignment on both sides; the iPad also stamps the block the browser deletes.
  attributes: {
    base: prose(),
    device: (ipad) => {
      ok(apply(ipad.model, { type: "setBlockAttribute", block: blocks(ipad)[0]!.ref, key: "textAlign", value: "right" }));
      const [first, second] = ipad.doc.getXmlFragment("default").toArray() as Y.XmlElement[];
      ipad.doc.transact(() => {
        first!.setAttribute("editedBy", "ipad");
        first!.setAttribute("editedAt", 1 as never);
        second!.setAttribute("editedBy", "ipad");
      });
    },
    browser: (view) => {
      view.dispatch(view.state.tr.setNodeMarkup(0, undefined, { ...view.state.doc.child(0).attrs, editedBy: "web", editedAt: 2, textAlign: "center" }));
      view.dispatch(view.state.tr.delete(startOf(view.state, 1) - 1, endOf(view.state, 1) + 1));
    },
  },
  blockType: {
    base: prose(),
    device: (ipad) => ok(apply(ipad.model, { type: "setBlockType", block: blocks(ipad)[0]!.ref, blockType: "heading", level: 2 })),
    browser: (view) => view.dispatch(view.state.tr.setBlockType(startOf(view.state, 0), startOf(view.state, 0), schema.nodes.heading!, { level: 3 })),
  },
  // The browser bolds the start of the paragraph the iPad joins away.
  boldInJoined: {
    base: prose(),
    device: (ipad) => join(ipad, 0),
    browser: (view) => view.dispatch(view.state.tr.addMark(startOf(view.state, 1), startOf(view.state, 1) + 4, schema.marks.bold!.create())),
  },
  // The iPad bolds the start of the paragraph the browser joins away.
  boldJoinedAway: {
    base: prose(),
    device: (ipad) => ok(apply(ipad.model, { type: "toggleMark", range: range(textBlock(ipad, 1), 0, 4), mark: "bold" })),
    browser: (view) => expect(deleteKey(view, "Backspace", startOf(view.state, 1))).toBe(true),
  },
  // A hard break the iPad inserts in the paragraph the browser joins away: own nodes the repair neither follows nor names.
  hardBreakJoinedAway: {
    base: prose(),
    device: (ipad) => ok(apply(ipad.model, { type: "insertHardBreak", block: textBlock(ipad, 1), offset: 4 })),
    browser: (view) => expect(deleteKey(view, "Backspace", startOf(view.state, 1))).toBe(true),
    repair: true,
    names: true,
  },
  // A list item the iPad makes with Enter, and types into, in the list the browser deletes.
  listItemDeletedList: {
    base: docOf(p("Intro"), ul(li("one"), li("two"))),
    device: (ipad) => {
      ok(apply(ipad.model, { type: "splitBlock", block: textBlock(ipad, 2), offset: 3 }));
      type(ipad, 3, 0, "three");
    },
    browser: (view) => view.dispatch(view.state.tr.delete(startOf(view.state, 1) - 1, startOf(view.state, 1) - 1 + view.state.doc.child(1).nodeSize)),
    repair: true,
    names: true,
  },
};

/** A paragraph of two text nodes, the second by the iPad, as two people typing into an empty paragraph at once leave it. */
function twoTextNodes() {
  const seed = new Y.Doc();
  seed.clientID = 1;
  const paragraph = new Y.XmlElement("paragraph");
  seed.getXmlFragment("default").insert(0, [paragraph]);
  paragraph.insert(0, [new Y.XmlText("web")]);
  const writer = clone(seed, 800);
  (writer.getXmlFragment("default").get(0) as Y.XmlElement).insert(1, [new Y.XmlText("ipad")]);
  Y.applyUpdate(seed, diff(writer, seed));
  return seed;
}

test("the strict-update fixtures match what the web binding and the document model write", () => {
  const recorded: Record<string, unknown> = Object.fromEntries(Object.entries(scenarios).map(([name, scenario]) => [name, record(scenario)]));
  // y-tiptap merges a paragraph's second text node into the first when the browser types there; the iPad typed into it.
  recorded.mergedTextNode = record(
    { device: (ipad) => type(ipad, 0, 7, "Z"), browser: (view) => view.dispatch(view.state.tr.insertText("W", endOf(view.state, 0))), repair: true },
    twoTextNodes(),
  );
  const file = new URL("../../../packages/document-model/test/fixtures/strict-updates.json", import.meta.url);
  const bytes = JSON.stringify(recorded, null, 2) + "\n";
  if (env.UPDATE_DOCUMENT_FIXTURES === "1") writeFileSync(file, bytes);
  else expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(recorded);
});
