import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { DOCUMENT_EDIT_ORIGIN, DOCUMENT_REPAIR_ORIGIN, writtenBy, type Written } from "../src/index";
import { apply, field, ipad, pull, ref, replica, send, typeAt } from "./moves-fixture";

/**
 * A line the iPad joined into another one, unsent, when the browser deletes that other line: the server still shows the
 * joined line, which only the join took away, and the iPad puts it back (`MoveTracker.putBack`).
 */

type Child = string | { node: string; attributes?: Record<string, string> } | { text: string; format: Record<string, unknown> };
type Line = { name?: string; attributes?: Record<string, unknown>; children: (Child | Line)[] };

function build(line: Line): Y.XmlElement {
  const element = new Y.XmlElement(line.name ?? "paragraph");
  for (const [key, value] of Object.entries(line.attributes ?? {})) element.setAttribute(key, value as string);
  element.insert(
    0,
    line.children.map((child) => {
      if (typeof child !== "string" && "children" in child) return build(child);
      if (typeof child !== "string" && "node" in child) {
        const node = new Y.XmlElement(child.node);
        for (const [key, value] of Object.entries(child.attributes ?? {})) node.setAttribute(key, value);
        return node;
      }
      const text = new Y.XmlText();
      if (typeof child === "string") text.insert(0, child);
      else text.insert(0, child.text, child.format);
      return text;
    }),
  );
  return element;
}
const line = (...children: Child[]): Line => ({ children });
const asLine = (value: string | Line): Line => (typeof value === "string" ? line(value) : value);

function page(...lines: (string | Line)[]) {
  const seed = new Y.Doc();
  seed.clientID = 1;
  seed.getXmlFragment(field).insert(
    0,
    lines.map((value) => build(asLine(value))),
  );
  const origin = Y.encodeStateAsUpdate(seed);
  const [server, web] = [replica(origin), replica(origin)];
  web.clientID = 20;
  const device = ipad(origin);
  pull(device, server);
  return { origin, server, web, device };
}
type Scene = ReturnType<typeof page>;
type Device = Scene["device"];

/** Each top-level node as text: a paragraph's text with a node in it as "@", any other node as its name around what it holds. */
function shown(doc: Y.Doc): string[] {
  const inline = new Set(["userMention", "hardBreak"]);
  const one = (node: unknown): string => {
    if (node instanceof Y.XmlText)
      return node
        .toDelta()
        .map((op: { insert: unknown }) => op.insert)
        .join("");
    const element = node as Y.XmlElement;
    if (inline.has(element.nodeName)) return "@";
    const inner = element.toArray().map(one);
    if (element.nodeName === "paragraph") return inner.join("");
    return `${element.nodeName}(${inner.join(element.nodeName === "heading" ? "" : " | ")})`;
  };
  return doc.getXmlFragment(field).toArray().map(one);
}

const joinUp = (device: Device, block: number) =>
  expect(apply(device.model, { type: "joinBlocks", block: ref(device, block - 1), next: ref(device, block) })).toMatchObject({ ok: true });
/** The ref of a block inside others, by its place in each. */
function inner(device: Device, ...path: number[]) {
  let blocks = device.model.project().blocks;
  let found: (typeof blocks)[number] | undefined;
  for (const index of path) {
    found = blocks[index]!;
    blocks = "children" in found ? found.children : [];
  }
  return found!.ref;
}
const cut = (doc: Y.Doc, block: number, count = 1) => doc.getXmlFragment(field).delete(block, count);
const node = (doc: Y.Doc, ...path: number[]) =>
  path.reduce((parent: Y.XmlFragment, index) => parent.get(index) as Y.XmlElement, doc.getXmlFragment(field)) as Y.XmlElement;

/** The browser moves a line of text, as the editor does: the paragraph deleted and one like it inserted. */
const move = (web: Y.Doc, from: number, to: number, text: string) =>
  web.transact(() => {
    cut(web, from);
    web.getXmlFragment(field).insert(to, [build(line(text))]);
  });
/** The browser joins a line of text into the one above. */
const joinInWeb = (web: Y.Doc, block: number, text: string) =>
  web.transact(() => {
    const above = node(web, block - 1).get(0) as Y.XmlText;
    above.insert(above.length, text);
    cut(web, block);
  });

/** The browser reads and the iPad sends and reads until nobody has anything new; all show the same then. */
function finish({ server, web, device }: Pick<Scene, "server" | "web" | "device">) {
  for (let round = 0; round < 2; round++) {
    pull(device, server);
    send(device.doc, server);
    pull(device, server);
    send(server, web);
  }
  expect(shown(device.doc)).toEqual(shown(server));
  expect(shown(web)).toEqual(shown(server));
  return shown(server);
}
/** The iPad joins, the browser deletes the line joined into, unread by each other. */
function crossed(lines: (string | Line)[], block: number, gone = block - 1) {
  const scene = page(...lines);
  joinUp(scene.device, block);
  cut(scene.web, gone);
  send(scene.web, scene.server);
  return scene;
}
/** The iPad built again on what the server held and its rows, the first `sent` of which the server acknowledged. */
function relaunch(scene: Scene, body: Uint8Array, reads: Uint8Array[] = [], rows = scene.device.written, sent = 0) {
  const again = ipad(body);
  again.tracker.serverHolds(Y.snapshot(again.doc).sv, Y.snapshot(again.doc).ds);
  for (const read of reads) Y.applyUpdate(again.doc, read);
  const replay = (row: Uint8Array) => again.tracker.replay(row, () => Y.applyUpdate(again.doc, row));
  for (const row of rows.slice(0, sent)) {
    again.tracker.acknowledged(row);
    replay(row);
  }
  const known = Y.snapshot(again.doc);
  again.tracker.serverHolds(known.sv, known.ds);
  rows.slice(sent).forEach(replay);
  again.tracker.repair(known, null);
  return { ...scene, device: again };
}

const mention = { node: "userMention", attributes: { userId: "u1", name: "Anna" } };
const kinds: [string, Line, string][] = [
  ["text", line("Beta"), "Beta"],
  ["a single character", line("B"), "B"],
  ["a mention between text", line("Meet ", mention, " at five"), "Meet @ at five"],
  ["a mention alone", line(mention), "@"],
  ["a hard break", line("Beta", { node: "hardBreak" }, "two"), "Beta@two"],
];

describe("a line joined into one the browser deletes shows again", () => {
  test.each(kinds)("%s, among other lines", (_, second, text) => {
    expect(finish(crossed(["Title", "Alpha", second, "Omega", "Psi"], 2))).toEqual(["Title", text, "Omega", "Psi"]);
  });

  test("the first lines of a page, and its last", () => {
    expect(finish(crossed(["Alpha", "Beta", "Omega"], 1))).toEqual(["Beta", "Omega"]);
    expect(finish(crossed(["Alpha", "Beta"], 1))).toEqual(["Beta"]);
  });

  test("where the join keeps the second line, the first one", () => {
    // Its text went into the line with the mention, as on the web, and the browser deletes that one.
    expect(finish(crossed(["Alpha", line("Meet ", mention, " at five"), "Omega"], 1, 1))).toEqual(["Alpha", "Omega"]);
  });

  test("as the server shows it: its kind, its formatting and what a mention names", () => {
    const heading: Line = {
      name: "heading",
      attributes: { level: 2, textAlign: "center" },
      children: ["Meet ", mention, { text: " at five 😀", format: { bold: {} } }, { text: " here", format: { link: { href: "https://example.org" } } }],
    };
    const scene = crossed(["Title", "Alpha", heading, "Omega", "Psi"], 2);
    const expected = scene.web.getXmlFragment(field).toString();
    expect(expected).toContain("Anna");
    finish(scene);
    expect(scene.server.getXmlFragment(field).toString()).toBe(expected);
    expect(node(scene.server, 1).getAttributes()).toEqual(node(scene.web, 1).getAttributes());
    expect(node(scene.server, 1).getAttribute("level")).toBe(2);
  });

  test("without the centering the browser took off meanwhile", () => {
    const scene = page("Title", "Alpha", { ...line("Beta"), attributes: { textAlign: "center" } }, "Omega");
    joinUp(scene.device, 2);
    node(scene.web, 2).removeAttribute("textAlign");
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Beta", "Omega"]);
    expect(node(scene.server, 1).getAttributes()).toEqual({});
  });

  test("long ones in several transactions, each within a row, and no more than a repair may write", () => {
    const long = Array.from({ length: 5 }, (_, index) => `${index} `.repeat(5_000));
    const scene = page("Title", "Alpha", ...long, "Omega");
    for (const _ of long) joinUp(scene.device, 2);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    const rows = scene.device.written.length;
    expect(pull(scene.device, scene.server)).toBe(true);
    const repairs = scene.device.written.slice(rows);
    expect(repairs).toHaveLength(3);
    for (const { length } of repairs) expect(length).toBeLessThan(96 * 1024);
    expect(finish(scene)).toEqual(["Title", ...long, "Omega"]);
  });

  test("once, however often the iPad reads and repairs before it sends", () => {
    const scene = crossed(["Title", "Alpha", "Beta", "Omega"], 2);
    expect(pull(scene.device, scene.server)).toBe(true);
    expect(pull(scene.device, scene.server)).toBe(false);
    expect(scene.device.tracker.repair(Y.snapshot(scene.server))).toBe(false);
    expect(finish(scene)).toEqual(["Title", "Beta", "Omega"]);
  });

  test.each([
    ["the last join first", [3, 2]],
    ["the first join first", [2, 2]],
  ])("several joined up in turn, in their order: %s", (_, joins) => {
    const scene = page("Top", "Title", "Alpha", "Beta", "Omega");
    for (const block of joins) joinUp(scene.device, block);
    expect(shown(scene.device.doc)).toEqual(["Top", "TitleAlphaBeta", "Omega"]);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Top", "Alpha", "Beta", "Omega"]);
  });

  test("a list item taken out of its list and joined up, with its place in the list", () => {
    const list = (...items: string[]): Line => ({ name: "bulletList", children: items.map((item) => ({ name: "listItem", children: [line(item)] })) });
    const scene = page("Title", list("one", "two"), "Omega");
    const second = inner(scene.device, 1, 1, 0);
    expect(apply(scene.device.model, { type: "backspaceAtBlockStart", block: second })).toMatchObject({ ok: true });
    expect(shown(scene.device.doc)).toEqual(["Title", "bulletList(listItem(one))", "two", "Omega"]);
    expect(apply(scene.device.model, { type: "backspaceAtBlockStart", block: ref(scene.device, 2) })).toMatchObject({ ok: true });
    expect(shown(scene.device.doc)).toEqual(["Title", "bulletList(listItem(onetwo))", "Omega"]);
    node(scene.web, 1).delete(0, 1);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "bulletList(listItem(two))", "Omega"]);
  });
});

