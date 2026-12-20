import { expect, test } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, type ProjectionChanges, type TextSplice } from "../src/index";
import { body } from "./fixtures";

/** A document with one paragraph per text, and a binding that records every published change set. */
function setup(...texts: string[]) {
  const doc = new Y.Doc();
  const fragment = body(doc);
  doc.transact(() => {
    for (const text of texts) {
      const paragraph = new Y.XmlElement("paragraph");
      fragment.push([paragraph]);
      const y = new Y.XmlText();
      paragraph.insert(0, [y]);
      y.insert(0, text);
    }
  });
  const binding = bindDocument(fragment);
  const published: ProjectionChanges[] = [];
  binding.subscribe((_, changes) => published.push(changes));
  const ref = (index: number) => binding.project().blocks[index]!.ref;
  const text = (index: number) => {
    const block = binding.project().blocks[index]!;
    return block.kind === "text-block" ? block.inline.map((part) => (part.kind === "text" ? part.text : "\uFFFC")).join("") : "";
  };
  const splices = () => published.flatMap((changes) => changes.text);
  return { doc, fragment, binding, published, ref, text, splices };
}

/** Applies splices in order to a string, with `filler` standing for each inserted unit. */
function replay(text: string, splices: readonly TextSplice[], inserted: string) {
  let result = text;
  let source = 0;
  for (const { offset, removed, inserted: count } of splices) {
    result = result.slice(0, offset) + inserted.slice(source, source + count) + result.slice(offset + removed);
    source += count;
  }
  return result;
}

const peerOf = (doc: Y.Doc) => {
  const peer = new Y.Doc();
  body(peer);
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  return peer;
};
const deliver = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), "remote");

test("a local replacement in repeated text is reported where it was made", () => {
  const s = setup("no no");
  const block = s.ref(0);
  const result = s.binding.apply({ type: "replaceText", range: { from: { block, offset: 3 }, to: { block, offset: 5 } }, text: "yes" }, 0);
  expect(result.ok).toBe(true);
  expect(s.text(0)).toBe("no yes");
  expect(s.splices()).toEqual([{ ref: block, splices: [{ offset: 3, removed: 2, inserted: 3 }] }]);
});

test("typing a letter that repeats its neighbour names the offset typed at, not the first equal one", () => {
  const s = setup("Hello");
  const block = s.ref(0);
  s.binding.apply({ type: "replaceText", range: { from: { block, offset: 2 }, to: { block, offset: 2 } }, text: "l" }, 0);
  expect(s.text(0)).toBe("Helllo");
  expect(s.splices()).toEqual([{ ref: block, splices: [{ offset: 2, removed: 0, inserted: 1 }] }]);
});

test("a peer's insertion in repeated text is reported where the peer made it", () => {
  const s = setup("no no");
  const peer = peerOf(s.doc);
  const text = (peer.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;
  text.insert(0, "no ");
  deliver(peer, s.doc);
  expect(s.text(0)).toBe("no no no");
  expect(s.splices()).toEqual([{ ref: s.ref(0), splices: [{ offset: 0, removed: 0, inserted: 3 }] }]);
});

test("several changes in one remote update come in order, each after the earlier ones", () => {
  const s = setup("abcabcabc");
  const peer = peerOf(s.doc);
  const text = (peer.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;
  peer.transact(() => {
    text.delete(6, 1); // abcabcbc
    text.insert(3, "XY"); // abcXYabcbc
    text.delete(0, 1); // bcXYabcbc
  });
  deliver(peer, s.doc);
  const [change] = s.splices();
  expect(s.text(0)).toBe("bcXYabcbc");
  expect(replay("abcabcabc", change!.splices, "XY")).toBe("bcXYabcbc");
  expect(change!.splices).toEqual([
    { offset: 0, removed: 1, inserted: 0 },
    { offset: 2, removed: 0, inserted: 2 },
    { offset: 7, removed: 1, inserted: 0 },
  ]);
});

test("formatting alone changes no units and reports no splice", () => {
  const s = setup("plain text");
  const block = s.ref(0);
  s.binding.apply({ type: "toggleMark", range: { from: { block, offset: 0 }, to: { block, offset: 5 } }, mark: "bold" }, 0);
  expect(s.published.at(-1)!.changed.map((location) => location.ref)).toContain(block);
  expect(s.splices()).toEqual([]);
});

test("a hard break is one unit; the text the model moves after it counts as recreated", () => {
  const s = setup("abcd");
  const block = s.ref(0);
  s.binding.apply({ type: "insertHardBreak", block, offset: 2 }, 0);
  const [change] = s.splices();
  expect(replay("abcd", change!.splices, "\uFFFCcd")).toBe("ab\uFFFCcd");
  expect(change!.splices[0]!.offset).toBe(2);
});

test("undo restoring deleted text reports the insertion at its place", () => {
  const s = setup("one two one");
  const manager = new Y.UndoManager(s.fragment, { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]) });
  const block = s.ref(0);
  s.binding.apply({ type: "replaceText", range: { from: { block, offset: 8 }, to: { block, offset: 11 } }, text: "" }, 0);
  expect(s.text(0)).toBe("one two ");
  s.published.length = 0;
  manager.undo();
  expect(s.text(0)).toBe("one two one");
  expect(s.splices()).toEqual([{ ref: block, splices: [{ offset: 8, removed: 0, inserted: 3 }] }]);
  manager.destroy();
});

