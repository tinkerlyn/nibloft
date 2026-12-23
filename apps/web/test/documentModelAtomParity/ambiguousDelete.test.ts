import type { Mark, Node as PMNode } from "@tiptap/pm/model";
import { describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { apply, bindDocument, clone, schema, serialized, webPeer } from "../documentModelHarness";
import { ambiguousDelete, removedIds, requestedIds, unexplained } from "./ambiguousDelete";
import { frag, nativeTextblocks, surviving, textblockStart, yTextblock } from "./gen";

vi.hoisted(() => {
  vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } });
  vi.stubGlobal("requestAnimationFrame", () => 0);
});

// The rule these tests hold: packages/document-model/README.md, "Which of two equal characters a deletion takes".

const PEER = "peer";
const link = { href: PEER, target: "_blank", rel: "noopener noreferrer nofollow", class: null, title: null, icon: null };
const paragraph = (...runs: PMNode[]) => serialized(schema.node("doc", null, [schema.node("paragraph", null, runs)]), 19);
const page = (text: string, marks: Mark[] = []) => paragraph(schema.text(text, marks));
const textOf = (doc: Y.Doc) => yTextblock(doc, 0).toArray()[0] as Y.XmlText;
const changed = (base: Y.Doc, clientID: number, change: (text: Y.XmlText) => void) => {
  const doc = clone(base, clientID);
  doc.transact(() => change(textOf(doc)));
  return doc;
};

function editNative(base: Y.Doc, from: number, to: number, text: string) {
  const doc = clone(base, 20);
  const model = bindDocument(frag(doc));
  const block = nativeTextblocks(model.project().blocks)[0].ref;
  expect(apply(model, { type: "replaceText", range: { from: { block, offset: from }, to: { block, offset: to } }, text }).ok).toBe(true);
  model.destroy();
  return doc;
}

function editWeb(base: Y.Doc, from: number, to: number, text: string) {
  const doc = clone(base, 21);
  const view = webPeer(doc);
  const start = textblockStart(view.state.doc, 0);
  view.dispatch(text ? view.state.tr.insertText(text, start + from, start + to) : view.state.tr.delete(start + from, start + to));
  view.destroy();
  return doc;
}

/** Deletes "cß" of "cßc😀c", or what the arguments say, on both sides. */
function both(text = "cßc\u{1F600}c", from = 0, to = 2, insert = "") {
  const base = page(text);
  const request = { block: 0, from, to, text: insert };
  return { base, request, native: editNative(base, from, to, insert), web: editWeb(base, from, to, insert) };
}

/** The paragraph once an edit and a peer's change meet, in either order, with linked text in brackets. */
function merged(base: Y.Doc, editor: Y.Doc, change: (text: Y.XmlText) => void) {
  const peer = changed(base, 30, change);
  const [result, reverse] = [
    [editor, peer],
    [peer, editor],
  ].map((order) => {
    const doc = clone(base, 40);
    for (const from of order) Y.applyUpdate(doc, Y.encodeStateAsUpdate(from));
    const runs = textOf(doc).toDelta() as { insert: string; attributes?: { link?: object } }[];
    return runs.map((run) => (run.attributes?.link ? `[${run.insert}]` : run.insert)).join("");
  });
  expect(reverse).toBe(result);
  return result;
}