describe("what of it shows", () => {
  test("not what the person deleted of it after the join; what they typed there goes with the deleted line, as without the rule", () => {
    const scene = page("Title", "Alpha", "Beta line", "Omega");
    joinUp(scene.device, 2);
    write(scene.device, 1, 9, 14, "!");
    expect(shown(scene.device.doc)).toEqual(["Title", "AlphaBeta!", "Omega"]);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Beta", "Omega"]);
  });

  test("not what the person deleted of it before the join, and what they typed into it then", () => {
    const scene = page("Title", "Alpha", "Beta line", "Omega");
    write(scene.device, 2, 4, 9, " typed");
    joinUp(scene.device, 2);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Beta typed", "Omega"]);
  });

  test("nothing, where the person had deleted all of it", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 2);
    write(scene.device, 1, 5, 9, "");
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Omega"]);
  });

  test("what the browser typed into it: read before the deletion, with it, and after it", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    const type = (block: number, offset: number, text: string) => (node(scene.web, block).get(0) as unknown as Y.XmlText).insert(offset, text);
    joinUp(scene.device, 2);
    type(2, 4, " one");
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    expect(shown(scene.device.doc)).toEqual(["Title", "AlphaBeta one", "Omega"]);
    cut(scene.web, 1);
    type(1, 8, " two");
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    expect(shown(scene.device.doc)).toEqual(["Title", "Beta one two", "Omega"]);
    type(1, 12, " three");
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Beta one two three", "Omega"]);
  });

  test("not what the browser deleted of it", () => {
    const scene = page("Title", "Alpha", "Beta line", "Omega");
    joinUp(scene.device, 2);
    (node(scene.web, 2).get(0) as unknown as Y.XmlText).delete(4, 5);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Beta", "Omega"]);
  });
});

/** The person writes over a stretch of a block. */
const write = (device: Device, block: number, from: number, to: number, text: string) => {
  const target = ref(device, block);
  expect(apply(device.model, { type: "replaceText", range: { from: { block: target, offset: from }, to: { block: target, offset: to } }, text })).toMatchObject(
    { ok: true },
  );
};

describe("nothing is put back", () => {
  test("where the server deleted the joined line too", () => {
    const scene = crossed(["Title", "Alpha", "Beta", "Omega"], 2);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Omega"]);
  });

  test("where the server deleted the joined line too, and the person had typed into it: delete wins, as without the rule", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    write(scene.device, 2, 4, 4, " typed");
    joinUp(scene.device, 2);
    cut(scene.web, 1, 2);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Omega"]);
  });

  test("where the browser emptied the joined line", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 2);
    (node(scene.web, 2).get(0) as unknown as Y.XmlText).delete(0, 4);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Omega"]);
  });

  test("where the browser moved the joined line: it shows where the browser put it", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 2);
    scene.web.transact(() => {
      cut(scene.web, 1, 2);
      scene.web.getXmlFragment(field).insert(2, [build(line("Beta"))]);
    });
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Omega", "Beta"]);
  });

  test("where the person took an Enter back with the join, and the Enter alone reaches the server after the browser made a heading of both", () => {
    const scene = page("Title", "AlphaBeta", "Omega");
    expect(apply(scene.device.model, { type: "splitBlock", block: ref(scene.device, 1), offset: 5 })).toMatchObject({ ok: true });
    joinUp(scene.device, 2);
    scene.web.transact(() => {
      cut(scene.web, 1);
      scene.web.getXmlFragment(field).insert(1, [build({ name: "heading", children: ["AlphaBeta"] })]);
    });
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    Y.applyUpdate(scene.server, scene.device.written[0]!);
    expect(shown(scene.server)).toEqual(["Title", "heading(AlphaBeta)", "Beta", "Omega"]);
    expect(finish(scene)).toEqual(["Title", "heading(AlphaBeta)", "Omega"]);
  });

  test("where the browser moved the line joined into: the join follows it", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 2);
    scene.web.transact(() => {
      cut(scene.web, 1);
      scene.web.getXmlFragment(field).insert(3, [build(line("Alpha"))]);
    });
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Omega", "AlphaBeta"]);
  });

  test("where the person moved some of it on: the rest follows that, as without the rule", () => {
    const scene = page("Title", "Alpha", "Beta line", "Omega");
    joinUp(scene.device, 2);
    expect(apply(scene.device.model, { type: "splitBlock", block: ref(scene.device, 1), offset: 9 })).toMatchObject({ ok: true });
    expect(shown(scene.device.doc)).toEqual(["Title", "AlphaBeta", " line", "Omega"]);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Beta line", "Omega"]);
  });

  /** Ways the browser takes the line joined into away while its text goes on in a node it makes. */
  const takes: [string, (web: Y.Doc) => void][] = [
    [
      "makes it a heading",
      (web) => void (cut(web, 1), web.getXmlFragment(field).insert(1, [build({ name: "heading", attributes: { level: 1 }, children: ["Alpha"] })])),
    ],
    ["quotes it", (web) => void (cut(web, 1), web.getXmlFragment(field).insert(1, [build({ name: "blockquote", children: [line("Alpha")] })]))],
    ["joins it into the one before", (web) => void (cut(web, 1), (node(web, 0).get(0) as unknown as Y.XmlText).insert(5, "Alpha"))],
  ];
  describe.each(takes)("where the browser %s: what the join added follows the text, as without the rule", (_, take) => {
    test.each(kinds)("%s, and no part of it shows twice", (_, second, text) => {
      for (const later of [false, true]) {
        const scene = page("Title", "Alpha", second, "Omega", "Psi");
        joinUp(scene.device, 2);
        scene.web.transact(() => take(scene.web));
        send(scene.web, scene.server);
        const read = Y.encodeStateAsUpdate(scene.server, Y.encodeStateVectorFromUpdate(scene.origin));
        const all = finish(later ? relaunch(scene, scene.origin, [read]) : scene).join("");
        for (const word of ["Title", "Alpha", "Omega", "Psi", ...text.split("@"), "@"])
          if (word) expect({ word, times: all.split(word).length - 1 }).toEqual({ word, times: expect.toSatisfy((times: number) => times <= 1) });
      }
    });
  });

  test("where the person deleted the joined line", () => {
    for (const later of [false, true]) {
      const scene = page("Title", "Alpha", "Beta", "Omega");
      joinUp(scene.device, 2);
      expect(apply(scene.device.model, { type: "deleteBlock", block: ref(scene.device, 1) })).toMatchObject({ ok: true });
      cut(scene.web, 1);
      send(scene.web, scene.server);
      expect(finish(later ? relaunch(scene, Y.encodeStateAsUpdate(scene.server)) : scene)).toEqual(["Title", "Omega"]);
    }
  });

  test("where the person deleted the joined line, and what they typed elsewhere went with a line the browser deleted", () => {
    const deleted = (joins: number, ...lines: string[]) => {
      const scene = page(...lines);
      for (let count = 0; count < joins; count++) joinUp(scene.device, 2);
      expect(apply(scene.device.model, { type: "deleteBlock", block: ref(scene.device, 1) })).toMatchObject({ ok: true });
      write(scene.device, 2, 3, 3, " x");
      expect(shown(scene.device.doc)).toEqual(["Title", "Omega", "Psi x"]);
      return scene;
    };
    // What the browser wrote into the line that the person deleted shows nowhere, but nothing of the person's went with it.
    for (const later of [false, true]) {
      const scene = deleted(1, "Title", "Alpha", "Beta line", "Omega", "Psi");
      typeAt(scene.web, 2, 9, " by Anna");
      cut(scene.web, 4);
      send(scene.web, scene.server);
      expect(finish(later ? relaunch(scene, scene.origin, [Y.encodeStateAsUpdate(scene.server)]) : scene)).toEqual(["Title", "Omega"]);
    }
    // The browser joined the same two lines: "Gamma line" is the person's own deletion, not only the browser's text.
    const scene = deleted(2, "Title", "Alpha", "Beta line", "Gamma line", "Omega", "Psi");
    joinInWeb(scene.web, 3, "Gamma line");
    cut(scene.web, 4);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Omega"]);
  });

  test("where the server had the join, acknowledged or not: the browser saw the line it deleted", () => {
    for (const heard of [true, false]) {
      const scene = page("Title", "Alpha", "Beta", "Omega");
      joinUp(scene.device, 2);
      send(scene.device.doc, scene.server);
      if (heard) scene.device.tracker.acknowledged(scene.device.written[0]!);
      send(scene.server, scene.web);
      cut(scene.web, 1);
      send(scene.web, scene.server);
      expect(finish(scene)).toEqual(["Title", "Omega"]);
    }
  });

  test("where the join was acknowledged between the browser's deletion and the read that shows it", () => {
    const scene = crossed(["Title", "Alpha", "Beta", "Omega"], 2);
    send(scene.device.doc, scene.server);
    scene.device.tracker.acknowledged(scene.device.written[0]!);
    expect(finish(scene)).toEqual(["Title", "Omega"]);
  });

  test("where the join was acknowledged between that read and the repair", () => {
    const scene = crossed(["Title", "Alpha", "Beta", "Omega"], 2);
    const { tracker, doc, written } = scene.device;
    const read = Y.snapshot(scene.server);
    tracker.serverHolds(read.sv);
    send(scene.server, doc);
    tracker.acknowledged(written[0]!);
    expect(tracker.repair(read)).toBe(false);
    expect(shown(doc)).toEqual(["Title", "Omega"]);
  });

  test("where an undo brought the line back before the repair", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    const history = new Y.UndoManager(scene.device.doc.getXmlFragment(field), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
    joinUp(scene.device, 2);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    send(scene.server, scene.device.doc);
    history.undo();
    expect(shown(scene.device.doc)).toEqual(["Title", "Beta", "Omega"]);
    expect(finish(scene)).toEqual(["Title", "Beta", "Omega"]);
  });

  test("where the node around the line is gone from the server's page", () => {
    const quote: Line = { name: "blockquote", children: [line("Alpha"), line("Beta")] };
    const scene = page("Title", quote, "Omega");
    expect(apply(scene.device.model, { type: "joinBlocks", block: inner(scene.device, 1, 0), next: inner(scene.device, 1, 1) })).toMatchObject({ ok: true });
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Omega"]);
  });

  test("LIMIT: where the list item around the line holds another one, which is outside the list now", () => {
    const item = (...lines: string[]): Line => ({ name: "listItem", children: lines.map((text) => line(text)) });
    const scene = page("Title", { name: "bulletList", children: [item("one"), item("two", "three")] }, "Omega");
    apply(scene.device.model, { type: "backspaceAtBlockStart", block: inner(scene.device, 1, 1, 0) });
    apply(scene.device.model, { type: "backspaceAtBlockStart", block: ref(scene.device, 2) });
    expect(shown(scene.device.doc)).toEqual(["Title", "bulletList(listItem(onetwo))", "three", "Omega"]);
    node(scene.web, 1).delete(0, 1);
    send(scene.web, scene.server);
    // Wanted: "two" as well, in the list or above "three".
    expect(finish(scene)).toEqual(["Title", "bulletList()", "three", "Omega"]);
  });

  test("where no row could hold it", () => {
    const long = "Beta line. ".repeat(3_000);
    const scene = crossed(["Title", "Alpha", long, "Omega"], 2);
    expect(pull(scene.device, scene.server)).toBe(false);
    expect(finish(scene)).toEqual(["Title", "Omega"]);
  });
});

