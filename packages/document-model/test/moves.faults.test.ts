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
 * when the browser moves that line where the server shows it nowhere. The first line, which only the join took away,
 * shows again (`moves.putback.test.ts`).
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

  test("FAULT: into the page's first line, the moved line is lost; the first one shows again", () => {
    // Wanted: ["AlphaMeet @ at five", "Omega"].
    expect(moved({ joins: true })).toEqual(["Alpha", "Omega"]);
  });
});

/**
 * The iPad joined a line with a hard break into the one above, unsent, and the browser writes that one anew, as a
 * heading or in a quote, or joins it further up. The joined text follows, but not the break where it stood: text goes
 * into the text the browser wrote, each piece right after the last character of the line above, and a break beside it.
 */
describe("the browser writes a line anew that the iPad joined one with a hard break into", () => {
  const shownIn = (node: Y.XmlElement | Y.XmlFragment): string =>
    node
      .toArray()
      .map((child) => (child instanceof Y.XmlText ? child.toString() : (child as Y.XmlElement).nodeName === "hardBreak" ? "@" : shownIn(child as Y.XmlElement)))
      .join("");
  function rewritten(act: (page: Y.XmlFragment) => void) {
    const scene = page(paragraph("Title"), paragraph("Alpha"), paragraph("Beta", { node: "hardBreak" }, "2nd"), paragraph("Omega"));
    joinUp(scene, 2);
    scene.web.transact(() => act(scene.web.getXmlFragment(field)));
    send(scene.web, scene.server);
    finish(scene);
    expect(blocksOf(scene.device.doc)).toEqual(blocksOf(scene.server));
    return blocksOf(scene.server);
  }
  const blocksOf = (doc: Y.Doc) =>
    doc
      .getXmlFragment(field)
      .toArray()
      .map((block) => shownIn(block as Y.XmlElement));

  test("FAULT: as a heading, its two parts change places", () => {
    // Wanted: ["Title", "AlphaBeta@2nd", "Omega"].
    const heading = (fragment: Y.XmlFragment) => {
      const node = new Y.XmlElement("heading");
      node.insert(0, [new Y.XmlText("Alpha")]);
      fragment.delete(1, 1);
      fragment.insert(1, [node]);
    };
    expect(rewritten(heading)).toEqual(["Title", "Alpha2ndBeta@", "Omega"]);
  });

  test("FAULT: in a quote, the same", () => {
    // Wanted: ["Title", "AlphaBeta@2nd", "Omega"].
    const quote = (fragment: Y.XmlFragment) => {
      const node = new Y.XmlElement("blockquote");
      node.insert(0, [paragraph("Alpha")]);
      fragment.delete(1, 1);
      fragment.insert(1, [node]);
    };
    expect(rewritten(quote)).toEqual(["Title", "Alpha2ndBeta@", "Omega"]);
  });

  test("FAULT: joined into the line above, the same, and the break is lost", () => {
    // Wanted: ["TitleAlphaBeta@2nd", "Omega"].
    const join = (fragment: Y.XmlFragment) => {
      const title = (fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText;
      title.insert(title.length, "Alpha");
      fragment.delete(1, 1);
    };
    expect(rewritten(join)).toEqual(["TitleAlpha2ndBeta", "Omega"]);
  });
});
