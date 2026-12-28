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
    ["a page", pageLink("p1"), "Plans"],
  ])("%s goes in place of the typed word, with a space after it and the caret behind that", (_, node, label) => {
    const session = editing(contentDocument([p("Ask @an then")]), {}, { pageTitle: () => "Plans" });
    sessions.push(session);
    const ref = session.ref(0);
    expect(session.edit(choose(session, 0, 4, "@an", node))).toMatchObject({ status: "applied", selection: range(ref, 6) });
    expect(session.block(0).runs).toEqual([{ text: "Ask " }, { text: atom, atom: { kind: "known", label } }, { text: "  then" }]);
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
