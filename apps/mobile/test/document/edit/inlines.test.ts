import * as Y from "yjs";
import { afterEach, describe, expect, test } from "vitest";
import { exportedDocumentUpdates } from "../../../src/document/edit/access";
import { dateMention, groupMention, pageLink, personMention, type InlineNode } from "../../../src/document/edit/mentions";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { atom, hardBreak, type Edit } from "../../../src/document/input/protocol";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { contentDocument, editing, point, range } from "./helpers";
import { recordingEditor, type Attempt } from "./record-fixture";

/** What "@" puts in a Document, and a link shown as a chip and back: the controller's edits, and what a row records of them. */

const p = (value: string, ...rest: (ContentNode | string)[]) => content.paragraph(null, value, ...rest);
const link = (text: string, href = "https://example.org/", ...marks: string[]) => content.text(text, { type: "link", attrs: { href } }, ...marks);
const chip = (title: string, href = "https://example.org/") => content.node("linkChip", { href, title });
const ann = personMention("m1", { id: "u1", name: "Ann Example" }, "me");

let sessions: ReturnType<typeof editing>[] = [];
afterEach(() => {
  for (const session of sessions) session.destroy();
  sessions = [];
});
function open(...body: ContentNode[]) {
  const session = editing(contentDocument(body));
  sessions.push(session);
  return session;
}
type Session = ReturnType<typeof open>;

const choose = (session: Session, index: number, from: number, expected: string, node: InlineNode = ann): Edit => ({
  type: "insertInline",
  range: range(session.ref(index), from, from + expected.length),
  expected,
  inline: JSON.stringify(node),
});
const wire = (session: Session) => session.doc.getXmlFragment(DOCUMENT_FIELD).toJSON();

describe("a choice in the @ list", () => {
  test.each([
    ["a person", ann, "@Ann Example"],
    ["a group", groupMention("m2", { id: "g1", name: "Choir" }, "me"), "@Choir"],
    ["a date", dateMention("m3", "2026-03-09", null), "@Tomorrow"],
    ["a page", pageLink("p1"), "Plans", { href: "/page/p1", page: true }],
  ])("%s goes in place of the typed word, with a space after it and the caret behind that", (_, node, label, link?: { href: string; page: boolean }) => {
    const session = editing(contentDocument([p("Ask @an then")]), {}, { pageTitle: () => "Plans" });
    sessions.push(session);
    const ref = session.ref(0);
    expect(session.edit(choose(session, 0, 4, "@an", node))).toMatchObject({ status: "applied", selection: range(ref, 6) });
    expect(session.block(0).runs).toEqual([{ text: "Ask " }, { text: atom, atom: { kind: "known", label, ...link } }, { text: "  then" }]);
    session.verify();
  });

  test("one undo takes it back and leaves the word as it was typed; redo puts it in again", () => {
    const session = open(p("Ask "));
    const ref = session.ref(0);
    session.edit({ type: "insert", at: point(ref, 4), text: "@an" });
    session.edit(choose(session, 0, 4, "@an"));
    expect(session.text(0)).toBe(`Ask ${atom} `);
    expect(session.edit({ type: "undo" })).toMatchObject({ status: "applied" });
    expect(session.text(0)).toBe("Ask @an");
    session.edit({ type: "redo" });
    expect(session.text(0)).toBe(`Ask ${atom} `);
    session.verify();
  });

  test("typing right after it is an undo step of its own", () => {
    const session = open(p("@an"));
    session.edit(choose(session, 0, 0, "@an"));
    session.edit({ type: "insert", at: point(session.ref(0), 2), text: "hello" });
    session.edit({ type: "undo" });
    expect(session.text(0)).toBe(`${atom} `);
  });

  test("a word someone changed meanwhile is left alone: the choice is refused", () => {
    const session = open(p("Ask @an then"));
    const edit = choose(session, 0, 4, "@an");
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(session.doc));
    const text = (other.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    // The same number of characters: only what they are tells that these are not the ones the choice was made for.
    text.delete(5, 2);
    text.insert(5, "Bo");
    Y.applyUpdate(session.doc, Y.encodeStateAsUpdate(other), "remote");
    expect(session.text(0)).toBe("Ask @Bo then");
    const before = wire(session);
    expect(session.edit(edit)).toMatchObject({ status: "refused", reason: "conflict" });
    expect(wire(session)).toEqual(before);
    session.verify();
    other.destroy();
  });

  test("what is no inline item, and a place that holds none, are refused and write nothing", () => {
    const session = open(p("@an"), content.node("horizontalRule"));
    const before = wire(session);
    for (const inline of ["{", "null", `{"name":"paragraph","attrs":{}}`, `{"name":"hardBreak","attrs":{}}`, `{"name":"pageLink"}`])
      expect(session.edit({ ...choose(session, 0, 0, "@an"), inline } as Edit), inline).toMatchObject({ status: "refused", reason: "unsupported" });
    expect(session.edit({ ...choose(session, 0, 0, "@an"), range: range(session.ref(1), 0, 1), expected: atom } as Edit).status).toBe("refused");
    expect(wire(session)).toEqual(before);
  });
});