describe("the browser changes the line after it was put back, before the join reaches the server", () => {
  test.each(kinds)("it deletes it: the line goes whole (%s)", (_, second) => {
    const scene = crossed(["Title", "Alpha", second, "Omega", "Psi"], 2);
    pull(scene.device, scene.server);
    expect(shown(scene.device.doc)).toHaveLength(4);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Omega", "Psi"]);
  });

  test.each(kinds)("it deletes it, and a repair that settles nothing leaves the line; the next that may takes it whole (%s)", (_, second) => {
    const scene = crossed(["Title", "Alpha", second, "Omega", "Psi"], 2);
    pull(scene.device, scene.server);
    const before = shown(scene.device.doc);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    Y.applyUpdate(scene.device.doc, Y.encodeStateAsUpdate(scene.server));
    const state = Y.snapshot(scene.server);
    scene.device.tracker.repair(state, state, { settle: false });
    expect(shown(scene.device.doc)).toEqual(before);
    scene.device.tracker.repair(state);
    expect(shown(scene.device.doc)).toEqual(["Title", "Omega", "Psi"]);
  });

  test.each(kinds)("it moves it: the line shows once, where the browser put it (%s)", (_, second, text) => {
    const scene = crossed(["Title", "Alpha", second, "Omega", "Psi"], 2);
    pull(scene.device, scene.server);
    scene.web.transact(() => {
      cut(scene.web, 1);
      scene.web.getXmlFragment(field).insert(2, [build(second)]);
    });
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Omega", text, "Psi"]);
  });

  // As after any move the iPad sent: once the server holds the join, nothing tells whether the browser knew of it.
  describe.each(["just before the join, which the iPad sends without reading again", "after the join and the line put back"])("saved %s", (when) => {
    test.each([
      ["moves", ["Title", "Beta", "Omega", "Beta"]],
      ["deletes", ["Title", "Beta", "Omega"]],
    ])("LIMIT: it %s it without having read the join: the line put back stays", (how, expected) => {
      const scene = crossed(["Title", "Alpha", "Beta", "Omega"], 2);
      pull(scene.device, scene.server);
      if (how === "moves") move(scene.web, 1, 2, "Beta");
      else cut(scene.web, 1);
      if (when.startsWith("just")) send(scene.web, scene.server);
      send(scene.device.doc, scene.server);
      send(scene.web, scene.server);
      expect(shown(scene.server)).toEqual(expected);
      expect(finish(scene)).toEqual(expected);
    });
  });

  test("it deletes it, and the person typed into it: the typing stays", () => {
    const scene = crossed(["Title", "Alpha", "Beta", "Omega"], 2);
    pull(scene.device, scene.server);
    const target = ref(scene.device, 1);
    expect(
      apply(scene.device.model, { type: "replaceText", range: { from: { block: target, offset: 4 }, to: { block: target, offset: 4 } }, text: " mine" }),
    ).toMatchObject({ ok: true });
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", " mine", "Omega"]);
  });

  test("it deletes it, and something else of the browser's arrives collected: the line goes all the same, also where the iPad was closed", () => {
    for (const closed of [false, true]) {
      const scene = crossed(["Title", "Alpha", "Beta", "Omega"], 2);
      const read = Y.encodeStateAsUpdate(scene.server, Y.encodeStateVectorFromUpdate(scene.origin));
      pull(scene.device, scene.server);
      const next = closed ? relaunch(scene, scene.origin, [read]) : scene;
      next.web.getXmlFragment(field).insert(2, [build(line("written and removed"))]);
      cut(next.web, 1, 2);
      send(next.web, next.server);
      expect({ closed, shown: finish(next) }).toEqual({ closed, shown: ["Title", "Omega"] });
    }
  });

  test("it deletes it, and the person had deleted the line put back: nothing else goes", () => {
    for (const below of [["Omega", "Psi"], ["Omega"], []]) {
      const scene = crossed(["Title", "Alpha", "Beta", ...below], 2);
      pull(scene.device, scene.server);
      expect(apply(scene.device.model, { type: "deleteBlock", block: ref(scene.device, 1) })).toMatchObject({ ok: true });
      cut(scene.web, 1);
      send(scene.web, scene.server);
      expect(finish(scene)).toEqual(["Title", ...below]);
    }
  });

  test("it deletes it, and the person joined a line with a mention into it: that one stays", () => {
    const scene = crossed(["Title", "Alpha", "Beta", line(mention), "Omega", "Psi"], 2);
    pull(scene.device, scene.server);
    joinUp(scene.device, 2);
    expect(shown(scene.device.doc)).toEqual(["Title", "Beta@", "Omega", "Psi"]);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    expect(shown(scene.device.doc)).toEqual(["Title", "@", "Omega", "Psi"]);
  });

  test("it deletes a line with a mention: the repair says why the mention goes", () => {
    const scene = crossed(["Title", "Alpha", line("Meet ", mention), "Omega", "Psi"], 2);
    pull(scene.device, scene.server);
    const copy = (node(scene.device.doc, 1).get(1) as unknown as { _item: Y.Item })._item.id;
    const told: (Written | undefined)[] = [];
    scene.device.doc.on("afterTransaction", (transaction: Y.Transaction) => {
      if (transaction.origin === DOCUMENT_REPAIR_ORIGIN) told.push(writtenBy(scene.device.doc.getXmlFragment(field), transaction));
    });
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Title", "Omega", "Psi"]);
    expect(told.flatMap((written) => written!.gone)).toContainEqual({ ...copy, len: 1, source: expect.objectContaining({ client: 1 }) });
  });

  test("it deletes a line with only a mention, and the person put a hard break into it: that one stays", () => {
    const scene = crossed(["Title", "Alpha", line(mention), "Omega"], 2);
    pull(scene.device, scene.server);
    expect(apply(scene.device.model, { type: "insertHardBreak", block: ref(scene.device, 1), offset: 0 })).toMatchObject({ ok: true });
    cut(scene.web, 1);
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    expect(node(scene.device.doc, 1).toString()).toContain("hardbreak");
  });

  test("the person empties the line, to write it anew: it stays", () => {
    const scene = crossed(["Title", "Alpha", "Beta", "Omega"], 2);
    pull(scene.device, scene.server);
    write(scene.device, 1, 0, 4, "");
    typeAt(scene.web, 0, 5, "!");
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    expect(shown(scene.device.doc)).toEqual(["Title!", "", "Omega"]);
  });

  test("the join reaches the server before the line does: the line stays", () => {
    const scene = crossed(["Title", "Alpha", "Beta", "Omega"], 2);
    pull(scene.device, scene.server);
    const [join, again] = scene.device.written;
    expect(scene.device.written).toHaveLength(2);
    Y.applyUpdate(scene.server, join!);
    pull(scene.device, scene.server);
    expect(shown(scene.device.doc)).toEqual(["Title", "Beta", "Omega"]);
    Y.applyUpdate(scene.server, again!);
    expect(finish(scene)).toEqual(["Title", "Beta", "Omega"]);
  });
});

describe("the iPad is closed or killed", () => {
  const readOf = ({ server, origin }: Scene) => Y.encodeStateAsUpdate(server, Y.encodeStateVectorFromUpdate(origin));

  test("after the join, before the read", () => {
    const scene = crossed(["Title", "Alpha", "Beta", "Omega"], 2);
    expect(finish(relaunch(scene, scene.origin))).toEqual(["Title", "Beta", "Omega"]);
  });

  test("after the read was stored, before the line was put back", () => {
    const scene = crossed(["Title", "Alpha", "Beta", "Omega"], 2);
    expect(finish(relaunch(scene, scene.origin, [readOf(scene)]))).toEqual(["Title", "Beta", "Omega"]);
  });

  test.each(kinds)("and the page downloaded again meanwhile, the deleted line and the join's copy collected (%s)", (_, second, text) => {
    const scene = crossed(["Title", "Alpha", second, "Omega", "Psi"], 2);
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server)))).toEqual(["Title", text, "Omega", "Psi"]);
  });

  test("and the sender asks whether to read before it sends the join: it should", () => {
    const scene = crossed(["Title", "Alpha", "Beta", "Omega"], 2);
    const again = ipad(Y.encodeStateAsUpdate(scene.server));
    const known = Y.snapshot(again.doc);
    again.tracker.serverHolds(known.sv, known.ds);
    const [join] = scene.device.written;
    again.tracker.replay(join!, () => Y.applyUpdate(again.doc, join!));
    expect(again.tracker.unsettled(known)).toBe(true);
  });

  test("and the page downloaded again, the join in one row with a deletion in the joined text: that text is not put back", () => {
    const scene = page("Title", "Alpha", "Beta line", "Omega");
    joinUp(scene.device, 2);
    write(scene.device, 1, 9, 14, "");
    cut(scene.web, 1);
    send(scene.web, scene.server);
    // Rows that wait are merged into one.
    const row = Y.mergeUpdates(scene.device.written);
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], [row]))).toEqual(["Title", "Beta", "Omega"]);
  });

  test("LIMIT: the join in one row with the deletion of another line, each with a hard break: the breaks could be each other's, and the line shows without", () => {
    const broken = (...words: [string, string]) => line(words[0], { node: "hardBreak" }, words[1]);
    for (const newer of [false, true]) {
      const scene = page("Title", "Alpha", broken("one", "two"), broken("Beta", "line"), "Omega", "Psi");
      expect(apply(scene.device.model, { type: "deleteBlock", block: ref(scene.device, 2) })).toMatchObject({ ok: true });
      joinUp(scene.device, 2);
      cut(scene.web, 1);
      send(scene.web, scene.server);
      const row = Y.mergeUpdates(scene.device.written);
      const next = newer ? relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], [row]) : relaunch(scene, scene.origin, [readOf(scene)], [row]);
      // Wanted: ["Title", "Beta@line", "Omega", "Psi"], as with two rows.
      expect(finish(next)).toEqual(["Title", "Betaline", "Omega", "Psi"]);
    }
  });

  test("after the read was stored, and the person had taken the join back", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    const history = new Y.UndoManager(scene.device.doc.getXmlFragment(field), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
    joinUp(scene.device, 2);
    history.undo();
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(relaunch(scene, scene.origin, [readOf(scene)]))).toEqual(["Title", "Beta", "Omega"]);
  });

  test("and the page downloaded again, the person having moved a part of the line on: that stays there, and the rest is put back", () => {
    const scene = page("Title", "Alpha", "Beta line", "Omega");
    joinUp(scene.device, 2);
    expect(apply(scene.device.model, { type: "splitBlock", block: ref(scene.device, 1), offset: 9 })).toMatchObject({ ok: true });
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server)))).toEqual(["Title", " line", "Beta", "Omega"]);
  });

  test("after the read was stored, and the person had joined the line further up", () => {
    const scene = page("Top", "Title", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 3);
    joinUp(scene.device, 2);
    cut(scene.web, 2);
    send(scene.web, scene.server);
    expect(finish(relaunch(scene, scene.origin, [readOf(scene)]))).toEqual(finish(scene));
    expect(shown(scene.server)).toEqual(["Top", "TitleAlphaBeta", "Omega"]);
  });

  describe.each(kinds)("after the line was put back (%s)", (_, second, text) => {
    function again(newer: boolean) {
      const scene = crossed(["Title", "Alpha", second, "Omega", "Psi"], 2);
      const read = readOf(scene);
      pull(scene.device, scene.server);
      const next = newer ? relaunch(scene, Y.encodeStateAsUpdate(scene.server)) : relaunch(scene, scene.origin, [read]);
      expect(shown(next.device.doc)).toEqual(["Title", text, "Omega", "Psi"]);
      return next;
    }
    test("it is not put back twice", () => {
      for (const newer of [false, true]) expect(finish(again(newer))).toEqual(["Title", text, "Omega", "Psi"]);
    });
    test("the browser then moves the line: it shows once, where the browser put it", () => {
      for (const newer of [false, true]) {
        const scene = again(newer);
        scene.web.transact(() => {
          cut(scene.web, 1);
          scene.web.getXmlFragment(field).insert(2, [build(second)]);
        });
        send(scene.web, scene.server);
        expect({ newer, shown: finish(scene) }).toEqual({ newer, shown: ["Title", "Omega", text, "Psi"] });
      }
    });
    test("the browser then deletes the line: it goes", () => {
      const scene = again(false);
      cut(scene.web, 1);
      send(scene.web, scene.server);
      expect(finish(scene)).toEqual(["Title", "Omega", "Psi"]);
    });
  });
});