describe("the shape", () => {
  test("is two different ranges with the same result, computed from what each side deleted", () => {
    const { base, request, native, web } = both();
    const at = (from: number, to: number) => requestedIds(base, { ...request, from, to });
    expect(removedIds(base, native)).toEqual(at(0, 2));
    expect(removedIds(base, web)).toEqual(at(1, 3));
    expect(ambiguousDelete(base, native, web, request)).toEqual(new Set(at(0, 2)));
  });

  test("is not there when the text repeats and both sides delete the same range", () => {
    const { base, request, native, web } = both("abcab", 2, 3);
    expect(removedIds(base, web)).toEqual(requestedIds(base, request));
    expect(ambiguousDelete(base, native, web, request)).toBeNull();
  });

  test("is not there when the native edit deleted another range than the request names, although the text is the same", () => {
    const { base, request, web } = both("cccc", 1, 2);
    const wrongCharacter = changed(base, 20, (text) => text.delete(0, 1));
    expect(textOf(wrongCharacter).toString()).toBe(textOf(web).toString());
    expect(ambiguousDelete(base, wrongCharacter, web, request)).toBeNull();
    const rewritten = changed(base, 20, (text) => {
      text.delete(0, 4);
      text.insert(0, "ccc");
    });
    expect(textOf(rewritten).toString()).toBe(textOf(web).toString());
    expect(ambiguousDelete(base, rewritten, web, request)).toBeNull();
  });

  test("is not there when the web deleted more and wrote it again, or took characters from two places", () => {
    const { base, request, native } = both();
    const rewrote = changed(base, 21, (text) => {
      text.delete(1, 4);
      text.insert(1, "\u{1F600}");
    });
    expect(textOf(rewrote).toString()).toBe(textOf(native).toString());
    expect(ambiguousDelete(base, native, rewrote, request)).toBeNull();
    const repeated = both("aaaa", 1, 3);
    const twoPlaces = changed(repeated.base, 21, (text) => {
      text.delete(3, 1);
      text.delete(0, 1);
    });
    expect(textOf(twoPlaces).toString()).toBe(textOf(repeated.native).toString());
    expect(ambiguousDelete(repeated.base, repeated.native, twoPlaces, repeated.request)).toBeNull();
  });

  test("is not there when the results differ", () => {
    const { base, request, native } = both();
    const otherText = changed(base, 21, (text) => text.delete(3, 2));
    expect(ambiguousDelete(base, native, otherText, request)).toBeNull();
  });

  test("is not there for a replacement, also when it begins like the text it replaces", () => {
    const { base, request, native, web } = both("cßx", 0, 2, "cQ");
    expect(removedIds(base, native)).toEqual(requestedIds(base, request));
    expect(removedIds(base, web)).toEqual(requestedIds(base, { ...request, from: 1 }));
    expect(ambiguousDelete(base, native, web, request)).toBeNull();
    // Not even if the web took a run of the same length elsewhere.
    const sameLength = both("cßc", 0, 2, "c");
    const elsewhere = changed(sameLength.base, 21, (text) => {
      text.delete(1, 2);
      text.insert(1, "c");
    });
    expect(textOf(elsewhere).toString()).toBe(textOf(sameLength.native).toString());
    expect(ambiguousDelete(sameLength.base, sameLength.native, elsewhere, sameLength.request)).toBeNull();
  });
});

describe("a peer's mark that only the web keeps", () => {
  test("is the known difference when it covered nothing but the deleted characters", () => {
    const { base, request, native, web } = both();
    const deleted = ambiguousDelete(base, native, web, request)!;
    const peer = changed(base, 30, (text) => text.format(0, 2, { link }));
    expect(surviving(base, native, peer, [PEER])).toEqual({ forward: [], reverse: [] });
    expect(surviving(base, web, peer, [PEER])).toEqual({ forward: [PEER], reverse: [PEER] });
    expect(unexplained([PEER], deleted, peer)).toEqual([]);
    expect(unexplained([PEER], null, peer)).toEqual([PEER]);
  });

  test("is a loss when it also covered a character the native edit keeps", () => {
    // A faulty edit: it deletes the right range and then writes the link of what is left again. Its own result looks
    // right, but the link it wrote is newer than the one it replaces and overrides a peer's.
    const own = schema.marks.link.create({ href: "own" });
    const base = page("cßc\u{1F600}c", [own]);
    const request = { block: 0, from: 0, to: 2, text: "" };
    const web = editWeb(base, 0, 2, "");
    const faulty = changed(base, 50, (text) => text.delete(0, 2));
    for (const href of ["other", "own"]) textOf(faulty).format(0, 4, { link: { ...own.attrs, href } });
    const deleted = ambiguousDelete(base, faulty, web, request)!;
    expect(deleted).not.toBeNull();
    for (const to of [3, 5]) {
      const peer = changed(base, 30, (text) => text.format(0, to, { link }));
      expect(surviving(base, faulty, peer, [PEER])).toEqual({ forward: [], reverse: [] });
      expect(surviving(base, web, peer, [PEER])).toEqual({ forward: [PEER], reverse: [PEER] });
      expect(unexplained([PEER], deleted, peer)).toEqual([PEER]);
    }
  });

  test("does not stand in for anything else the peer wrote there", () => {
    const { base, request, native, web } = both();
    const deleted = ambiguousDelete(base, native, web, request)!;
    const typed = changed(base, 30, (text) => text.insert(1, PEER));
    expect(unexplained([PEER], deleted, typed)).toEqual([PEER]);
  });
});

