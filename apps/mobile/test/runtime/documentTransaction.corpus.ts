import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, DOCUMENT_METADATA_ORIGIN, type EditIntent } from "../../src/reuse/document";
import {
  body,
  check,
  close,
  code,
  codeEdits,
  editCases,
  editTypes,
  equalBytes,
  fresh,
  inPlace,
  listItem,
  load,
  paragraph,
  range,
  ref,
  remember,
  rememberItems,
  snapshot,
  text,
  title,
  toggle,
  xml,
} from "./documentFixtures";
import { defineCorpus } from "./suite";

type Edit = EditIntent["type"];

function fixture(type: Edit) {
  const doc = fresh(17);
  const previous = paragraph("before");
  const target = paragraph("edited");
  const next = codeEdits.has(type) ? code("  after") : type === "unwrapToggle" ? title("after") : paragraph("after");
  const held = type === "liftFromCallout" ? xml("callout", next) : type === "unwrapToggle" ? toggle(next, paragraph("held")) : next;
  const priorItem = xml("listItem", previous);
  const item = xml("listItem", target, held);
  const list = xml("bulletList", priorItem, item, listItem("last"));
  const quote = xml("blockquote", list);
  body(doc).insert(0, [quote, paragraph("outside")]);
  // The first child of a list item must stay a paragraph.
  const second = [
    "setBlockType",
    "deleteBlock",
    "convertToList",
    "wrapInQuote",
    "wrapInCallout",
    "liftFromCallout",
    "wrapInToggle",
    "unwrapToggle",
    ...codeEdits,
  ];
  const prose = second.includes(type) ? next : target;
  const intent = editCases[type]({ first: ref(prose), next: ref(next), item: ref(item), list: ref(list), root: ref(quote), offset: 2 });
  return { doc, intent, quote, list, item, prose, neighbor: prose === target ? next : target };
}

type Fixture = ReturnType<typeof fixture>;
type Write = (fixture: Fixture) => ReturnType<typeof rememberItems>;

function insertOpaque(parent: Y.XmlFragment, index: number) {
  const opaque = xml("futureBlock", paragraph("opaque child"));
  opaque.setAttribute("payload", "preserve 🖋");
  parent.insert(index, [opaque]);
  return remember(opaque);
}

function mark(prose: Y.XmlElement, partial: boolean) {
  const run = text(prose);
  run.format(partial ? 1 : 0, partial ? 2 : run.length, { futureMark: { value: "kept" } });
  return remember(run);
}

function attribute(prose: Y.XmlElement) {
  prose.setAttribute("futureAttribute", "preserve e\u0301");
  const item = prose._map.get("futureAttribute");
  check(item, "Expected the unknown attribute item");
  return rememberItems([item]);
}

const writes = {
  "opaque block before item": ({ list }: Fixture) => insertOpaque(list, 1),
  "opaque block after item": ({ list }: Fixture) => insertOpaque(list, 2),
  "opaque block within item": ({ item }: Fixture) => insertOpaque(item, 1),
  "opaque block before quote": ({ doc }: Fixture) => insertOpaque(body(doc), 0),
  "unknown mark on edited prose": ({ prose }: Fixture) => mark(prose, false),
  "partial unknown mark on edited prose": ({ prose }: Fixture) => mark(prose, true),
  "unknown mark on neighboring prose": ({ neighbor }: Fixture) => mark(neighbor, true),
  "unknown attribute on edited prose": ({ prose }: Fixture) => attribute(prose),
  "unknown attribute on neighboring prose": ({ neighbor }: Fixture) => attribute(neighbor),
} satisfies Record<string, Write>;

function exercise(type: Edit, write: Write) {
  const control = fixture(type);
  const raced = fixture(type);
  const clean = load(Y.encodeStateAsUpdate(control.doc), 31);
  const cleanModel = bindDocument(body(clean));
  const model = bindDocument(body(raced.doc));
  try {
    check(cleanModel.apply(control.intent, cleanModel.project().revision).ok, `Invalid clean fixture for ${type}`);
    const verify = write(control);
    const expected = Y.encodeStateAsUpdate(control.doc);
    raced.doc.once("beforeTransaction", () => write(raced));

    const result = model.apply(raced.intent, model.project().revision);
    const protectedItems = verify(raced.doc);
    equalBytes(Y.encodeStateAsUpdate(raced.doc), expected, `${type} wrote bytes beyond the listener's changes`);
    equalBytes(Y.encodeStateVector(raced.doc), Y.encodeStateVector(control.doc), `${type} advanced the state vector`);
    check(!result.ok && result.reason === "stale-projection", `${type} ran against a changed document`);
    return { protectedItems, ...snapshot(raced.doc) };
  } finally {
    model.destroy();
    cleanModel.destroy();
    for (const doc of [clean, control.doc, raced.doc]) close(doc);
  }
}