describe("the iPad is closed after a line was put back, and more had happened", () => {
  const readOf = ({ server, origin }: Scene) => Y.encodeStateAsUpdate(server, Y.encodeStateVectorFromUpdate(origin));
  /** The page as the browser sees it now is saved, and the iPad reads it. */
  function readAgain(scene: Scene) {
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
  }

  test("a line joined twice is not put back again", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 2);
    joinUp(scene.device, 1);
    cut(scene.web, 0);
    readAgain(scene);
    expect(shown(scene.device.doc)).toEqual(["Alpha", "Beta", "Omega"]);
    expect(finish(relaunch(scene, scene.origin, [readOf(scene)]))).toEqual(["Alpha", "Beta", "Omega"]);
  });

  test("nor is one whose Enter was sent and undone", () => {
    const scene = page("Title", line("Alpha", { node: "hardBreak" }, "Beta"), "Omega");
    const history = new Y.UndoManager(scene.device.doc.getXmlFragment(field), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
    expect(apply(scene.device.model, { type: "splitBlock", block: ref(scene.device, 1), offset: 5 })).toMatchObject({ ok: true });
    send(scene.device.doc, scene.server);
    send(scene.server, scene.web);
    pull(scene.device, scene.server);
    history.undo();
    expect(shown(scene.device.doc)).toEqual(["Title", "Alpha@Beta", "Omega"]);
    cut(scene.web, 1);
    readAgain(scene);
    expect(shown(scene.device.doc)).toEqual(["Title", "@Beta", "Omega"]);
    cut(scene.web, 0);
    readAgain(scene);
    expect(finish(relaunch(scene, scene.origin, [readOf(scene)]))).toEqual(["@Beta", "Omega"]);
  });

  test("what the browser had typed into it goes where the browser then moves it", () => {
    const scene = crossed(["Title", "Alpha", "Beta", "Omega"], 2);
    // Read before the browser deletes the line above, so that the typing follows into the joined line first.
    typeAt(scene.web, 1, 4, " typed");
    readAgain(scene);
    const next = relaunch(scene, scene.origin, [readOf(scene)]);
    expect(shown(next.device.doc)).toEqual(["Title", "Beta typed", "Omega"]);
    move(next.web, 1, 2, "Beta typed");
    send(next.web, next.server);
    expect(finish(next)).toEqual(["Title", "Omega", "Beta typed"]);
  });

  test("the same in a line joined and shown still", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 2);
    typeAt(scene.web, 2, 4, " typed");
    readAgain(scene);
    expect(shown(scene.device.doc)).toEqual(["Title", "AlphaBeta typed", "Omega"]);
    const next = relaunch(scene, scene.origin, [readOf(scene)]);
    move(next.web, 2, 3, "Beta typed");
    send(next.web, next.server);
    expect(finish(next)).toEqual(["Title", "Alpha", "Omega", "Beta typed"]);
  });

  describe.each(kinds)("and the page is downloaded again (%s)", (_, second, text) => {
    /** The line put back, then what the browser does to it, unread, and the page downloaded again. */
    function after(act: (web: Y.Doc) => void) {
      const scene = crossed(["Title", "Alpha", second, "Omega", "Psi"], 2);
      pull(scene.device, scene.server);
      act(scene.web);
      send(scene.web, scene.server);
      return finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server)));
    }
    test("the browser had moved the line, or made it a heading: it shows once", () => {
      const again = (at: number, name?: string) => (web: Y.Doc) =>
        web.transact(() => {
          cut(web, 1);
          web.getXmlFragment(field).insert(at, [build({ ...second, name })]);
        });
      expect(after(again(2))).toEqual(["Title", "Omega", text, "Psi"]);
      expect(after(again(1, "heading"))).toEqual(["Title", `heading(${text})`, "Omega", "Psi"]);
    });
    test("the browser had deleted the line: it goes", () => {
      expect(after((web) => cut(web, 1))).toEqual(["Title", "Omega", "Psi"]);
    });
    test("the browser had changed another line: it stays", () => {
      expect(after((web) => cut(web, 2))).toEqual(["Title", text, "Psi"]);
    });
  });

  test("and the page is downloaded again: part of the line the browser had deleted goes", () => {
    const scene = crossed(["Title", "Alpha", "Beta gamma", "Omega"], 2);
    pull(scene.device, scene.server);
    (node(scene.web, 1).get(0) as Y.XmlText).delete(4, 6);
    send(scene.web, scene.server);
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server)))).toEqual(["Title", "Beta", "Omega"]);
  });

  test("and the page is downloaded again: a line the browser had typed into and then deleted goes", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 2);
    typeAt(scene.web, 2, 0, "one ");
    cut(scene.web, 1);
    readAgain(scene);
    expect(shown(scene.device.doc)).toEqual(["Title", "one Beta", "Omega"]);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server)))).toEqual(["Title", "Omega"]);
  });

  test("and the page is downloaded again: a line stays whole where nothing tells which of its text was deleted", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 2);
    cut(scene.web, 1);
    readAgain(scene);
    write(scene.device, 1, 4, 4, " mine");
    cut(scene.web, 1);
    send(scene.web, scene.server);
    const rows = [scene.device.written[0]!, Y.mergeUpdates(scene.device.written.slice(1))];
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], rows))).toEqual(["Title", "Beta mine", "Omega"]);
  });

  test("and the page is downloaded again: one of two lines the browser had moved shows there, the other one stays", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 2);
    joinUp(scene.device, 1);
    cut(scene.web, 0);
    readAgain(scene);
    move(scene.web, 0, 2, "Alpha");
    send(scene.web, scene.server);
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server)))).toEqual(["Beta", "Omega", "Alpha"]);
  });
});

describe("the person deletes the line that was put back, and the iPad is closed before it sends", () => {
  /** The person deletes the line put back, then types elsewhere; the rows are stored one by one, or as one. */
  function deleted(delete_: (device: Device) => void, merge: boolean) {
    const scene = crossed(["Title", "Alpha", "Beta line", "Omega"], 2);
    pull(scene.device, scene.server);
    expect(shown(scene.device.doc)).toEqual(["Title", "Beta line", "Omega"]);
    delete_(scene.device);
    write(scene.device, shown(scene.device.doc).length - 1, 0, 0, "x");
    const { written } = scene.device;
    return finish(relaunch(scene, scene.origin, [Y.encodeStateAsUpdate(scene.server)], merge ? [Y.mergeUpdates(written)] : written));
  }
  test.each([false, true])("it stays deleted (rows stored as one: %s)", (merge) => {
    const remove = (device: Device) => expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    expect(deleted(remove, merge)).toEqual(["Title", "xOmega"]);
    expect(deleted((device) => write(device, 1, 0, 9, ""), merge)).toEqual(["Title", "", "xOmega"]);
    const letters = (device: Device) => {
      for (let end = 9; end; end--) write(device, 1, end - 1, end, "");
      remove(device);
    };
    expect(deleted(letters, merge)).toEqual(["Title", "xOmega"]);
    const joined = (device: Device) => {
      joinUp(device, 1);
      write(device, 0, 5, 14, "");
    };
    expect(deleted(joined, merge)).toEqual(["Title", "xOmega"]);
  });
  test("what is left of it stays", () => {
    expect(deleted((device) => write(device, 1, 4, 9, ""), true)).toEqual(["Title", "Beta", "xOmega"]);
  });
});