test("what follows the character a side deletes: a peer's mark, typing and deletion, and a comment", () => {
  const { base, native, web } = both();
  const sides = (change: (text: Y.XmlText) => void) => ({ native: merged(base, native, change), web: merged(base, web, change) });
  expect(sides(() => {})).toEqual({ native: "c\u{1F600}c", web: "c\u{1F600}c" });
  expect(sides((text) => text.format(0, 2, { link }))).toEqual({ native: "c\u{1F600}c", web: "[c]\u{1F600}c" });
  expect(sides((text) => text.format(2, 1, { link }))).toEqual({ native: "[c]\u{1F600}c", web: "c\u{1F600}c" });
  expect(sides((text) => text.insert(1, "new"))).toEqual({ native: "newc\u{1F600}c", web: "cnew\u{1F600}c" });
  // Each side does both people's deletions; on the web the one "c" that is left is the one the peer deletes.
  expect(sides((text) => text.delete(0, 1))).toEqual({ native: "c\u{1F600}c", web: "\u{1F600}c" });
  expect(sides((text) => text.delete(2, 1))).toEqual({ native: "\u{1F600}c", web: "c\u{1F600}c" });

  const commented = bindDocument(frag(clone(base, 41)));
  const block = nativeTextblocks(commented.project().blocks)[0].ref;
  const { anchor } = commented.createAnchor({ from: { block, offset: 0 }, to: { block, offset: 1 } })!;
  const resolved = (doc: Y.Doc) => bindDocument(frag(doc)).resolveAnchor(anchor)?.range ?? null;
  expect(resolved(native)).toBeNull();
  expect(resolved(web)).toEqual({ from: { block, offset: 0 }, to: { block, offset: 1 } });
});

test("KNOWN: text that replaces what a peer links can join the link on one side only", () => {
  const italic = [schema.marks.italic.create()];
  const sides = (base: Y.Doc, to: number, insert: string, change: (text: Y.XmlText) => void) => {
    const [native, web] = [editNative(base, 0, to, insert), editWeb(base, 0, to, insert)];
    const deleted = requestedIds(base, { block: 0, from: 0, to, text: insert });
    expect(removedIds(base, native)).toEqual(deleted);
    expect(removedIds(base, web)).toEqual(deleted);
    return { native: merged(base, native, change), web: merged(base, web, change) };
  };
  // Seed 62094: the peer's link covers only characters both sides delete.
  const mixed = paragraph(schema.text("ß", italic), schema.text("ce\u0301ß"), schema.text("zz\u{1D4B3}", italic));
  expect(sides(mixed, 7, "Q", (text) => text.format(1, 5, { link }))).toEqual({ native: "Q\u{1D4B3}", web: "[Q]\u{1D4B3}" });
  expect(sides(mixed, 7, "Q", (text) => text.insert(3, "new"))).toEqual({ native: "newQ\u{1D4B3}", web: "newQ\u{1D4B3}" });
  // Typing stays on both sides, but between the two places it ends on either side of the new text.
  expect(sides(mixed, 7, "Q", (text) => text.insert(6, "new"))).toEqual({ native: "newQ\u{1D4B3}", web: "Qnew\u{1D4B3}" });
  // The other way round: the link reaches past the deleted characters to one that stays.
  expect(sides(page("czz", italic), 1, "QR", (text) => text.format(0, 2, { link }))).toEqual({ native: "[QRz]z", web: "QR[z]z" });
});