test("changes published together are compared across the whole stretch", () => {
  const s = setup("aaaa");
  const text = (s.fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText;
  // A type observer's write is live before the binding publishes the transaction that triggered it.
  const once = () => {
    text.unobserve(once);
    s.doc.transact(() => text.insert(5, "b"), "observer");
  };
  text.observe(once);
  s.doc.transact(() => text.insert(0, "a"), "remote");
  expect(text.toString()).toBe("aaaaab");
  const all = s.splices();
  expect(all[0]!.splices).toEqual([
    { offset: 0, removed: 0, inserted: 1 },
    { offset: 5, removed: 0, inserted: 1 },
  ]);
  expect(all.reduce((value, change) => replay(value, change.splices, "ab".repeat(4)), "aaaa")).toBe("aaaaab");
});

test("an observer's write queued in the same cleanup, deleting a newer unit before an older one, reports both removals", () => {
  const doc = new Y.Doc();
  doc.clientID = 10;
  const fragment = body(doc);
  const y = new Y.XmlText();
  doc.transact(() => {
    const paragraph = new Y.XmlElement("paragraph");
    fragment.push([paragraph]);
    paragraph.insert(0, [y]);
    // "def" first, then "abc" before it: the clocks run against the text's order (a3 b4 c5 d0 e1 f2).
    y.insert(0, "def");
    y.insert(0, "abc");
  });
  const binding = bindDocument(fragment);
  const published: ProjectionChanges[] = [];
  binding.subscribe((_, changes) => published.push(changes));
  let armed = false;
  fragment.observeDeep(() => {
    if (!armed) return;
    armed = false;
    // Queued behind the edit and read with it before its own cleanup sorts its delete set: "b" (clock 4), then "e"
    // (clock 1).
    doc.transact(() => {
      y.delete(1, 1);
      y.delete(3, 1);
    }, "observer");
  });
  armed = true;
  doc.transact(() => y.insert(6, "x"), DOCUMENT_EDIT_ORIGIN);
  expect(y.toString()).toBe("acdfx");
  const ref = binding.project().blocks[0]!.ref;
  expect(published.flatMap((changes) => changes.text)).toEqual([
    {
      ref,
      splices: [
        { offset: 1, removed: 1, inserted: 0 },
        { offset: 3, removed: 1, inserted: 0 },
        { offset: 4, removed: 0, inserted: 1 },
      ],
    },
  ]);
  binding.destroy();
});

test("a peer deleting an inline element and a whole text segment is reported as one removal where they were", () => {
  const doc = new Y.Doc();
  const fragment = body(doc);
  doc.transact(() => {
    const paragraph = new Y.XmlElement("paragraph");
    fragment.push([paragraph]);
    const first = new Y.XmlText();
    const second = new Y.XmlText();
    paragraph.insert(0, [first, new Y.XmlElement("hardBreak"), second]);
    first.insert(0, "ab");
    second.insert(0, "cd");
  });
  const binding = bindDocument(fragment);
  const published: ProjectionChanges[] = [];
  binding.subscribe((_, changes) => published.push(changes));
  const peer = peerOf(doc);
  const paragraph = peer.getXmlFragment("default").get(0) as Y.XmlElement;
  peer.transact(() => paragraph.delete(1, 2));
  deliver(peer, doc);
  expect(published.flatMap((changes) => changes.text)).toEqual([{ ref: binding.project().blocks[0]!.ref, splices: [{ offset: 2, removed: 3, inserted: 0 }] }]);
  // And inserting them back names their new units at the same place.
  peer.transact(() => {
    const again = new Y.XmlText();
    paragraph.insert(1, [new Y.XmlElement("hardBreak"), again]);
    again.insert(0, "ef");
  });
  published.length = 0;
  deliver(peer, doc);
  expect(published.flatMap((changes) => changes.text)).toEqual([{ ref: binding.project().blocks[0]!.ref, splices: [{ offset: 2, removed: 0, inserted: 3 }] }]);
});

test("random edits by two peers: replaying the splices gives the new text", () => {
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  for (let round = 0; round < 60; round++) {
    const s = setup("seed text with repeats repeats");
    const peer = peerOf(s.doc);
    const local = (s.fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText;
    const remote = (peer.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText;
    for (let step = 0; step < 12; step++) {
      const target = random() < 0.5 ? local : remote;
      const length = target.length;
      const offset = Math.floor(random() * (length + 1));
      if (random() < 0.5 || !length) target.insert(offset, ["re", "peat", "s", " "][Math.floor(random() * 4)]!);
      else target.delete(Math.min(offset, length - 1), 1 + Math.floor(random() * Math.min(3, length - Math.min(offset, length - 1))));
      if (random() < 0.4) {
        const before = s.text(0);
        s.published.length = 0;
        deliver(peer, s.doc);
        const after = s.text(0);
        for (const change of s.splices()) {
          const inserted = new Array(after.length).fill("?").join("");
          const replayed = replay(before, change.splices, inserted);
          expect(replayed.length).toBe(after.length);
          // Every unit outside the splices is the same character as before.
          for (let index = 0; index < after.length; index++) if (replayed[index] !== "?") expect(replayed[index]).toBe(after[index]);
        }
        deliver(s.doc, peer);
      }
    }
  }
});

test("random edits to text and inline elements by two peers, published one by one or together: the splices replay", () => {
  let seed = 23;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const pick = (count: number) => Math.floor(random() * count);
  let checked = 0;
  for (let round = 0; round < 150; round++) {
    const s = setup("seed");
    (s.fragment.get(0) as Y.XmlElement).insert(1, [new Y.XmlElement("hardBreak"), new Y.XmlText("more")]);
    const peer = peerOf(s.doc);
    const paragraphOf = (doc: Y.Doc) => (doc === s.doc ? s.fragment : peer.getXmlFragment("default")).get(0) as Y.XmlElement;
    const edit = (doc: Y.Doc) => {
      const paragraph = paragraphOf(doc);
      const children = paragraph.toArray();
      const texts = children.filter((child): child is Y.XmlText => child instanceof Y.XmlText);
      const roll = random();
      if (roll < 0.4 && texts.length) {
        const text = texts[pick(texts.length)]!;
        text.insert(pick(text.length + 1), ["a", "bc", "d e"][pick(3)]!);
      } else if (roll < 0.65 && texts.some((text) => text.length)) {
        const text = texts.filter((candidate) => candidate.length)[0]!;
        const at = pick(text.length);
        text.delete(at, 1 + pick(Math.min(3, text.length - at)));
      } else if (roll < 0.85) paragraph.insert(pick(children.length + 1), [new Y.XmlElement("hardBreak")]);
      else if (children.length > 1) paragraph.delete(pick(children.length), 1);
    };
    for (let step = 0; step < 16; step++) {
      // Several local edits in one transaction publish together.
      if (random() < 0.3) s.doc.transact(() => [0, 1, 2].forEach(() => edit(s.doc)));
      else edit(random() < 0.5 ? s.doc : peer);
      if (random() < 0.4) {
        const before = s.text(0);
        const wasText = s.binding.project().blocks[0]!.kind === "text-block";
        s.published.length = 0;
        deliver(peer, s.doc);
        const after = s.text(0);
        if (!wasText || s.binding.project().blocks[0]!.kind !== "text-block") continue;
        const splices = s.splices().flatMap((change) => change.splices);
        const replayed = replay(before, splices, "?".repeat(after.length));
        expect(replayed.length).toBe(after.length);
        for (let index = 0; index < after.length; index++) if (replayed[index] !== "?") expect(replayed[index]).toBe(after[index]);
        if (before !== after) expect(splices.length).toBeGreaterThan(0);
        checked++;
        deliver(s.doc, peer);
      }
    }
  }
  expect(checked).toBeGreaterThan(500);
});