describe("the join and the line put back are stored as one row: the page was downloaded in between", () => {
  /** The lines joined into "Alpha" in turn, which the browser deletes; the iPad reads, and its rows become one. */
  function merged(...lines: (string | Line)[]) {
    const scene = page("Title", "Alpha", ...lines, "Omega", "Psi");
    for (let k = 0; k < lines.length; k++) joinUp(scene.device, 2);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    return { scene, before: Y.encodeStateAsUpdate(scene.server), rows: [Y.mergeUpdates(scene.device.written)] };
  }
  /** The browser writes something and removes it again: it reaches the iPad as a gap, which could be a copy of anything. */
  const writeAndRemove = (web: Y.Doc) => {
    web.getXmlFragment(field).insert(0, [build(line("written and removed"))]);
    cut(web, 0);
  };

  describe.each(kinds)("%s", (_, second, text) => {
    test("it shows once", () => {
      const { scene, before, rows } = merged(second);
      expect(finish(relaunch(scene, before, [], rows))).toEqual(["Title", text, "Omega", "Psi"]);
    });
    test("the browser then deletes the line: it goes, and leaves no empty one", () => {
      const { scene, before, rows } = merged(second);
      const next = relaunch(scene, before, [], rows);
      writeAndRemove(next.web);
      cut(next.web, 1);
      send(next.web, next.server);
      expect(finish(next)).toEqual(["Title", "Omega", "Psi"]);
    });
    test("and the page is downloaded once more, the browser having made it a heading, or deleted it", () => {
      for (const heading of [true, false]) {
        const { scene, rows } = merged(second);
        scene.web.transact(() => {
          cut(scene.web, 1);
          if (heading) scene.web.getXmlFragment(field).insert(1, [build({ ...second, name: "heading" })]);
        });
        send(scene.web, scene.server);
        const expected = ["Title", ...(heading ? [`heading(${text})`] : []), "Omega", "Psi"];
        expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], rows))).toEqual(expected);
      }
    });
  });

  test("two lines, both of which the browser moved: each shows once, where the browser put it", () => {
    const { scene, rows } = merged("Beta", "Gamma");
    expect(shown(scene.device.doc)).toEqual(["Title", "Beta", "Gamma", "Omega", "Psi"]);
    move(scene.web, 1, 4, "Beta");
    move(scene.web, 1, 4, "Gamma");
    send(scene.web, scene.server);
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], rows))).toEqual(["Title", "Omega", "Psi", "Beta", "Gamma"]);
  });

  test("a list item the browser then deletes: no empty one is left", () => {
    const items = ["one", "two"].map((item): Line => ({ name: "listItem", children: [line(item)] }));
    const scene = page("Title", { name: "bulletList", children: items }, "Omega");
    apply(scene.device.model, { type: "backspaceAtBlockStart", block: inner(scene.device, 1, 1, 0) });
    apply(scene.device.model, { type: "backspaceAtBlockStart", block: ref(scene.device, 2) });
    node(scene.web, 1).delete(0, 1);
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    const next = relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], [Y.mergeUpdates(scene.device.written)]);
    expect(shown(next.device.doc)).toEqual(["Title", "bulletList(listItem(two))", "Omega"]);
    node(next.web, 1).delete(0, 1);
    send(next.web, next.server);
    expect(finish(next)).toEqual(["Title", "bulletList()", "Omega"]);
  });

  describe.each([
    ["Beta", "Gamma"],
    ["Same", "Same"],
  ])("a line whose join was sent earlier, in one row with the join of another one (%s, %s)", (first, second) => {
    /** The first line is put back; its join reaches the server, what puts it back does not. The second one is joined too, into a line the browser deletes. */
    function scene() {
      const made = page("Title", "Alpha", first, "Middle", second, "Omega");
      joinUp(made.device, 2);
      cut(made.web, 1);
      send(made.web, made.server);
      pull(made.device, made.server);
      Y.applyUpdate(made.server, made.device.written.shift()!);
      expect(shown(made.server)).toEqual(["Title", "Middle", second, "Omega"]);
      joinUp(made.device, 3);
      expect(shown(made.device.doc)).toEqual(["Title", first, `Middle${second}`, "Omega"]);
      send(made.server, made.web);
      cut(made.web, 1);
      send(made.web, made.server);
      return made;
    }
    const again = (made: Scene) => finish(relaunch(made, Y.encodeStateAsUpdate(made.server), [], [Y.mergeUpdates(made.device.written)]));

    test("it stays", () => {
      // LIMIT: of two lines with the same text, the one put back is taken for the other one's copy, and one shows.
      expect(again(scene())).toEqual(first === second ? ["Title", "Same", "Omega"] : ["Title", first, second, "Omega"]);
    });
    test("both show where the other one is put back in that row as well", () => {
      const made = scene();
      pull(made.device, made.server);
      expect(again(made)).toEqual(["Title", first, second, "Omega"]);
    });
    test("it stays where the browser deletes the other one, which goes", () => {
      const made = scene();
      pull(made.device, made.server);
      expect(shown(made.device.doc)).toEqual(["Title", first, second, "Omega"]);
      cut(made.web, 1);
      send(made.web, made.server);
      expect(again(made)).toEqual(["Title", first, "Omega"]);
    });
  });

  test("what the person had typed into the line before they joined it is never cut, also after an Enter in it: it stays", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    write(scene.device, 2, 4, 4, " typed");
    joinUp(scene.device, 2);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    const joined = scene.device.written.splice(0, 2);
    expect(apply(scene.device.model, { type: "splitBlock", block: ref(scene.device, 1), offset: 2 })).toMatchObject({ ok: true });
    expect(shown(scene.device.doc)).toEqual(["Title", "Be", "ta typed", "Omega"]);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    const rows = [Y.mergeUpdates(joined), Y.mergeUpdates(scene.device.written)];
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], rows))).toEqual(["Title", "Be", "ta typed", "Omega"]);
  });

  /** The iPad built on a new download of the page, all its rows stored as one. */
  const downloaded = (scene: Scene) => finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], [Y.mergeUpdates(scene.device.written)]));

  test("what the person typed stays, though it says what the joined line said: a new line, or in place of another one", () => {
    for (const over of [false, true]) {
      const scene = page("Title", "Alpha", "Beta", "Omega");
      joinUp(scene.device, 2);
      if (over) {
        write(scene.device, 2, 5, 5, "Beta");
        write(scene.device, 2, 0, 5, "");
      } else {
        expect(apply(scene.device.model, { type: "splitBlock", block: ref(scene.device, 0), offset: 5 })).toMatchObject({ ok: true });
        write(scene.device, 1, 0, 0, "Beta");
      }
      move(scene.web, 2, 0, "Beta");
      cut(scene.web, 2);
      send(scene.web, scene.server);
      expect(downloaded(scene)).toEqual(over ? ["Beta", "Title", "Beta"] : ["Beta", "Title", "Beta", "Omega"]);
    }
  });

  test.each(["typed", "A line"])("what the person typed at the end of a line (%s) stays, where Enter and a join then moved both parts", (typed) => {
    for (const deleted of [false, true]) {
      const scene = page("Title", "Top", "A line", "Omega");
      write(scene.device, 2, 6, 6, typed);
      expect(apply(scene.device.model, { type: "splitBlock", block: ref(scene.device, 2), offset: 6 })).toMatchObject({ ok: true });
      joinUp(scene.device, 2);
      expect(shown(scene.device.doc)).toEqual(["Title", "TopA line", typed, "Omega"]);
      scene.web.transact(() => {
        cut(scene.web, 2);
        scene.web.getXmlFragment(field).insert(2, [build({ name: "heading", children: ["A line"] })]);
      });
      if (deleted) cut(scene.web, 1);
      send(scene.web, scene.server);
      expect(downloaded(scene)).toEqual(["Title", ...(deleted ? [] : ["TopA line"]), "heading(A line)", typed, "Omega"]);
    }
  });

  test("a line the person typed in before they joined it, which the browser deletes once it is put back: it stays whole, or goes whole in a row like this", () => {
    for (const others of [["Gamma"], ["Hush"], []]) {
      const scene = page("Title", "Beta", ...others, "Omega");
      write(scene.device, 1, 0, 0, "typed ");
      for (const _ of others) joinUp(scene.device, 2);
      joinUp(scene.device, 1);
      for (const _ of others) cut(scene.web, 2);
      cut(scene.web, 0);
      send(scene.web, scene.server);
      pull(scene.device, scene.server);
      expect(shown(scene.device.doc)).toEqual(["typed Beta", "Omega"]);
      cut(scene.web, 0);
      send(scene.web, scene.server);
      const [server, web] = [replica(Y.encodeStateAsUpdate(scene.server)), replica(Y.encodeStateAsUpdate(scene.server))];
      expect(finish(relaunch({ ...scene, server, web }, Y.encodeStateAsUpdate(server)))).toEqual(["typed Beta", "Omega"]);
      // LIMIT: nothing tells the person's text from a copy the row made of the line on the way, so it goes with the line, as without the rule.
      expect(downloaded(scene)).toEqual(["Omega"]);
    }
  });

  test("what the person typed into a line before they joined it stays where the browser deletes it only after the page was downloaded", () => {
    const scene = page("Title", "Alpha", "Beta", "Gamma", "Omega");
    write(scene.device, 2, 4, 4, " typed");
    joinUp(scene.device, 2);
    joinUp(scene.device, 2);
    cut(scene.web, 3);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    const next = relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], [Y.mergeUpdates(scene.device.written)]);
    expect(shown(next.device.doc)).toEqual(["Title", "Beta typed", "Omega"]);
    cut(next.web, 1);
    send(next.web, next.server);
    expect(finish(next)).toEqual(["Title", " typed", "Omega"]);
  });

  test("a word typed into the line the browser deletes, and typed again as a new line: that one stays, whatever the browser does to the line above it", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega", "Psi");
    joinUp(scene.device, 2);
    write(scene.device, 1, 0, 0, "typed");
    expect(apply(scene.device.model, { type: "splitBlock", block: ref(scene.device, 2), offset: 5 })).toMatchObject({ ok: true });
    write(scene.device, 3, 0, 0, "typed");
    expect(shown(scene.device.doc)).toEqual(["Title", "typedAlphaBeta", "Omega", "typed", "Psi"]);
    for (const _ of ["Alpha", "Beta", "Omega"]) cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(downloaded(scene)).toEqual(["Title", "typed", "Psi"]);
  });

  test("what the person typed into the line put back stays, though it says what they had deleted of it", () => {
    const { scene } = merged("Beta gamma");
    write(scene.device, 1, 0, 5, "");
    write(scene.device, 2, 0, 0, "x");
    write(scene.device, 1, 5, 5, "Beta");
    move(scene.web, 1, 2, "Beta gamma");
    send(scene.web, scene.server);
    expect(downloaded(scene)).toEqual(["Title", "gammaBeta", "xOmega", "Beta gamma", "Psi"]);
  });

  test.each(["Omega", "Gone", "Bravo beta", "Better"])(
    "a line the person deleted in that row (%s) does not come back, nor a letter of it that the joined line has too",
    (other) => {
      for (const moved of [false, true]) {
        for (const read of [false, true]) {
          const scene = page("Title", "Alpha", "Beta", "Middle", other, "Psi");
          joinUp(scene.device, 2);
          apply(scene.device.model, { type: "deleteBlock", block: ref(scene.device, 3) });
          cut(scene.web, 1);
          send(scene.web, scene.server);
          if (read) pull(scene.device, scene.server);
          if (moved) move(scene.web, 1, 0, "Beta");
          send(scene.web, scene.server);
          expect(downloaded(scene)).toEqual(moved ? ["Beta", "Title", "Middle", "Psi"] : ["Title", "Beta", "Middle", "Psi"]);
        }
      }
    },
  );

  test.each([
    ["the start of another one", "Beta two", ["Beta"]],
    ["more than another one", "Beta", ["Beta two"]],
    ["letters of another one, with all of them in two lines", "Beta", ["Better", "a"]],
    ["what another one holds", line("Meet ", mention, " at five"), [line(mention)]],
  ] as [string, string | Line, (string | Line)[]][])("nor does one that is %s", (_, joined, others) => {
    const scene = page("Title", "Alpha", joined, "Middle", ...others, "Psi");
    joinUp(scene.device, 2);
    for (const _other of others) apply(scene.device.model, { type: "deleteBlock", block: ref(scene.device, 3) });
    expect(shown(scene.device.doc)).toHaveLength(4);
    scene.web.transact(() => {
      cut(scene.web, 1, 2);
      scene.web.getXmlFragment(field).insert(0, [build(asLine(joined))]);
    });
    send(scene.web, scene.server);
    const moved = shown(scene.server)[0]!;
    expect(downloaded(scene)).toEqual([moved, "Title", "Middle", "Psi"]);
  });

  test("nor does it come back where it says more than a line joined up twice, which the browser moved", () => {
    const scene = page("Title", "One", "Alpha", "Beta", "Middle", "Beta two", "Psi");
    joinUp(scene.device, 3);
    joinUp(scene.device, 2);
    apply(scene.device.model, { type: "deleteBlock", block: ref(scene.device, 3) });
    move(scene.web, 3, 0, "Beta");
    cut(scene.web, 2);
    send(scene.web, scene.server);
    expect(downloaded(scene)).toEqual(["Beta", "Title", "Alpha", "Middle", "Psi"]);
  });

  test("nor letters of it, where the browser deletes the line joined into only after the iPad was opened again", () => {
    const scene = page("Title", "Alpha", "Task one", "Middle", "Task two", "Psi");
    joinUp(scene.device, 2);
    apply(scene.device.model, { type: "deleteBlock", block: ref(scene.device, 3) });
    move(scene.web, 2, 0, "Task one");
    send(scene.web, scene.server);
    const next = relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], [Y.mergeUpdates(scene.device.written)]);
    cut(next.web, 2);
    send(next.web, next.server);
    expect(finish(next)).toEqual(["Task one", "Title", "Middle", "Psi"]);
  });

  test("a line shows though what the person typed elsewhere has letters in common with it", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 2);
    write(scene.device, 2, 5, 5, " beat");
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(downloaded(scene)).toEqual(["Title", "Beta", "Omega beat"]);
  });

  test("a heading with only a mention", () => {
    const { scene, rows } = merged({ name: "heading", attributes: { level: 2 }, children: [mention] });
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], rows))).toEqual(["Title", "heading(@)", "Omega", "Psi"]);
    const again = page("Title", "Alpha", { name: "heading", attributes: { level: 2 }, children: [mention] }, "Omega");
    joinUp(again.device, 2);
    cut(again.web, 1);
    send(again.web, again.server);
    expect(downloaded(again)).toEqual(["Title", "heading(@)", "Omega"]);
  });

  test("a line the person typed in, then joined: it shows as the server shows it", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    write(scene.device, 2, 0, 0, "typed ");
    joinUp(scene.device, 2);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(downloaded(scene)).toEqual(["Title", "Beta", "Omega"]);
  });

  test("a line the person typed in and deleted a part of that again, then joined: it shows as the server shows it", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    write(scene.device, 2, 4, 4, " and more");
    write(scene.device, 2, 8, 13, "");
    joinUp(scene.device, 2);
    expect(shown(scene.device.doc)).toEqual(["Title", "AlphaBeta and", "Omega"]);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(downloaded(scene)).toEqual(["Title", "Beta", "Omega"]);
  });

  test("a line joined up twice, the browser having moved the one between: it shows, and that one where it was moved", () => {
    const scene = page("Title", "One", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 3);
    joinUp(scene.device, 2);
    expect(shown(scene.device.doc)).toEqual(["Title", "OneAlphaBeta", "Omega"]);
    move(scene.web, 2, 0, "Alpha");
    cut(scene.web, 2);
    send(scene.web, scene.server);
    expect(downloaded(scene)).toEqual(["Alpha", "Title", "Beta", "Omega"]);
  });

  test("two lines joined up one after the other, the browser having moved the first: the second one shows", () => {
    const scene = page("Title", "One", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 2);
    joinUp(scene.device, 2);
    move(scene.web, 2, 0, "Alpha");
    cut(scene.web, 2);
    send(scene.web, scene.server);
    expect(downloaded(scene)).toEqual(["Alpha", "Title", "Beta", "Omega"]);
  });

  test("the first letter two lines share is not put back as a line, where Enter took them apart again", () => {
    // The join keeps the line with the mention, and Enter keeps the "B" the two have in common.
    const scene = page("Bravo", line("Beta", mention, "two"), "Omega");
    joinUp(scene.device, 1);
    expect(apply(scene.device.model, { type: "splitBlock", block: ref(scene.device, 0), offset: 5 })).toMatchObject({ ok: true });
    expect(shown(scene.device.doc)).toEqual(["Bravo", "Beta@two", "Omega"]);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server)))).toEqual(["Bravo", "Omega"]);
  });

  test("a line joined up twice, with and without the lines put back", () => {
    for (const read of [false, true]) {
      const scene = page("Title", "One", "Alpha", "Beta", "Omega");
      joinUp(scene.device, 3);
      joinUp(scene.device, 2);
      cut(scene.web, 1);
      send(scene.web, scene.server);
      if (read) pull(scene.device, scene.server);
      expect(downloaded(scene)).toEqual(["Title", "Alpha", "Beta", "Omega"]);
    }
  });

  test("a line the person deleted a part of, once put back: the rest shows, or the line where the browser moved it", () => {
    for (const [from, to, left] of [
      [0, 5, "gamma"],
      [4, 10, "Beta"],
      [2, 7, "Bemma"],
    ] as const) {
      for (const moved of [false, true]) {
        const { scene } = merged("Beta gamma");
        write(scene.device, 1, from, to, "");
        expect(shown(scene.device.doc)).toEqual(["Title", left, "Omega", "Psi"]);
        if (moved) move(scene.web, 1, 2, "Beta gamma");
        send(scene.web, scene.server);
        // LIMIT: nothing takes the deletion along to where the browser put the line. And with too little of it left in one
        // piece to know it by, the line is put back again.
        const expected = moved ? ["Omega", "Beta gamma"] : left === "Bemma" ? ["Beta gamma", left, "Omega"] : [left, "Omega"];
        expect(downloaded(scene)).toEqual(["Title", ...expected, "Psi"]);
      }
    }
  });

  test("a line the person split, once put back: each part shows once", () => {
    for (const offset of [2, 4]) {
      const { scene } = merged("Beta gamma");
      expect(apply(scene.device.model, { type: "splitBlock", block: ref(scene.device, 1), offset })).toMatchObject({ ok: true });
      expect(downloaded(scene)).toEqual(["Title", "Beta gamma".slice(0, offset), "Beta gamma".slice(offset), "Omega", "Psi"]);
    }
  });

  test("a line the person emptied, once put back, stays empty, also where the page is downloaded once more", () => {
    const { scene } = merged("Beta");
    write(scene.device, 1, 0, 4, "");
    expect(downloaded(scene)).toEqual(["Title", "", "Omega", "Psi"]);
  });

  test("a line joined into one put back stays where the iPad cannot show what the browser did with it", () => {
    const scene = page("Title", "Alpha", "Beta", "Gamma", "Gone", "Omega");
    joinUp(scene.device, 2);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    joinUp(scene.device, 2);
    apply(scene.device.model, { type: "deleteBlock", block: ref(scene.device, 2) });
    expect(shown(scene.device.doc)).toEqual(["Title", "BetaGamma", "Omega"]);
    const next = relaunch(scene, scene.origin, [Y.encodeStateAsUpdate(scene.server)], [Y.mergeUpdates(scene.device.written)]);
    expect(shown(next.device.doc)).toEqual(["Title", "BetaGamma", "Omega"]);
    next.web.transact(() => {
      cut(next.web, 2);
      typeAt(next.web, 2, 4, "Gamma");
    });
    send(next.web, next.server);
    expect(finish(next)).toEqual(["Title", "BetaGamma", "Omega"]);
  });

  test("LIMIT: a part of the line the browser deleted comes back, where the page is downloaded once more", () => {
    const { scene, rows } = merged("Beta gamma");
    (node(scene.web, 1).get(0) as Y.XmlText).delete(4, 6);
    send(scene.web, scene.server);
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], rows))).toEqual(["Title", "Beta gamma", "Omega", "Psi"]);
  });

  test("a centered heading, downloaded once more after the browser moved it: it shows once", () => {
    const heading: Line = { name: "heading", attributes: { level: 2, textAlign: "center" }, children: ["Beta"] };
    const { scene, rows } = merged(heading);
    scene.web.transact(() => {
      cut(scene.web, 1);
      scene.web.getXmlFragment(field).insert(2, [build(heading)]);
    });
    send(scene.web, scene.server);
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], rows))).toEqual(["Title", "Omega", "heading(Beta)", "Psi"]);
  });
});

