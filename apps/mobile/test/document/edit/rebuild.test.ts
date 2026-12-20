import * as Y from "yjs";
import { afterEach, describe, expect, test } from "vitest";
import { DOCUMENT_EDIT_ORIGIN, DOCUMENT_FIELD } from "../../../src/reuse/document";
import { createEditingContext, type EditingContext, type StepResult } from "../../../src/document/edit/context";
import { DocumentController } from "../../../src/document/edit/controller";
import { documentDescriber } from "../../../src/document/edit/describe";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import type { Delivery } from "../../../src/document/input/protocol";
import { canonicalState, contentDocument, describeOptions, editing, point, range, releasedPeer } from "./helpers";
import { ViewModel } from "./view";

/**
 * When the context withholds what an undo step or an attempt wrote, it rebuilds the editing document. The rebuilt
 * document, the released state and a peer fed only the released updates must all hold exactly the state from before:
 * every item, attribute and deletion, whichever origin wrote during the step, and the updates still pending in the
 * store. Each test here failed before the fix it is named after.
 */

const { paragraph, node, text } = content;
const p = (value: string) => paragraph(null, value);
const item = (...children: ContentNode[]) => node("listItem", {}, ...children);
const tracking = { user: { id: "ipad-user", name: "iPad" }, now: () => 5_000_000 };
/** A paragraph of 20,000 units: thirty lines pasted into it copy it until the held updates pass the limit. */
const tail = "t".repeat(20_000);
const lines = (count: number) => Array.from({ length: count }, () => "l").join("\n");

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const release of cleanup.splice(0)) release();
});

function open(body: readonly ContentNode[], withTracking = true) {
  const session = editing(contentDocument(body), { trailingParagraph: true, ...(withTracking ? { tracking } : {}) });
  const fed = releasedPeer(session.context);
  const steps: StepResult["status"][] = [];
  const step = session.context.step.bind(session.context);
  session.context.step = (direction) => {
    const result = step(direction);
    steps.push(result.status);
    return result;
  };
  cleanup.push(
    () => fed.destroy(),
    () => session.destroy(),
  );
  return { session, fed, steps };
}

/** The released state in canonical form. */
function released(context: EditingContext) {
  const copy = new Y.Doc();
  copy.getXmlFragment(DOCUMENT_FIELD);
  Y.applyUpdate(copy, context.encodeReleased());
  const state = canonicalState(copy);
  copy.destroy();
  return state;
}

/** The rebuilt document, the released state and the fed peer, before and after a later sync, all hold `before`. */
function expectUnchanged({ session, fed }: ReturnType<typeof open>, before: Uint8Array, updates: number) {
  expect(fed.updates).toBe(updates);
  expect(canonicalState(session.doc)).toEqual(before);
  expect(released(session.context)).toEqual(before);
  expect(canonicalState(fed.peer)).toEqual(before);
  // A later sync from the released state brings the peer nothing either.
  Y.applyUpdate(fed.peer, session.context.encodeReleased(Y.encodeStateVector(fed.peer)));
  expect(canonicalState(fed.peer)).toEqual(before);
}

/** Makes the next undo or redo step's check fail, as a step Yjs places differently on other replicas would. */
function divergeNextStep(context: EditingContext) {
  const inner = context as unknown as { verify: (...args: unknown[]) => boolean };
  const verify = inner.verify;
  inner.verify = (...args) => {
    inner.verify = verify;
    verify.apply(context, args);
    return false;
  };
}

const stamped = { blockId: "b1", editedBy: "web-user", editedByName: "Web", editedAt: 1000 };

