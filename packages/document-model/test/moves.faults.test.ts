import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { agree, apply, field, ipad, pull, ref, replica, send } from "./moves-fixture";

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