describe("a key that becomes a link", () => {
  const linked = (session: Session, from: number, key: string) => session.edit(choose(session, 0, from, key, pageLink("item")));
  const backspace = (session: Session, offset: number) => session.edit({ type: "delete", range: range(session.ref(0), offset - 1, offset) });

  test("the link is the page's ID and nothing else, with no space added and the caret behind what ended the key", () => {
    for (const [text, expected, caret] of [
      ["See WEB-12", `See ${atom}`, 5],
      ["See WEB-12, now", `See ${atom}, now`, 6],
      [`See WEB-12${hardBreak}now`, `See ${atom}${hardBreak}now`, 5],
    ] as const) {
      const session = open(p(...(text.split(hardBreak).flatMap((part, index) => (index ? [content.node("hardBreak"), part] : [part])) as [string])));
      expect(linked(session, 4, "WEB-12")).toMatchObject({ status: "applied", selection: range(session.ref(0), caret) });
      expect(session.text(0)).toBe(expected);
      expect(wire(session)).toContain('<pagelink pageId="item"></pagelink>');
      session.verify();
    }
  });

  test("Backspace right after it, or after the character behind it, gives the key back, as undo does", () => {
    for (const [text, offset] of [
      ["See WEB-12", 5],
      ["See WEB-12 now", 6],
    ] as const) {
      const session = open(p(text));
      linked(session, 4, "WEB-12");
      expect(backspace(session, offset)).toMatchObject({ status: "applied", selection: range(session.ref(0), 10) });
      expect(session.text(0)).toBe(text);
      // The next one is an ordinary Backspace.
      backspace(session, 10);
      expect(session.text(0)).toBe(text.replace("12", "1"));
      session.verify();
    }
    const session = open(p("See WEB-12"));
    linked(session, 4, "WEB-12");
    expect(session.edit({ type: "undo" })).toMatchObject({ status: "applied", selection: range(session.ref(0), 10) });
    expect(session.text(0)).toBe("See WEB-12");
    session.edit({ type: "redo" });
    expect(session.text(0)).toBe(`See ${atom}`);
  });

  test("Backspace on another mention or link leaves the new link alone", () => {
    const other = content.node("userMention", ann.attrs);
    const first = p("See WEB-12");
    for (const [body, index, offset, expected] of [
      [[first, p("Ask ", other, " now")], 1, 5, ["See ￼", "Ask  now"]],
      [[first, p("Ask ", other, "x now")], 1, 6, ["See ￼", "Ask ￼ now"]],
    ] as const) {
      const session = open(...body);
      linked(session, 4, "WEB-12");
      session.edit({ type: "delete", range: range(session.ref(index), offset - 1, offset) });
      expect(session.texts()).toEqual(expected);
      session.verify();
    }
    const session = open(p("", other, " and WEB-12"));
    linked(session, 6, "WEB-12");
    backspace(session, 1);
    expect(session.text(0)).toBe(` and ${atom}`);
  });

  describe("the key is given back only", () => {
    const caret = (session: Session, from: number, to = from, index = 0) =>
      session.controller.receive({ type: "selection", selectionIntent: { revision: session.controller.revision, selection: range(session.ref(index), from, to), focused: true } });
    const made = () => {
      const session = open(p("See WEB-12 now"), p("More"));
      linked(session, 4, "WEB-12");
      // The view first tells where the change moved the caret, then where the choice put it.
      caret(session, 5);
      caret(session, 6);
      return session;
    };

    test("while the caret stays after the link", () => {
      const session = made();
      caret(session, 6);
      backspace(session, 6);
      expect(session.text(0)).toBe("See WEB-12 now");
      for (const move of [(at: Session) => caret(at, 2, 2, 1), (at: Session) => caret(at, 4, 5), (at: Session) => caret(at, 5)]) {
        const left = made();
        move(left);
        caret(left, 6);
        backspace(left, 6);
        expect(left.text(0)).toBe(`See ${atom}now`);
      }
    });

    test("for Backspace: the selected link and Delete go as ever", () => {
      const cut = made();
      caret(cut, 4, 5);
      cut.edit({ type: "delete", range: range(cut.ref(0), 4, 5) });
      expect(cut.text(0)).toBe("See  now");
      const forward = made();
      forward.edit({ type: "delete", range: range(forward.ref(0), 6, 7) });
      expect(forward.text(0)).toBe(`See ${atom} ow`);
    });

    test("until another edit, in any paragraph", () => {
      const session = made();
      session.edit({ type: "insert", at: point(session.ref(1), 4), text: "!" });
      session.edit({ type: "delete", range: range(session.ref(1), 4, 5) });
      backspace(session, 6);
      expect(session.texts()).toEqual([`See ${atom}now`, "More"]);
    });

    test("until someone else changes the paragraph", () => {
      const session = made();
      const other = new Y.Doc();
      Y.applyUpdate(other, Y.encodeStateAsUpdate(session.context.doc));
      const text = (other.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlText;
      text.insert(0, "Now: ");
      Y.applyUpdate(session.context.doc, Y.encodeStateAsUpdate(other), "remote");
      expect(session.text(0)).toBe(`Now: See ${atom} now`);
      backspace(session, 6);
      expect(session.text(0)).toBe(`Now: ee ${atom} now`);
      backspace(session, 10);
      expect(session.text(0)).toBe(`Now: ee ${atom}now`);
      other.destroy();
    });
  });

  test("once more was written, Backspace takes away one character", () => {
    const session = open(p("See WEB-12"));
    linked(session, 4, "WEB-12");
    session.edit({ type: "insert", at: point(session.ref(0), 5), text: "!" });
    backspace(session, 6);
    expect(session.text(0)).toBe(`See ${atom}`);
    backspace(session, 5);
    expect(session.text(0)).toBe("See ");
    session.verify();
  });

  test("a key someone changed meanwhile stays text", () => {
    const session = open(p("See WEB-13"));
    expect(linked(session, 4, "WEB-12")).toMatchObject({ status: "refused", reason: "conflict" });
    expect(linked(session, 4, "WEB-1")).toMatchObject({ status: "refused", reason: "conflict" });
    expect(session.text(0)).toBe("See WEB-13");
  });
});

describe("a link as a chip, and back", () => {
  const asChip = (session: Session, offset: number): Edit => ({ type: "showLinkAs", at: point(session.ref(0), offset), style: "chip" });
  const asLink = (session: Session, offset: number): Edit => ({ type: "showLinkAs", at: point(session.ref(0), offset), style: "link" });

  test("the whole link becomes a chip with its text as the name, wherever in it the caret is", () => {
    for (const offset of [4, 7, 12]) {
      const session = open(p("See ", link("our "), link("page", undefined, "bold"), " now"));
      expect(session.edit(asChip(session, offset)), String(offset)).toMatchObject({ status: "applied", selection: range(session.ref(0), 5) });
      expect(session.block(0).runs).toEqual([
        { text: "See " },
        { text: atom, atom: { kind: "known", label: "our page", href: "https://example.org/" } },
        { text: " now" },
      ]);
      session.edit({ type: "undo" });
      expect(session.text(0)).toBe("See our page now");
      session.verify();
    }
  });

  test("a space follows the chip unless one is there: before a letter, an item, a line break and at the end of the line", () => {
    for (const [after, expected] of [
      [["x"], `${atom} x`],
      [[chip("two")], `${atom} ${atom}`],
      [[content.node("hardBreak"), "x"], `${atom} ${hardBreak}x`],
      [[], `${atom} `],
    ] as const) {
      const session = open(p("", link("one"), ...after));
      session.edit(asChip(session, 0));
      expect(session.text(0)).toBe(expected);
      session.verify();
    }
  });

  test("only the link at the caret: one to another address beside it stays", () => {
    const session = open(p("", link("one"), link("two", "https://example.com/")));
    session.edit(asChip(session, 4));
    expect(session.block(0).runs).toEqual([
      { text: "one", marks: [{ type: "link", href: "https://example.org/" }] },
      { text: atom, atom: { kind: "known", label: "two", href: "https://example.com/" } },
      { text: " " },
    ]);
  });

  test("the chip becomes a link with its name, plain between bold words, as one undo step", () => {
    for (const offset of [4, 5]) {
      const session = open(p("", content.text("See ", "bold"), chip("our page"), content.text(" now", "bold")));
      expect(session.edit(asLink(session, offset))).toMatchObject({ status: "applied", selection: range(session.ref(0), 12) });
      expect(session.block(0).runs).toEqual([
        { text: "See ", marks: [{ type: "bold" }] },
        { text: "our page", marks: [{ type: "link", href: "https://example.org/" }] },
        { text: " now", marks: [{ type: "bold" }] },
      ]);
      session.edit({ type: "undo" });
      expect(session.text(0)).toBe(`See ${atom} now`);
      session.verify();
    }
  });

  test("a chip without a name becomes its address; text that is no link and an item that is no chip are refused", () => {
    const session = open(p("", chip(""), " text ", content.node("userMention", { id: "m", userId: "u", name: "Ada" })));
    session.edit(asLink(session, 0));
    expect(session.text(0)).toBe(`example.org text ${atom}`);
    const before = wire(session);
    expect(session.edit(asChip(session, 14))).toMatchObject({ status: "refused", reason: "unsupported" });
    expect(session.edit(asLink(session, 17))).toMatchObject({ status: "refused", reason: "unsupported" });
    expect(wire(session)).toEqual(before);
  });
});

describe("what a row records of them", () => {
  function recorder(...blocks: ContentNode[]) {
    const attempts: Attempt[] = [];
    const page = recordingEditor(contentDocument(blocks), (attempt) => attempts.push(attempt));
    return (...edits: Edit[]) => {
      page.pause();
      expect(page.batch(...edits).acks.at(-1)).toMatchObject({ status: "applied" });
      return { ...attempts.at(-1)!, ref: page.replica.blocks[0]!.ref };
    };
  }
  const refOf = (blocks: ContentNode[]) => contentDocument(blocks) && editing(contentDocument(blocks)).ref(0);

  test("a mention and its space are what the person typed, one unit each, in a complete record", () => {
    const body = [p("Ask @an then")];
    const edit = recorder(...body);
    const { typed, record } = edit({ type: "insertInline", range: range(refOf(body), 4, 7), expected: "@an", inline: JSON.stringify(ann) });
    expect(typed).toBe(`${atom} `);
    expect(record.complete).toBe(true);
    expect(record.typed.reduce((sum, { len }) => sum + len, 0)).toBe(2);
  });

  test("a chip made of a link too; the name a chip leaves as text is not taken for typing", () => {
    const body = [p("", link("one"), "x")];
    const edit = recorder(...body);
    const made = edit({ type: "showLinkAs", at: point(refOf(body), 1), style: "chip" });
    expect([made.typed, made.record.complete]).toEqual([`${atom} `, true]);
    const back = edit({ type: "showLinkAs", at: point(made.ref, 0), style: "link" });
    expect([back.typed, back.record.complete, back.record.typed]).toEqual(["", false, []]);
  });

  test("the export of unsent text holds the word and the space, and no stand-in for the item", () => {
    const row = (operation_id: string, typed: string) => ({ page_id: "p", operation_id, typed });
    const rows = [row("a", "Ask @an"), row("b", `${atom} `), row("c", "then")];
    const [offered] = exportedDocumentUpdates(
      rows.map(({ page_id, operation_id }) => ({ page_id, operation_id, bytes: new Uint8Array() })),
      rows,
    );
    const doc = new Y.Doc();
    Y.applyUpdate(doc, offered!.bytes);
    expect(doc.getXmlFragment(DOCUMENT_FIELD).toString()).toContain("Ask @an then");
    doc.destroy();
  });
});