describe("a refused edit writes nothing, with edit tracking on", () => {
  test("a paste refused midway keeps the block's edit-tracking attributes, in the document and in what was released", () => {
    // The model stamps the block in its own transactions (DOCUMENT_METADATA_ORIGIN), which the undo manager does not
    // track: before the fix, Yjs collected the overwritten attribute values and the rebuilt block had none.
    const opened = open([node("paragraph", stamped, text("head " + tail)), node("paragraph", { blockId: "b2" }, text("after"))]);
    const { session, fed } = opened;
    const before = canonicalState(session.doc);
    const updates = fed.updates;
    const ack = session.edit({ type: "paste", range: range(session.ref(0), 5), text: lines(30) });
    expect(ack).toMatchObject({ status: "refused", reason: "too-large" });
    expectUnchanged(opened, before, updates);
    expect((session.doc.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).getAttributes()).toEqual(stamped);
    session.verify();
    fed.check();
  });

  test("an undo step refused as diverging keeps every attribute the model stamped since", () => {
    // Enter, undo, Enter, undo, Backspace at the start of two list items, undo: the sequence whose last step Yjs places
    // differently on other replicas without tracking (upstream issue 864). The stamps in between change where Yjs puts
    // it, so here the check is made to fail.
    const opened = open([node("orderedList", {}, item(p("four")), item(p("five")), item(p("six"))), p("after")]);
    const { session, fed, steps } = opened;
    const find = (value: string) => session.replica.blocks.find((block) => block.runs.map((run) => run.text).join("") === value)!.ref;
    for (const edit of [
      { type: "split", at: point(find("five"), 2) },
      { type: "undo" },
      { type: "split", at: point(find("five"), 3) },
      { type: "undo" },
      { type: "joinBackward", at: point(find("four"), 0) },
      { type: "joinBackward", at: point(find("five"), 0) },
    ] as const) {
      expect(session.edit(edit).status).toBe("applied");
    }
    const stamps = session.doc.getXmlFragment(DOCUMENT_FIELD).toJSON();
    expect(stamps).toContain('editedBy="ipad-user"');
    const before = canonicalState(session.doc);
    const updates = fed.updates;
    divergeNextStep(session.context);
    expect(session.edit({ type: "undo" })).toMatchObject({ status: "refused", reason: "undo-unavailable" });
    expect(steps.at(-1)).toBe("diverged");
    expectUnchanged(opened, before, updates);
    session.verify();
    fed.check();
  });

  // Whatever wrote during the step or attempt, in whichever origin, is withheld with it, and what it overwrote or
  // deleted comes back: an observer here overwrites an attribute and deletes text in its own transaction.
  test.each(["an attempt the controller refuses", "an undo step refused as diverging"] as const)("%s withholds an observer's writes too", (route) => {
    const opened = open([node("paragraph", stamped, text("alpha beta")), p("after")], false);
    const { session, fed } = opened;
    if (route === "an undo step refused as diverging") {
      expect(session.edit({ type: "insert", at: point(session.ref(1), 5), text: "!" }).status).toBe("applied");
    }
    const before = canonicalState(session.doc);
    const updates = fed.updates;
    const doc = session.doc;
    const element = doc.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement;
    let wrote = 0;
    const observer = (transaction: Y.Transaction) => {
      if (wrote || transaction.origin === "observer") return;
      wrote++;
      doc.transact(() => {
        element.setAttribute("editedBy", "observer");
        (element.get(0) as Y.XmlText).delete(0, 6);
      }, "observer");
    };
    doc.on("afterTransaction", observer);
    cleanup.push(() => doc.off("afterTransaction", observer));
    if (route === "an attempt the controller refuses") {
      const { kept } = session.context.attempt(
        () => doc.transact(() => ((doc.getXmlFragment(DOCUMENT_FIELD).get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "x"), DOCUMENT_EDIT_ORIGIN),
        () => false,
      );
      expect(kept).toBe(false);
    } else {
      divergeNextStep(session.context);
      expect(session.edit({ type: "undo" })).toMatchObject({ status: "refused", reason: "undo-unavailable" });
    }
    expect(wrote).toBe(1);
    expect(session.doc).not.toBe(doc);
    expectUnchanged(opened, before, updates);
    expect((session.doc.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).getAttributes()).toEqual(stamped);
  });
});

describe("updates still pending in the editing document", () => {
  // A peer makes two edits and the device receives the second first: Yjs holds it as pending until the first arrives.
  test.each(["a paste refused midway", "an undo step refused as diverging"] as const)("survive a rebuild after %s", (route) => {
    const { session, fed } = open([p("head " + tail), p("after")], false);
    const peer = new Y.Doc();
    peer.clientID = 42;
    peer.getXmlFragment(DOCUMENT_FIELD);
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(session.doc));
    cleanup.push(() => peer.destroy());
    const target = () => (peer.getXmlFragment(DOCUMENT_FIELD).get(1) as Y.XmlElement).get(0) as Y.XmlText;
    const start = Y.encodeStateVector(peer);
    target().insert(0, "A");
    const middle = Y.encodeStateVector(peer);
    const first = Y.encodeStateAsUpdate(peer, start);
    target().insert(1, "B");
    const second = Y.encodeStateAsUpdate(peer, middle);
    Y.applyUpdate(session.doc, second, "remote");
    expect(session.doc.store.pendingStructs).not.toBeNull();

    const doc = session.doc;
    if (route === "a paste refused midway") {
      expect(session.edit({ type: "paste", range: range(session.ref(0), 5), text: lines(30) })).toMatchObject({ status: "refused", reason: "too-large" });
    } else {
      expect(session.edit({ type: "insert", at: point(session.ref(0), 0), text: "x" }).status).toBe("applied");
      divergeNextStep(session.context);
      expect(session.edit({ type: "undo" })).toMatchObject({ status: "refused", reason: "undo-unavailable" });
    }
    expect(session.doc).not.toBe(doc);
    expect(session.doc.store.pendingStructs).not.toBeNull();

    // The update it waits for arrives: both show, here and in what the device releases.
    Y.applyUpdate(session.doc, first, "remote");
    expect(session.doc.store.pendingStructs).toBeNull();
    session.verify();
    fed.check();
    expect(session.text(1)).toBe("ABafter");
    Y.applyUpdate(peer, session.context.encodeReleased(Y.encodeStateVector(peer)));
    expect(peer.getXmlFragment(DOCUMENT_FIELD).toJSON()).toBe(session.doc.getXmlFragment(DOCUMENT_FIELD).toJSON());
  });
});

