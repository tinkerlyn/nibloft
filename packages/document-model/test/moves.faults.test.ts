import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { DOCUMENT_EDIT_ORIGIN } from "../src/index";
import { agree, apply, field, ipad, pull, ref, replica, send, typeAt } from "./moves-fixture";

/**
 * Faults of the `MoveTracker` that are known and open, each to fix before the iPad's Document editor is switched on (the
 * editor README, "Not yet supported"). A test here pins how a case ends today, which is wrong, beside the same case as
 * it should end: whoever fixes one turns its test into one of the right outcome.
 */

type Child = string | { node: string };
const nodesOf = (children: readonly Child[]) =>
  children.map((child) => {
    if (typeof child !== "string") return new Y.XmlElement(child.node);
    const text = new Y.XmlText();
    text.insert(0, child);
    return text;
  });
function paragraph(...children: Child[]) {
  const node = new Y.XmlElement("paragraph");
  node.insert(0, nodesOf(children));
  return node;
}
const textAt = (doc: Y.Doc, block: number) => (doc.getXmlFragment(field).get(block) as Y.XmlElement).get(0) as Y.XmlText;

function page(...lines: Y.XmlElement[]) {
  const seed = new Y.Doc();
  seed.clientID = 1;
  seed.getXmlFragment(field).insert(0, lines);
  const origin = Y.encodeStateAsUpdate(seed);
  const [server, web] = [replica(origin), replica(origin)];
  web.clientID = 20;
  const device = ipad(origin);
  pull(device, server);
  return { server, web, device };
}

const deleteLine = ({ device }: ReturnType<typeof page>, block: number) =>
  expect(apply(device.model, { type: "deleteBlock", block: ref(device, block) })).toMatchObject({ ok: true });
const joinUp = ({ device }: ReturnType<typeof page>, block: number) =>
  expect(apply(device.model, { type: "joinBlocks", block: ref(device, block - 1), next: ref(device, block) })).toMatchObject({ ok: true });

/** The iPad reads, sends and reads; everyone then shows the same. */
function finish({ server, web, device }: ReturnType<typeof page>) {
  pull(device, server);
  send(device.doc, server);
  pull(device, server);
  send(server, web);
  return agree(server, web, device.doc)!;
}

/**
 * What is matched already is marked by the character and the text counted by the UTF-16 code unit (`masked` in moves.ts),
 * so after an emoji, which is one character of two units, a mark lies beside the unit it is for. "#%" stands where an
 * emoji would: two units and two characters.
 */
describe("the text holds an emoji", () => {
  /** The iPad types " iPad" at the end of `line`, unsent; the browser deletes that line and writes others in one save. */
  function typing(line: string, ...written: string[]) {
    const scene = page(...["Alpha", line, "Omega"].map((text) => paragraph(text)));
    const { server, web, device } = scene;
    typeAt(device.doc, 1, line.length, " iPad");
    web.transact(() => {
      web.getXmlFragment(field).delete(1, 1);
      web.getXmlFragment(field).insert(
        1,
        written.map((text) => paragraph(text)),
      );
    });
    send(web, server);
    return finish(scene).slice(1, -1);
  }

  /**
   * The iPad joined `hidden` into "Alpha"; the browser moves it into a line gone already, moves `other` as well and writes
   * `written`. What the page keeps of the hidden line, which the server shows nowhere else.
   */
  function kept(hidden: string, written: string, other = "one more") {
    const scene = page(...["Alpha", "ab", hidden, "Omega", other].map((text) => paragraph(text)));
    const { server, web, device } = scene;
    deleteLine(scene, 1);
    send(device.doc, server);
    pull(device, server);
    joinUp(scene, 1);
    web.transact(() => {
      textAt(web, 3).insert(5, other);
      web.getXmlFragment(field).delete(4, 1);
    });
    web.getXmlFragment(field).insert(4, [paragraph(written)]);
    web.transact(() => {
      textAt(web, 1).insert(2, hidden);
      web.getXmlFragment(field).delete(2, 1);
    });
    send(web, server);
    const [first, ...rest] = finish(scene);
    expect([first!.slice(0, 5), ...rest]).toEqual(["Alpha", `Omega${other}`, written]);
    return first!.slice(5);
  }

  test("FAULT: unsent typing is lost with a line the browser wrote again as two", () => {
    expect(typing("Milk #% 5", "Milk", "Milk 5 #%")).toEqual(["Milk", "Milk 5 iPad #%"]);
    // Wanted: the same, " iPad" after the 5.
    expect(typing("Milk \u{1F600} 5", "Milk", "Milk 5 \u{1F600}")).toEqual(["Milk", "Milk 5 \u{1F600}"]);
  });

  test("FAULT: a character of a hidden line goes that shows nowhere else", () => {
    expect(kept("Call the dentist#%5#%", "#% Call the dentist #%#% 5")).toBe("5");
    // Wanted: "5".
    expect(kept("Call the dentist\u{1F600}5\u{1F600}", "\u{1F600} Call the dentist \u{1F600}\u{1F600} 5")).toBe("");
  });

  test("FAULT: an emoji shows twice", () => {
    expect(kept("#% Milk #%", "#%#% Milk 5", "Milk")).toBe("");
    // Wanted: "".
    expect(kept("\u{1F600} Milk \u{1F600}", "\u{1F600}\u{1F600} Milk 5", "Milk")).toBe("\u{1F600}");
  });
});