describe("the browser writes where the iPad deleted, while a line is put back", () => {
  test("into the joined line, and deletes the line above, which has 130,000 letters: the joined line is there whole", () => {
    const scene = page("a".repeat(130_000), "Beta line", "Gamma line", "Omega");
    joinUp(scene.device, 1);
    joinInWeb(scene.web, 2, "Gamma line");
    cut(scene.web, 0);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["Beta lineGamma line", "Omega"]);
  });

  test("into the text of a line the iPad had typed and undone: that text stays, and the repair does the rest", () => {
    // The undo step took back typing in an empty line, which the server has, and a word deleted in another line.
    for (const later of [false, true]) {
      const scene = page("Title", { children: [] }, "Alpha beta", "Omega", "Psi", "Rho", "End");
      const { device, server, web } = scene;
      const history = new Y.UndoManager(device.doc.getXmlFragment(field), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 60_000 });
      write(device, 1, 0, 0, "draft");
      device.written.forEach((row) => device.tracker.acknowledged(row));
      send(device.doc, server);
      send(server, web);
      pull(device, server);
      const held = Y.encodeStateAsUpdate(server);
      device.written.length = 0;
      write(device, 2, 5, 10, "");
      history.undo();
      expect(shown(device.doc)).toEqual(["Title", "", "Alpha beta", "Omega", "Psi", "Rho", "End"]);
      joinUp(device, 5);
      typeAt(web, 1, 5, " by Anna");
      cut(web, 4);
      send(web, server);
      const next = later ? relaunch(scene, held, [Y.encodeStateAsUpdate(server)]) : scene;
      expect(finish(next)).toEqual(["Title", " by Anna", "Alpha beta", "Omega", "Rho", "End"]);
    }
  });

  /** "Beta" put back after a join, "Gone" deleted by the person, unsent. */
  function scene() {
    const made = page("Title", "Alpha", "Beta and more", "Gone", "Omega");
    joinUp(made.device, 2);
    apply(made.device.model, { type: "deleteBlock", block: ref(made.device, 2) });
    cut(made.web, 1);
    send(made.web, made.server);
    pull(made.device, made.server);
    expect(shown(made.device.doc)).toEqual(["Title", "Beta and more", "Omega"]);
    return made;
  }

  test("a letter in common is no reason to keep the line where the browser made it a heading", () => {
    const made = scene();
    typeAt(made.web, 2, 4, " again");
    made.web.transact(() => {
      cut(made.web, 1);
      made.web.getXmlFragment(field).insert(1, [build({ name: "heading", children: ["Beta and more"] })]);
    });
    send(made.web, made.server);
    pull(made.device, made.server);
    expect(shown(made.device.doc)).toEqual(["Title", "heading(Beta and more)", "Omega"]);
  });

  test("LIMIT: but it is one where a line joined into the one put back says so, as without the rule: both show twice", () => {
    const made = page("Title", "Alpha", "Beta and more", "Gamma", "Gone", "Omega");
    joinUp(made.device, 2);
    apply(made.device.model, { type: "deleteBlock", block: ref(made.device, 3) });
    cut(made.web, 1);
    send(made.web, made.server);
    pull(made.device, made.server);
    joinUp(made.device, 2);
    expect(shown(made.device.doc)).toEqual(["Title", "Beta and moreGamma", "Omega"]);
    typeAt(made.web, 3, 4, " again");
    made.web.transact(() => {
      cut(made.web, 1, 2);
      made.web.getXmlFragment(field).insert(
        1,
        ["Beta and more", "Gamma"].map((text) => build({ name: "heading", children: [text] })),
      );
    });
    send(made.web, made.server);
    pull(made.device, made.server);
    expect(shown(made.device.doc)).toEqual(["Title", "heading(Beta and more)", "heading(Gamma)", "Beta and moreGamma", "Omega"]);
  });

  test.each(["Beta and more", "Be"])("but where the browser moved the line there, which the iPad cannot show, it stays (%s)", (text) => {
    const made = page("Title", "Alpha", text, "Gone", "Omega");
    joinUp(made.device, 2);
    apply(made.device.model, { type: "deleteBlock", block: ref(made.device, 2) });
    cut(made.web, 1);
    send(made.web, made.server);
    pull(made.device, made.server);
    made.web.transact(() => {
      cut(made.web, 1);
      typeAt(made.web, 1, 4, text);
    });
    send(made.web, made.server);
    pull(made.device, made.server);
    expect(shown(made.device.doc)).toEqual(["Title", text, "Omega"]);
  });
});

describe("the join reached the server, the line put back did not, and the iPad is closed", () => {
  /** "Beta" and "Gamma" joined into "Alpha", which the browser deletes; both put back. */
  function both() {
    const scene = page("Title", "Alpha", "Beta", "Gamma", "Omega");
    joinUp(scene.device, 2);
    joinUp(scene.device, 2);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    expect(shown(scene.device.doc)).toEqual(["Title", "Beta", "Gamma", "Omega"]);
    expect(scene.device.written).toHaveLength(3);
    return scene;
  }

  test("what the browser had typed into the line stays", () => {
    const scene = crossed(["Title", "Alpha", "Beta", "Omega"], 2);
    pull(scene.device, scene.server);
    typeAt(scene.web, 1, 4, " typed");
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    expect(shown(scene.device.doc)).toEqual(["Title", "Beta typed", "Omega"]);
    const before = Y.encodeStateAsUpdate(scene.server);
    Y.applyUpdate(scene.server, scene.device.written[0]!);
    expect(finish(relaunch(scene, before, [], undefined, 1))).toEqual(["Title", "Beta typed", "Omega"]);
  });

  test("a line with only a mention stays", () => {
    const scene = crossed(["Title", "Alpha", line(mention), "Omega"], 2);
    pull(scene.device, scene.server);
    Y.applyUpdate(scene.server, scene.device.written[0]!);
    const read = Y.encodeStateAsUpdate(scene.server);
    for (const [body, reads] of [
      [scene.origin, [read]],
      [read, []],
    ] as const) {
      const server = replica(read);
      const web = replica(read);
      expect(finish(relaunch({ ...scene, server, web }, body, [...reads], undefined, 1))).toEqual(["Title", "@", "Omega"]);
    }
  });

  test("and of two lines joined into two that the browser deletes, it then deletes the other one, downloaded again: it stays", () => {
    const scene = page("Title", "Alpha", "Beta", "Middle", "Gamma", "Omega");
    joinUp(scene.device, 4);
    joinUp(scene.device, 2);
    cut(scene.web, 3);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    expect(shown(scene.device.doc)).toEqual(["Title", "Beta", "Gamma", "Omega"]);
    Y.applyUpdate(scene.server, scene.device.written[0]!);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(shown(scene.server)).toEqual(["Title", "Omega"]);
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], undefined, 1))).toContain("Gamma");
  });

  test("and of two lines the browser deletes one, downloaded again: the other one stays", () => {
    const scene = both();
    Y.applyUpdate(scene.server, scene.device.written[0]!);
    cut(scene.web, 2);
    send(scene.web, scene.server);
    expect(shown(scene.server)).toEqual(["Title", "Omega"]);
    // LIMIT: nothing tells which of the copies are of which line, so "Gamma" stays as well. The journal may still hold
    // the row of the join that was sent, or not.
    const { written } = scene.device;
    for (const [rows, sent] of [
      [written, 1],
      [written.slice(1), 0],
    ] as const) {
      const server = replica(Y.encodeStateAsUpdate(scene.server));
      const web = replica(Y.encodeStateAsUpdate(server));
      expect(finish(relaunch({ ...scene, server, web }, Y.encodeStateAsUpdate(server), [], [...rows], sent))).toEqual(["Title", "Beta", "Gamma", "Omega"]);
    }
  });
});