describe("a rebuild in the middle of a batch", () => {
  // The rebuild describes every card again; a card whose content a peer changed since it was drawn gets a patch, which
  // builds on the patches of the batch's earlier members and so must follow their acknowledgments.
  test.each(["a paste refused midway", "an undo step refused as diverging"] as const)(
    "sends its patch after the batch's acknowledgments, after %s",
    (route) => {
      const doc = contentDocument([node("futureBlock", {}, p("inside")), p("head " + tail)]);
      const context = createEditingContext(doc.getXmlFragment(DOCUMENT_FIELD));
      const base = documentDescriber(() => context.doc, describeOptions);
      let previews = 0;
      const describe = { ...base, card: (block: Parameters<typeof base.card>[0]) => ({ ...base.card(block), preview: `preview ${previews++}` }) };
      const deliveries: Delivery[] = [];
      const controller = new DocumentController(context, { describe, schedule: () => () => {}, send: (delivery) => deliveries.push(delivery) });
      cleanup.push(
        () => controller.destroy(),
        () => context.destroy(),
      );
      const view = new ViewModel(controller.snapshot());
      const ref = view.blocks[1].ref;
      if (route === "an undo step refused as diverging") divergeNextStep(context);
      const acks = controller.applyBatch({
        revision: view.revision,
        edits: [
          { sequence: 1, edit: { type: "insert", at: { block: ref, offset: 0 }, text: "a" } },
          { sequence: 2, edit: route === "a paste refused midway" ? { type: "paste", range: range(ref, 6), text: lines(30) } : { type: "undo" } },
        ],
      });
      expect(acks.map((ack) => ack.status)).toEqual(["applied", "refused"]);
      const order = deliveries.map((delivery) => delivery.type);
      expect(order.indexOf("acks")).toBeLessThan(order.indexOf("remote"));
      for (const delivery of deliveries) view.receive(delivery);
      expect(view.revision).toBe(controller.revision);
    },
  );
});