function trackingRace(duringStamp: boolean) {
  const control = fixture("replaceText");
  const raced = fixture("replaceText");
  const baseline = bindDocument(body(control.doc));
  const model = bindDocument(body(raced.doc), {
    user: { id: "editor", name: "Fixture editor" },
    now: () => {
      if (!duringStamp) attribute(raced.prose);
      return 123;
    },
  });
  try {
    if (duringStamp) {
      check(baseline.apply(control.intent, baseline.project().revision).ok, "Clean typing was refused");
      raced.doc.on("beforeTransaction", (transaction: Y.Transaction) => {
        if (transaction.origin === DOCUMENT_METADATA_ORIGIN) attribute(raced.prose);
      });
    }
    const verify = attribute(control.prose);
    const result = model.apply(raced.intent, model.project().revision);
    if (duringStamp) check(result.ok, "Metadata race refused the completed text edit");
    else check(!result.ok && result.reason === "stale-projection", "Text edit ran after the clock callback changed the document");
    const protectedItems = verify(raced.doc);
    equalBytes(Y.encodeStateAsUpdate(raced.doc), Y.encodeStateAsUpdate(control.doc), "Edit tracking wrote over a transaction-start change");
    return { protectedItems, ...snapshot(raced.doc) };
  } finally {
    model.destroy();
    baseline.destroy();
    close(control.doc);
    close(raced.doc);
  }
}

function undoAfterListenerWrite() {
  const doc = fresh(17);
  const local = paragraph("hello");
  const remoteTarget = paragraph("world");
  body(doc).insert(0, [local, remoteTarget]);
  const initial = Y.encodeStateAsUpdate(doc);
  const vector = Y.encodeStateVector(doc);
  const peer = load(initial, 31);
  const undo = new Y.UndoManager(body(doc), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]) });
  const model = bindDocument(body(doc));
  try {
    text(body(peer).get(1) as Y.XmlElement).insert(0, "peer ");
    const update = Y.encodeStateAsUpdate(peer, vector);
    const origins: unknown[] = [];
    doc.on("update", (_update: Uint8Array, origin: unknown) => origins.push(origin));
    doc.once("beforeTransaction", () => Y.applyUpdate(doc, update, "provider"));
    const result = model.apply({ type: "replaceText", range: range(ref(local), 5), text: "!" }, model.project().revision);
    check(!result.ok && result.reason === "stale-projection", "Model edit continued after a listener integrated a peer update");
    equalBytes(Y.encodeStateAsUpdate(doc), Y.encodeStateAsUpdate(peer), "Refused edit wrote bytes beyond the peer update");
    check(origins.length === 1 && origins[0] === DOCUMENT_EDIT_ORIGIN && undo.undoStack.length === 1, "The listener write changed its Yjs undo attribution");
    undo.undo();
    check(text(local).toString() === "hello" && text(remoteTarget).toString() === "world", "Undo did not remove the listener's peer text");
    return snapshot(doc);
  } finally {
    model.destroy();
    undo.destroy();
    close(peer);
    close(doc);
  }
}

export const documentTransactionCases = defineCorpus("Document model", (test) => {
  for (const type of editTypes) {
    for (const [name, write] of Object.entries(writes)) {
      test(`transaction start / ${type} preserves ${name}`, () => exercise(type, write));
    }
    if (!inPlace.has(type)) {
      for (const ancestor of ["item", "list", "quote"] as const) {
        test(`transaction start / ${type} preserves an unknown attribute on the ${ancestor}`, () => exercise(type, (fixture) => attribute(fixture[ancestor])));
      }
    }
  }
  test("edit tracking clock cannot change the edit's validated input", () => trackingRace(false));
  test("metadata transaction preserves newly protected edited prose", () => trackingRace(true));
  test("Undo tracks a peer update integrated by a transaction-start listener under the edit origin", undoAfterListenerWrite);
});