describe("the server took the iPad's rows, the reply was lost, and the iPad is closed after a later read", () => {
  /**
   * The browser changes the page around the join; the iPad reads that and repairs, and sends, unheard. A read stored
   * after it names what the join deleted among the server's deletions, and nothing stored says that the join did it.
   */
  function unheard(second: Line, change: (web: Y.Doc) => void) {
    const scene = page("Title", "Alpha", second, "Omega");
    const { server, web, device } = scene;
    const readNow = () => {
      const read = Y.encodeStateAsUpdate(server, Y.encodeStateVector(device.doc));
      pull(device, server);
      return read;
    };
    joinUp(device, 2);
    change(web);
    send(web, server);
    const reads = [readNow()];
    send(device.doc, server);
    send(server, web);
    const last = web.getXmlFragment(field).length - 1;
    typeAt(web, last, 5, " later");
    send(web, server);
    const rows = [...device.written];
    reads.push(readNow());
    expect(device.written).toEqual(rows);
    return { ...relaunch(scene, scene.origin, reads, rows), reads };
  }

  test.each(kinds.filter(([kind]) => kind !== "a mention alone"))("what the browser typed into the joined line stays (%s)", (_, second, text) => {
    const next = unheard(second, (web) => (node(web, 2).get(0) as Y.XmlText).insert(0, "typed "));
    const expected = ["Title", `Alphatyped ${text}`, "Omega later"];
    expect(shown(next.device.doc)).toEqual(expected);
    expect(finish(next)).toEqual(expected);
  });

  test.each(kinds)("the line put back stays (%s)", (_, second, text) => {
    const next = unheard(second, (web) => cut(web, 1));
    expect(shown(next.device.doc)).toEqual(["Title", text, "Omega later"]);
    expect(finish(next)).toEqual(["Title", text, "Omega later"]);
  });

  test("an older body stored after that read takes nothing away either, nor does the read after it", () => {
    const next = unheard(line("Beta"), (web) => typeAt(web, 2, 4, " typed"));
    const [body, known] = [replica(next.origin), replica(next.origin)];
    for (const read of next.reads) Y.applyUpdate(known, read);
    // What the app knows then: the body and the stored reads. Only the body is a state of one moment.
    expect(next.device.tracker.repair(Y.snapshot(known), Y.snapshot(body))).toBe(false);
    expect(finish(next)).toEqual(["Title", "AlphaBeta typed", "Omega later"]);
  });

  test("a body older than the line itself does not take the line put back away", () => {
    const scene = page("Title", "Alpha", "Omega");
    scene.web.getXmlFragment(field).insert(2, [build(line(mention))]);
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    joinUp(scene.device, 2);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    pull(scene.device, scene.server);
    expect(shown(scene.device.doc)).toEqual(["Title", "@", "Omega"]);
    expect(scene.device.tracker.repair(Y.snapshot(scene.server), Y.snapshot(replica(scene.origin)))).toBe(false);
    expect(finish(scene)).toEqual(["Title", "@", "Omega"]);
  });

  test("where the server did not take them and the browser moved the line, the line put back goes at the next read, not at the build", () => {
    const scene = crossed(["Title", "Alpha", "Beta", "Omega"], 2);
    pull(scene.device, scene.server);
    move(scene.web, 1, 0, "Beta");
    send(scene.web, scene.server);
    const next = relaunch(scene, scene.origin, [Y.encodeStateAsUpdate(scene.server)]);
    expect(shown(next.device.doc)).toEqual(["Beta", "Title", "Beta", "Omega"]);
    expect(finish(next)).toEqual(["Beta", "Title", "Omega"]);
  });
});

describe("only a line put back is taken for one after a relaunch: what the browser moved where nobody can see it stays", () => {
  /** "Beta" joined into "Alpha", unsent; "Gone" deleted on another device, which the browser has not read. */
  function scene() {
    const made = page("Title", "Alpha", "Beta", "Gone", "Omega");
    joinUp(made.device, 2);
    cut(made.server, 3);
    return made;
  }
  /** The browser moves "Beta" to where the server shows nothing. */
  const hide = ({ web, server }: Pick<Scene, "web" | "server">, text: string) => {
    web.transact(() => {
      cut(web, 2);
      typeAt(web, 2, 4, text);
    });
    send(web, server);
    expect(shown(server)).toEqual(["Title", "Alpha", "Omega"]);
  };

  test("a line joined before the iPad read of it", () => {
    const made = scene();
    hide(made, "Beta");
    expect(finish(relaunch(made, made.origin, [Y.encodeStateAsUpdate(made.server)]))).toEqual(["Title", "AlphaBeta", "Omega"]);
  });

  test("what the browser typed into a joined line, which followed the join", () => {
    const made = scene();
    typeAt(made.web, 2, 4, " typed");
    send(made.web, made.server);
    pull(made.device, made.server);
    expect(shown(made.device.doc)).toEqual(["Title", "AlphaBeta typed", "Omega"]);
    const next = relaunch(made, made.origin, [Y.encodeStateAsUpdate(made.server)]);
    hide(next, "Beta typed");
    expect(finish(next)).toEqual(["Title", "AlphaBeta typed", "Omega"]);
  });
});

test("of two lines that say the same, one put back whose join was sent, the browser deletes the other one: one stays", () => {
  const scene = page("Title", "Alpha", "Same", "Same", "Omega");
  joinUp(scene.device, 2);
  joinUp(scene.device, 2);
  cut(scene.web, 1);
  send(scene.web, scene.server);
  pull(scene.device, scene.server);
  expect(shown(scene.device.doc)).toEqual(["Title", "Same", "Same", "Omega"]);
  Y.applyUpdate(scene.server, scene.device.written[0]!);
  cut(scene.web, 2);
  send(scene.web, scene.server);
  const rows = [Y.mergeUpdates(scene.device.written.slice(1))];
  expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], rows))).toEqual(["Title", "Same", "Omega"]);
});

describe("a list item put back, and the iPad is killed", () => {
  test("the browser then deletes the item: no empty one is left", () => {
    // The empty list at the end is the one "three" was in: lifting "two" out of it gave "three" a list of its own.
    const items = ["one", "two", "three"].map((item): Line => ({ name: "listItem", children: [line(item)] }));
    const scene = page("Title", { name: "bulletList", children: items }, "Omega");
    apply(scene.device.model, { type: "backspaceAtBlockStart", block: inner(scene.device, 1, 1, 0) });
    apply(scene.device.model, { type: "backspaceAtBlockStart", block: ref(scene.device, 2) });
    expect(shown(scene.device.doc)[1]).toContain("onetwo");
    node(scene.web, 1).delete(0, 1);
    send(scene.web, scene.server);
    const read = Y.encodeStateAsUpdate(scene.server, Y.encodeStateVectorFromUpdate(scene.origin));
    pull(scene.device, scene.server);
    const next = relaunch(scene, scene.origin, [read]);
    expect(shown(next.device.doc)).toEqual(["Title", "bulletList(listItem(two))", "bulletList(listItem(three))", "Omega"]);
    node(next.web, 1).delete(0, 1);
    send(next.web, next.server);
    expect(finish(next)).toEqual(["Title", "bulletList()", "bulletList(listItem(three))", "Omega"]);
  });
});

describe("a line put back holds no copy of another one", () => {
  test("a line joined into it that the browser joined into it as well, downloaded again", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 2);
    joinUp(scene.device, 1);
    joinInWeb(scene.web, 2, "Beta");
    cut(scene.web, 0);
    send(scene.web, scene.server);
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server)))).toEqual(["AlphaBeta", "Omega"]);
  });

  test("one the browser made a heading, downloaded again", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 2);
    joinUp(scene.device, 1);
    scene.web.transact(() => {
      cut(scene.web, 2);
      scene.web.getXmlFragment(field).insert(2, [build({ ...line("Beta"), name: "heading" })]);
    });
    cut(scene.web, 0);
    send(scene.web, scene.server);
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server)))).toEqual(["Alpha", "heading(Beta)", "Omega"]);
  });

  test("but the person's own typing in it, downloaded again", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    apply(scene.device.model, {
      type: "replaceText",
      range: { from: { block: ref(scene.device, 2), offset: 4 }, to: { block: ref(scene.device, 2), offset: 4 } },
      text: " typed",
    });
    joinUp(scene.device, 2);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    expect(finish(relaunch(scene, Y.encodeStateAsUpdate(scene.server)))).toEqual(["Title", "Beta typed", "Omega"]);
  });
});

test("a copy kept because its text showed nowhere goes when a line put back shows that text", () => {
  const scene = page("Title", "Alpha", "Beta gamma", "Omega");
  // The iPad's Enter copies "gamma" into a line of its own; the browser joins the whole line into "Alpha".
  expect(apply(scene.device.model, { type: "splitBlock", block: ref(scene.device, 2), offset: 5 })).toMatchObject({ ok: true });
  joinUp(scene.device, 1);
  joinInWeb(scene.web, 2, "Beta gamma");
  cut(scene.web, 0);
  send(scene.web, scene.server);
  expect(finish(scene).filter(Boolean)).toEqual(["AlphaBeta gamma", "Omega"]);
});

describe("the browser moves another line into the one that was joined away, and deletes the line above", () => {
  const readOf = ({ server, origin }: Scene) => Y.encodeStateAsUpdate(server, Y.encodeStateVectorFromUpdate(origin));

  test("the line shows whole, not only what the browser moved into it", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    joinUp(scene.device, 1);
    joinInWeb(scene.web, 2, "Beta");
    cut(scene.web, 0);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["AlphaBeta", "Omega"]);
  });

  test("two such lines", () => {
    const scene = page("Title", "Alpha", "Beta", "Middle", "Gamma", "Delta", "Omega");
    joinUp(scene.device, 4);
    joinUp(scene.device, 1);
    joinInWeb(scene.web, 5, "Delta");
    joinInWeb(scene.web, 2, "Beta");
    cut(scene.web, 2);
    cut(scene.web, 0);
    send(scene.web, scene.server);
    expect(finish(scene)).toEqual(["AlphaBeta", "GammaDelta", "Omega"]);
  });

  test("where the iPad joined that other line too, it shows once, also after the iPad is killed", () => {
    for (const killed of [false, true]) {
      const scene = page("Title", "Alpha", "Beta", "Omega");
      joinUp(scene.device, 1);
      joinUp(scene.device, 1);
      joinInWeb(scene.web, 2, "Beta");
      cut(scene.web, 0);
      send(scene.web, scene.server);
      expect(finish(killed ? relaunch(scene, scene.origin, [readOf(scene)]) : scene)).toEqual(["AlphaBeta", "Omega"]);
    }
  });

  test("where that other line is the one the iPad's join kept, the text the join brought follows it, as before", () => {
    // The join keeps the line with the mention, and "Alpha" and "Title" went into it.
    const scene = page("Title", "Alpha", line(mention, " Beta"), "Omega");
    joinUp(scene.device, 1);
    joinUp(scene.device, 1);
    scene.web.transact(() => {
      node(scene.web, 1).insert(1, [new Y.XmlElement("userMention"), new Y.XmlText(" Beta")]);
      cut(scene.web, 2);
    });
    send(scene.web, scene.server);
    const text = finish(scene).join("|");
    for (const word of ["Title", "Alpha", "Beta", "Omega"]) expect({ text, times: text.split(word).length - 1 }).toEqual({ text, times: 1 });
  });
});

