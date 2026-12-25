import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { agree, apply, blocks, field, ipad, pull, ref, replica, send, typeAt } from "./moves-fixture";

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

/**
 * The iPad joins a line with a hard break into the one above and presses Enter at the same place, unsent; the browser,
 * which has read neither, makes the same join. The parts of the line follow the browser's text one by one, and the break
 * goes its own way. Nobody deleted anything.
 */
describe("the iPad joins a line with a hard break up and presses Enter there again, and the browser made the same join", () => {
  const beta = () => paragraph("Beta", { node: "hardBreak" }, "2nd");
  const lines = (doc: Y.Doc) =>
    doc
      .getXmlFragment(field)
      .toArray()
      .map((block) =>
        (block as Y.XmlElement)
          .toArray()
          .map((child) => (child instanceof Y.XmlText ? child.toString() : "@"))
          .join(""),
      );
  function both(gamma: boolean) {
    const more = gamma ? [paragraph("Gamma", { node: "hardBreak" }, "3rd")] : [];
    const scene = page(paragraph("Alpha"), beta(), ...more, paragraph("Omega"));
    if (gamma) joinUp(scene, 2);
    joinUp(scene, 1);
    expect(apply(scene.device.model, { type: "splitBlock", block: ref(scene.device, 0), offset: 5 })).toMatchObject({ ok: true });
    expect(lines(scene.device.doc)).toEqual(["Alpha", gamma ? "Beta@2ndGamma@3rd" : "Beta@2nd", "Omega"]);
    scene.web.transact(() => {
      const fragment = scene.web.getXmlFragment(field);
      const alpha = fragment.get(0) as Y.XmlElement;
      (alpha.get(0) as Y.XmlText).insert(5, "Beta");
      alpha.insert(1, nodesOf([{ node: "hardBreak" }, "2nd"]));
      fragment.delete(1, 1);
    });
    send(scene.web, scene.server);
    finish(scene);
    expect(lines(scene.device.doc)).toEqual(lines(scene.server));
    return lines(scene.server);
  }

  test("FAULT: the line stays joined, its two parts change places, and the break is lost", () => {
    // Wanted: ["Alpha", "Beta@2nd", "Omega"], or the join without the Enter.
    expect(both(false)).toEqual(["Alpha2ndBeta", "Omega"]);
  });

  test("FAULT: with another such line joined to it first, the parts of both are out of order, and both breaks are lost", () => {
    // Wanted: ["Alpha", "Beta@2ndGamma@3rd", "Omega"].
    expect(both(true)).toEqual(["Alpha2ndGammaBeta3rd", "Omega"]);
  });
});

/**
 * The iPad joins a line into the one above and types before it, unsent. The browser writes both lines anew, the joined
 * one as a heading, and the iPad reads that: its copies settle. Then the person joins the heading up. After a relaunch
 * the rows are read again, and the text of the line is in two of them.
 */
describe("the person joins a line up again that the browser wrote anew, and the page is opened again", () => {
  function opened(again: boolean) {
    const scene = page(paragraph("Title"), paragraph("Alpha"), paragraph("Beta line"), paragraph("Omega"));
    const { server, web, device } = scene;
    const origin = Y.encodeStateAsUpdate(web);
    joinUp(scene, 2);
    const start = { block: ref(device, 1), offset: 0 };
    expect(apply(device.model, { type: "replaceText", range: { from: start, to: start }, text: "typed " })).toMatchObject({ ok: true });
    web.transact(() => {
      const fragment = web.getXmlFragment(field);
      const heading = new Y.XmlElement("heading");
      heading.insert(0, nodesOf(["Beta line"]));
      fragment.delete(2, 1);
      fragment.insert(2, [heading]);
    });
    web.transact(() => {
      const fragment = web.getXmlFragment(field);
      fragment.delete(1, 1);
      fragment.insert(1, [paragraph("Alpha")]);
    });
    send(web, server);
    pull(device, server);
    expect(blocks(device.doc)).toEqual(["Title", "typed Alpha", "Beta line", "Omega"]);
    joinUp(scene, 2);
    expect(blocks(device.doc)).toEqual(["Title", "typed AlphaBeta line", "Omega"]);
    if (!again) return finish(scene);
    const next = ipad(origin);
    const known = Y.snapshot(next.doc);
    next.tracker.serverHolds(known.sv, known.ds);
    Y.applyUpdate(next.doc, Y.encodeStateAsUpdate(server));
    const read = Y.snapshot(next.doc);
    next.tracker.serverHolds(read.sv, read.ds);
    for (const row of device.written) next.tracker.replay(row, () => Y.applyUpdate(next.doc, row));
    next.tracker.repair(read);
    return finish({ ...scene, device: next });
  }

  test("while it stays open the line shows once", () => {
    expect(opened(false)).toEqual(["Title", "typed AlphaBeta line", "Omega"]);
  });

  test("FAULT: opened again, it shows twice", () => {
    // Wanted: ["Title", "typed AlphaBeta line", "Omega"].
    expect(opened(true)).toEqual(["Title", "typed AlphaBeta lineBeta line", "Omega"]);
  });
});

/**
 * The person deletes "Gone" and joins "Beta" into "Alpha", unsent. A browser joins "Beta" to "Gone", which it still shows,
 * and "Alpha" to "Title". The second join takes the line the iPad's copy is in. No fault of the server is needed.
 */
describe("a browser joins a line into one the person deleted, and joins the line the iPad's copy is in", () => {
  function joined(between: boolean) {
    const scene = page(...["Title", "Alpha", "Gone", "Beta"].map((text) => paragraph(text)));
    const { server, web, device } = scene;
    deleteLine(scene, 2);
    joinUp(scene, 2);
    expect(blocks(device.doc)).toEqual(["Title", "AlphaBeta"]);
    const joinInto = (line: number, offset: number, from: number, text: string) => {
      web.transact(() => {
        typeAt(web, line, offset, text);
        web.getXmlFragment(field).delete(from, 1);
      });
      send(web, server);
    };
    joinInto(2, 4, 3, "Beta");
    if (between) pull(device, server);
    joinInto(0, 5, 1, "Alpha");
    return finish(scene);
  }

  test("read one after the other, the line follows", () => {
    expect(joined(true)).toEqual(["TitleAlphaBeta"]);
  });

  test("FAULT: read together, the line is lost", () => {
    // Wanted: ["TitleAlphaBeta"].
    expect(joined(false)).toEqual(["TitleAlpha"]);
  });
});