/**
 * The tracker compares one key character per unit, and what is no text has a character of its own there (`keysOf` in
 * moves.ts): U+E000 the text node every line has, U+E100 and up the nodes by name, U+FFFC an embed. The same character
 * typed as text is taken for that node, moved. Icon fonts use these; the iPad refuses U+FFFC as input.
 */
describe("a typed character is the one that stands for a node", () => {
  /** The iPad deletes the second line and types `typed` into the first in one step, unsent; the browser deletes that line too. */
  function replaced(line: Y.XmlElement, typed: string) {
    const scene = page(paragraph("Alpha"), line, paragraph("Omega"));
    const { server, web, device } = scene;
    device.doc.transact(() => {
      device.doc.getXmlFragment(field).delete(1, 1);
      textAt(device.doc, 0).insert(5, typed);
    }, DOCUMENT_EDIT_ORIGIN);
    web.getXmlFragment(field).delete(1, 1);
    send(web, server);
    return finish(scene);
  }

  test.each([
    ["x", "x"],
    ["U+F8FF, which stands for nothing on this page", "\uF8FF"],
  ])("%s stays", (_name, typed) => {
    expect(replaced(paragraph("Beta"), typed)).toEqual([`Alpha${typed}`, "Omega"]);
  });

  test("FAULT: U+E000, which stands for the text node of a plain line, is lost", () => {
    // Wanted: ["Alpha\uE000", "Omega"].
    expect(replaced(paragraph("Beta"), "\uE000")).toEqual(["Alpha", "Omega"]);
  });

  test("FAULT: one of U+E100 and up, which stands for a hard break, is lost with a line that holds one", () => {
    // Which one it is goes by the order in which the names of nodes were met.
    const lost = (line: () => Y.XmlElement) =>
      Array.from({ length: 16 }, (_, k) => String.fromCharCode(0xe100 + k)).filter((typed) => replaced(line(), typed)[0] === "Alpha");
    expect(lost(() => paragraph("Beta"))).toEqual([]);
    // Wanted: 0.
    expect(lost(() => paragraph("Be", { node: "hardBreak" }, "ta"))).toHaveLength(1);
  });
});

/**
 * Joining a line that holds a mention or a hard break into the page's first one, the iPad keeps the second paragraph and
 * writes the first one's text into it, as the web does. So the iPad has no copy of the second line, and nothing to keep
 * when the browser moves that line where the server shows it nowhere. That the first line goes with it is a loss of its
 * own, with or without the move (the editor README, "What remains").
 */
describe("the browser moves a line with a mention into one that is gone already, while the iPad joins it into the one above", () => {
  const line: Child[] = ["Meet ", { node: "userMention" }, " at five"];
  /** The text of each paragraph, a node in it as "@". */
  const shown = (doc: Y.Doc) =>
    doc
      .getXmlFragment(field)
      .toArray()
      .map((block) =>
        (block as Y.XmlElement)
          .toArray()
          .map((child) => (child instanceof Y.XmlText ? child.toString() : "@"))
          .join(""),
      );
  function moved({ before = [], joins }: { before?: string[]; joins: boolean }) {
    const scene = page(...[...before, "Alpha", "ab"].map((text) => paragraph(text)), paragraph(...line), paragraph("Omega"));
    const { server, web, device } = scene;
    const first = before.length;
    deleteLine(scene, first + 1);
    send(device.doc, server);
    pull(device, server);
    if (joins) joinUp(scene, first + 1);
    web.transact(() => {
      const gone = web.getXmlFragment(field).get(first + 1) as Y.XmlElement;
      gone.insert(gone.length, nodesOf(line));
      web.getXmlFragment(field).delete(first + 2, 1);
    });
    send(web, server);
    finish(scene);
    expect(shown(device.doc)).toEqual(shown(server));
    return shown(server);
  }

  test("with a line before them the iPad keeps the first paragraph, and its copy of the second line stays", () => {
    expect(moved({ before: ["Title"], joins: true })).toEqual(["Title", "AlphaMeet @ at five", "Omega"]);
  });

  test("without the iPad's join the moved line goes, as nobody holds a copy: the web's own loss", () => {
    expect(moved({ joins: false })).toEqual(["Alpha", "Omega"]);
  });

  test("FAULT: into the page's first line, both lines are lost", () => {
    // Wanted: ["AlphaMeet @ at five", "Omega"].
    expect(moved({ joins: true })).toEqual(["Omega"]);
  });
});