describe("two iPads joined the same lines, unsent", () => {
  test("the line shows once: the second one reads before it sends, and its line settles", () => {
    const scene = page("Title", "Alpha", "Beta", "Omega");
    const other = ipad(scene.origin);
    pull(other, scene.server);
    joinUp(scene.device, 2);
    joinUp(other, 2);
    cut(scene.web, 1);
    send(scene.web, scene.server);
    pull(other, scene.server);
    expect(finish(scene)).toEqual(["Title", "Beta", "Omega"]);
    expect(finish({ ...scene, device: other })).toEqual(["Title", "Beta", "Omega"]);
  });
});

test("Enter in a line, and its first part joined up, is no line put back: its second part stays where the browser moved the line into one that was gone", () => {
  for (const oneRow of [false, true]) {
    const scene = page("Title", "Alpha", "first part second part", "Omega", "Psi");
    expect(apply(scene.device.model, { type: "splitBlock", block: ref(scene.device, 2), offset: 11 })).toMatchObject({ ok: true });
    joinUp(scene.device, 2);
    // Another browser deleted "Omega"; this one, which has not read that, joins the line into it.
    cut(scene.server, 3);
    scene.web.transact(() => {
      typeAt(scene.web, 3, 0, "first part second part");
      cut(scene.web, 2);
    });
    send(scene.web, scene.server);
    const rows = oneRow ? [Y.mergeUpdates(scene.device.written)] : scene.device.written;
    expect(finish(relaunch(scene, scene.origin, [], rows))).toEqual(["Title", "Alphafirst part ", "second part", "Psi"]);
  }
});

test("the browser writes a line put back anew, and the person joins that one up, in one row with the repair: it stays, opened again", () => {
  for (const oneRow of [false, true]) {
    const scene = page("Title", "Alpha", "Gone", "Beta line", "Omega");
    const { device, web, server } = scene;
    joinUp(device, 3);
    cut(web, 2);
    send(web, server);
    pull(device, server);
    write(device, 1, 0, 0, "typed ");
    expect(shown(device.doc)).toEqual(["Title", "typed Alpha", "Beta line", "Omega"]);
    const before = device.written.length;
    for (const [at, line] of [
      [2, { name: "heading", attributes: { level: 1 }, children: ["Beta line"] }],
      [1, { children: ["Alpha"] }],
    ] as [number, Line][])
      web.transact(() => {
        cut(web, at);
        web.getXmlFragment(field).insert(at, [build(line)]);
      });
    send(web, server);
    pull(device, server);
    expect(shown(device.doc)).toEqual(["Title", "typed Alpha", "heading(Beta line)", "Omega"]);
    joinUp(device, 2);
    const after = device.written.slice(before);
    const rows = [...device.written.slice(0, before), ...(oneRow ? [Y.mergeUpdates(after)] : after)];
    expect(finish(relaunch(scene, scene.origin, [Y.encodeStateAsUpdate(server)], rows))).toEqual(["Title", "typed AlphaBeta line", "Omega"]);
  }
});

test("a line the person deleted a part of and then joined, in one row, opened again: it goes with the line the browser deletes", () => {
  for (const oneRow of [false, true]) {
    const scene = page("Title", "Alpha", "Beta line", "Omega");
    write(scene.device, 2, 0, 2, "");
    joinUp(scene.device, 2);
    expect(shown(scene.device.doc)).toEqual(["Title", "Alphata line", "Omega"]);
    const rows = oneRow ? [Y.mergeUpdates(scene.device.written)] : scene.device.written;
    const next = relaunch(scene, scene.origin, [], rows);
    cut(next.web, 2);
    send(next.web, next.server);
    expect({ oneRow, shown: finish(next) }).toEqual({ oneRow, shown: ["Title", "Alpha", "Omega"] });
  }
});

test("the repair says what it copied: each unit of the line, and none left out", () => {
  const scene = crossed(["Title", "Alpha", line("Meet ", mention, " at five"), "Omega", "Psi"], 2);
  const fragment = scene.device.doc.getXmlFragment(field);
  const told: unknown[] = [];
  scene.device.doc.on("afterTransaction", (transaction: Y.Transaction) => {
    if (transaction.origin === DOCUMENT_REPAIR_ORIGIN) told.push(writtenBy(fragment, transaction));
  });
  pull(scene.device, scene.server);
  const at = node(scene.device.doc, 1);
  const units = [...at.toArray()].flatMap((child) => (child instanceof Y.XmlText ? Array.from({ length: child.length }, () => "text") : ["mention"]));
  expect(units).toHaveLength(14);
  expect(told).toEqual([{ typed: [], gone: [], undone: false, copies: expect.any(Array) }]);
  const { copies } = told[0] as Written;
  expect(copies.map(({ len, source }) => [len, source.client])).toEqual([
    [6, 1],
    [8, 1],
  ]);
});

test("Enter before a mention, and what stands before it joined up, is no line put back either: the mention stays", () => {
  for (const oneRow of [false, true]) {
    const scene = page("Title", "Alpha", line("first part", mention), "Omega", "Psi");
    expect(apply(scene.device.model, { type: "splitBlock", block: ref(scene.device, 2), offset: 10 })).toMatchObject({ ok: true });
    joinUp(scene.device, 2);
    expect(shown(scene.device.doc)).toEqual(["Title", "Alphafirst part", "@", "Omega", "Psi"]);
    cut(scene.server, 3);
    scene.web.transact(() => {
      typeAt(scene.web, 3, 0, "first part");
      node(scene.web, 3).insert(1, [build({ name: "userMention", attributes: mention.attributes, children: [] })]);
      cut(scene.web, 2);
    });
    send(scene.web, scene.server);
    const rows = oneRow ? [Y.mergeUpdates(scene.device.written)] : scene.device.written;
    expect(finish(relaunch(scene, scene.origin, [], rows))).toEqual(["Title", "Alphafirst part", "@", "Psi"]);
  }
});

test("Enter in a line, taken back and pressed again, and the first part joined up, all stored as one row: no line put back either", () => {
  const scene = page("Title", "Alpha", "first part second part", "Omega", "Psi");
  const enter = () => expect(apply(scene.device.model, { type: "splitBlock", block: ref(scene.device, 2), offset: 11 })).toMatchObject({ ok: true });
  enter();
  joinUp(scene.device, 3);
  enter();
  joinUp(scene.device, 2);
  cut(scene.server, 3);
  scene.web.transact(() => {
    typeAt(scene.web, 3, 0, "first part second part");
    cut(scene.web, 2);
  });
  send(scene.web, scene.server);
  expect(finish(relaunch(scene, scene.origin, [], [Y.mergeUpdates(scene.device.written)]))).toEqual(["Title", "Alphafirst part ", "second part", "Psi"]);
});

describe("the row that holds a line put back holds what the person did with it as well", () => {
  /** The page is downloaded, the iPad puts the line back, the person goes on, and the iPad is killed: one row for each launch. */
  function putBack(...more: string[]) {
    const scene = crossed(["Zero", "Alpha", "Gone", "Beta line", ...more, "Omega"], 3);
    const joined = scene.device.written.splice(0);
    const next = relaunch(scene, Y.encodeStateAsUpdate(scene.server), [], joined);
    expect(shown(next.device.doc)).toEqual(["Zero", "Alpha", "Beta line", ...more, "Omega"]);
    const killed = () => relaunch(next, Y.encodeStateAsUpdate(next.server), [], [...joined, Y.mergeUpdates(next.device.written)]);
    return { ...next, killed };
  }

  test("joined into another line, which the browser deletes later: it shows again", () => {
    const scene = putBack();
    joinUp(scene.device, 2);
    const next = scene.killed();
    expect(shown(next.device.doc)).toEqual(["Zero", "AlphaBeta line", "Omega"]);
    cut(next.web, 1);
    send(next.web, next.server);
    expect(finish(next)).toEqual(["Zero", "Beta line", "Omega"]);
  });

  test("joined on into a line that the browser had deleted as well: it shows", () => {
    const scene = putBack();
    cut(scene.web, 0);
    send(scene.web, scene.server);
    joinUp(scene.device, 2);
    joinUp(scene.device, 1);
    expect(shown(scene.device.doc)).toEqual(["ZeroAlphaBeta line", "Omega"]);
    expect(finish(scene.killed())).toEqual(["Alpha", "Beta line", "Omega"]);
  });

  test("another line joined into it, and all of it deleted: neither comes back", () => {
    const scene = putBack("Gamma and more");
    joinUp(scene.device, 3);
    expect(shown(scene.device.doc)).toEqual(["Zero", "Alpha", "Beta lineGamma and more", "Omega"]);
    expect(apply(scene.device.model, { type: "deleteBlock", block: ref(scene.device, 2) })).toMatchObject({ ok: true });
    expect(finish(scene.killed())).toEqual(["Zero", "Alpha", "Omega"]);
  });
});

describe("undo and redo around a joined line", () => {
  function undoing(lines = ["Title", "Alpha", "Beta line", "Omega"]) {
    const scene = page(...lines);
    const history = new Y.UndoManager(scene.device.doc.getXmlFragment(field), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
    joinUp(scene.device, 2);
    return { scene, history };
  }
  const browserDeletes = (scene: Scene) => {
    cut(scene.web, 1);
    send(scene.web, scene.server);
  };

  test("LIMIT: a join undone and done again: the line is lost as without the rule, and put back only where the page is opened again", () => {
    for (const again of [false, true]) {
      const { scene, history } = undoing();
      history.undo();
      history.redo();
      expect(shown(scene.device.doc)).toEqual(["Title", "AlphaBeta line", "Omega"]);
      browserDeletes(scene);
      expect(finish(again ? relaunch(scene, scene.origin) : scene)).toEqual(again ? ["Title", "Beta line", "Omega"] : ["Title", "Omega"]);
    }
  });

  test("LIMIT: joined words that the person deleted and brought back with undo are lost, as without the rule", () => {
    const { scene, history } = undoing();
    write(scene.device, 1, 5, 14, "");
    history.undo();
    expect(shown(scene.device.doc)).toEqual(["Title", "AlphaBeta line", "Omega"]);
    browserDeletes(scene);
    expect(finish(scene)).toEqual(["Title", "Omega"]);
  });

  test("LIMIT: the join undone after the line was put back shows it twice (the iPad's editor refuses that step)", () => {
    const { scene, history } = undoing();
    browserDeletes(scene);
    pull(scene.device, scene.server);
    expect(shown(scene.device.doc)).toEqual(["Title", "Beta line", "Omega"]);
    history.undo();
    expect(finish(scene)).toEqual(["Title", "Beta line", "Beta line", "Omega"]);
  });
});
