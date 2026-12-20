import { describe, expect, it } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, encodeStateVector, mergeUpdates, XmlElement, XmlText } from "yjs";
import { draftParagraphs, editDraft } from "../../../src/document/draftText";
import { addedText, ownRowTexts } from "../../../src/document/edit/typed";

const BOB = "Bob kqbobfirst kqbobsecond";

/** One draft save as the iPad makes it: a fresh document on `base`, edited to `value`. */
function save(base: Uint8Array, value: string) {
  const doc = new Doc();
  try {
    applyUpdate(doc, base);
    const vector = encodeStateVector(doc);
    editDraft(doc, draftParagraphs(doc)!, value);
    return { row: encodeStateAsUpdate(doc, vector), state: encodeStateAsUpdate(doc) };
  } finally {
    doc.destroy();
  }
}

/** A browser edit of `state`, as Bob makes it on the web. */
function web(state: Uint8Array, edit: (fragment: ReturnType<Doc["getXmlFragment"]>) => void) {
  const doc = new Doc();
  try {
    applyUpdate(doc, state);
    let update: Uint8Array = new Uint8Array();
    doc.on("update", (value: Uint8Array) => (update = value));
    edit(doc.getXmlFragment("default"));
    return { update, state: mergeUpdates([state, update]) };
  } finally {
    doc.destroy();
  }
}

/** The iPad's first line, then Bob's line from the web. */
function page() {
  const mine = save(encodeStateAsUpdate(new Doc()), "Mine");
  const bob = web(mine.state, (fragment) => {
    const line = new XmlElement("paragraph");
    line.insert(0, [new XmlText(BOB)]);
    fragment.push([line]);
  });
  return { mine: mine.row, bob: bob.update, base: bob.state };
}

describe("the text a draft save typed", () => {
  it("is what the save added, not what Enter moved or what it deleted", () => {
    expect(addedText("abc", "abcdef")).toBe("def");
    expect(addedText(BOB, "Bob kqbobfirst \nkqbobsecond and mine")).toBe("\n and mine");
    // The line ends with the letter the typing ends with.
    expect(addedText("Owner wrote qzxserverword here", "Owner wrote \nqzxserverword here and mine")).toBe("\n and mine");
    expect(addedText("note", "note note")).toBe(" note");
    expect(addedText(`Mine\n${BOB}`, `${BOB}!`)).toBe("!");
    expect(addedText("abc def", "abc")).toBe("");
    expect(addedText("", "")).toBe("");
  });

  it("never splits a character outside the Basic Multilingual Plane", () => {
    expect(addedText("a\u{1F600}", "a\u{1F603}")).toBe("\u{1F603}");
    expect(addedText("\u{1F600}b", "\u{1F603}b")).toBe("\u{1F603}");
  });
});

describe("the text of a row written before saves recorded it", () => {
  it("is the row's text when it changed nobody else's, and nothing when it moved someone else's", () => {
    const { mine, base } = page();
    const enter = save(base, `Mine\nBob kqbobfirst \nkqbobsecond and mine`);
    const own = save(enter.state, `Mine\nBob kqbobfirst \nkqbobsecond and mine\nOwn line`);
    expect(ownRowTexts([mine, enter.row, own.row])).toEqual(["Mine", "", "Own line"]);
    // The order of the rows does not matter.
    expect(ownRowTexts([own.row, enter.row, mine])).toEqual(["Own line", "", "Mine"]);
  });

  it("is nothing for a row rewritten from someone else's line character by character", () => {
    const { mine, base } = page();
    const rewrite = save(base, `${BOB}!`);
    expect(ownRowTexts([mine, rewrite.row])).toEqual(["Mine", ""]);
  });

  it("is nothing for a row of a second pane that moved someone else's text from a base without the first pane's row", () => {
    const { mine, base } = page();
    const first = save(base, `Mine\nBob kqbobfirst \nkqbobsecond`);
    const second = save(base, `Mine\nBob \nkqbobfirst kqbobsecond`);
    expect(ownRowTexts([mine, first.row, second.row])).toEqual(["Mine", "", ""]);
  });

  it("is nothing for a row that moved text out of an earlier row's copies", () => {
    const { mine, base } = page();
    const enter = save(base, `Mine\nBob kqbobfirst \nkqbobsecond and mine`);
    const again = save(enter.state, `Mine\nBob kqbobfirst \nkqbob\nsecond and mine`);
    expect(ownRowTexts([mine, enter.row, again.row])).toEqual(["Mine", "", ""]);
  });

  it("is nothing for a row saved after someone else's deletion reached the iPad, which it cannot tell from its own", () => {
    const { mine, base } = page();
    const own = save(base, `Mine\n${BOB}\nOwn`);
    const deleted = web(own.state, (fragment) => ((fragment.get(1) as XmlElement).get(0) as XmlText).delete(4, 11));
    const later = save(deleted.state, `Mine\nBob kqbobsecond\nOwn\nMore`);
    expect(ownRowTexts([mine, own.row, later.row])).toEqual(["Mine", "Own", ""]);
  });

  it("is nothing for a row that holds items of several clients, or that cannot be read", () => {
    const { mine, bob } = page();
    expect(ownRowTexts([mergeUpdates([mine, bob]), new Uint8Array([1, 2, 3])])).toEqual(["", ""]);
  });
});
