import * as Y from "yjs";
import { afterEach, describe, expect, test } from "vitest";
import { bindDocument, DOCUMENT_FIELD, type EditIntent } from "../../../src/reuse/document";
import { content } from "../../../src/document/input/prototypeDocument";
import type { ContentNode } from "../../../src/document/input/prototypeDocument";
import { mapOffset, rebaseRange, type Patch } from "../../../src/document/input/protocol";
import { contentDocument, editing, point, range } from "./helpers";

const { paragraph, node } = content;
const p = (value: string) => paragraph(null, value);
const item = (...children: ContentNode[]) => node("listItem", {}, ...children);

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const release of cleanup.splice(0)) release();
});

/** A collaborator with its own copy, whose edits reach the device as updates. */
function collaborator(doc: Y.Doc) {
  const peer = new Y.Doc();
  peer.getXmlFragment(DOCUMENT_FIELD);
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  const binding = bindDocument(peer.getXmlFragment(DOCUMENT_FIELD));
  cleanup.push(
    () => binding.destroy(),
    () => peer.destroy(),
  );
  return (intent: EditIntent) => {
    expect(binding.apply(intent, binding.project().revision).ok).toBe(true);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)), "remote");
  };
}

function open(body: readonly ContentNode[]) {
  const session = editing(contentDocument(body));
  cleanup.push(() => session.destroy());
  return session;
}

/** The text operations of the remote patches sent since `from`. */
function remoteText(session: ReturnType<typeof open>, from: number) {
  return session.deliveries
    .slice(from)
    .flatMap((delivery) => (delivery.type === "remote" ? (delivery.patch as Patch).operations : []))
    .flatMap((op) => (op.type === "replaceRuns" ? [{ range: op.range, text: op.runs.map((run) => run.text).join("") }] : []));
}

describe("remote text in repeated text is reported where it really changed", () => {
  test("a replacement queued against the second of two equal words lands on it after a collaborator types before it", () => {
    const session = open([p("no no")]);
    const ref = session.ref(0);
    const revision = session.replica.revision;
    // The person selects the second "no" (3–5) and types "yes"; before the batch arrives, a collaborator types "no ".
    const selected = { from: 3, to: 5 };
    const sent = session.deliveries.length;
    collaborator(session.doc)({ type: "replaceText", range: range(ref, 0), text: "no " });
    const [op] = remoteText(session, sent);
    // Prefix and suffix stripping would report " no" at 5; the change is "no " at 0.
    expect(op).toEqual({ range: { from: 0, to: 0 }, text: "no " });
    expect(session.batch([{ type: "replace", range: range(ref, selected.from, selected.to), text: "yes" }], revision)[0]).toMatchObject({
      status: "refused",
      reason: "stale",
    });
    // The view rebases the captured range through the patch and retries once.
    const rebased = rebaseRange(selected, op.range, op.text.length)!;
    expect(rebased).toEqual({ from: 6, to: 8 });
    expect(session.batch([{ type: "replace", range: range(ref, rebased.from, rebased.to), text: "yes" }])[0].status).toBe("applied");
    expect(session.text(0)).toBe("no no yes");
    // A caret before the second word follows it too.
    expect(mapOffset(3, op.range, op.text.length, "after")).toBe(6);
    session.verify();
  });

  test("deletions and insertions inside runs of one letter name the characters that changed", () => {
    const session = open([p("aaaa bbbb")]);
    const ref = session.ref(0);
    const edit = collaborator(session.doc);
    let sent = session.deliveries.length;
    edit({ type: "replaceText", range: range(ref, 2, 3), text: "" });
    expect(remoteText(session, sent)).toEqual([{ range: { from: 2, to: 3 }, text: "" }]);
    sent = session.deliveries.length;
    edit({ type: "replaceText", range: range(ref, 6), text: "b" });
    expect(remoteText(session, sent)).toEqual([{ range: { from: 6, to: 6 }, text: "b" }]);
    expect(session.text(0)).toBe("aaa bbbbb");
    session.verify();
  });

  test("two changes to one block in one update arrive as two operations, in order", () => {
    const session = open([p("abab")]);
    const peer = new Y.Doc();
    peer.getXmlFragment(DOCUMENT_FIELD);
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(session.doc));
    cleanup.push(() => peer.destroy());
    const text = (peer.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    peer.transact(() => {
      text.insert(4, "b");
      text.insert(0, "a");
    });
    const sent = session.deliveries.length;
    Y.applyUpdate(session.doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(session.doc)), "remote");
    expect(remoteText(session, sent)).toEqual([
      { range: { from: 0, to: 0 }, text: "a" },
      { range: { from: 5, to: 5 }, text: "b" },
    ]);
    expect(session.text(0)).toBe("aababb");
    session.verify();
  });
});

describe("caret and trailing paragraph after structural edits", () => {
  test("indent and outdent from a continuation paragraph land the caret where it was", () => {
    for (const [body, leaf, type] of [
      [[node("bulletList", {}, item(p("a")), item(p("x"), p("same")), item(p("same")))], 2, "indent"],
      [[node("bulletList", {}, item(p("a"), node("bulletList", {}, item(p("x"), p("same")))), item(p("same")))], 2, "outdent"],
      [[node("bulletList", {}, item(p("a")), item(p("same"), p("more")), item(p("same")))], 1, "indent"],
    ] as const) {
      const session = open(body as unknown as ContentNode[]);
      const ack = session.edit({ type, at: point(session.ref(leaf), 2) });
      session.verify();
      expect(ack.status).toBe("applied");
      // The caret stays in the block it was in (recreated under a new ref when its item moved), at the same offset,
      // though another block reads the same.
      const selection = ack.status === "applied" ? ack.selection! : undefined;
      expect(selection?.from).toEqual(selection?.to);
      expect(session.replica.blocks.findIndex((block) => block.ref === selection?.from.block)).toBe(leaf);
      expect(selection?.from.offset).toBe(2);
    }
  });

  test("a quote or divider inserted in the last block of a page leaves a paragraph after it, and undo removes both", () => {
    for (const blockType of ["quote", "divider"] as const) {
      for (const last of ["only", ""]) {
        const session = editing(contentDocument([p("first"), p(last)]), { trailingParagraph: true });
        cleanup.push(() => session.destroy());
        const before = session.texts();
        expect(session.edit({ type: "insertBlock", at: point(session.ref(1), 0), blockType }).status).toBe("applied");
        session.verify();
        const body = session.doc.getXmlFragment(DOCUMENT_FIELD);
        expect((body.get(body.length - 1) as Y.XmlElement).nodeName).toBe("paragraph");
        expect(session.edit({ type: "undo" }).status).toBe("applied");
        session.verify();
        expect(session.texts()).toEqual(before);
      }
    }
  });
});
