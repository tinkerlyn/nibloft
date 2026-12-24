import { Transform } from "@tiptap/pm/transform";
import { initProseMirrorDoc, updateYFragment } from "@tiptap/y-tiptap";
import { expect, test } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, MoveTracker, type EditIntent } from "../src/index";
import { documentSchema as schema } from "../src/schema";
import { body } from "./fixtures";

/*
 * Links that lack attributes the schema has a default for, as the server's converters, templates and API clients have
 * stored them. The browser is y-tiptap's own binding. A fully stored link is the measure: what is typed in or next to
 * an old one must end as it does there, whatever a browser does to the link meanwhile.
 */
const href = "https://example.com/a";
const old = { href, target: "_blank", rel: "noopener noreferrer nofollow", class: null };
const full = { ...old, title: null, icon: null };
const STORED = { "four attributes": old, "its address alone": { href }, "a title and its address": { href, title: "Title" } };
type Link = Record<string, string | null>;

type Part = string | [string, Link] | { latex: string };
/** Lines of text, linked text and equations; each text node written as the server writes it. */
function stored(...lines: Part[][]) {
  const doc = new Y.Doc();
  doc.clientID = 1;
  for (const line of lines) {
    const paragraph = new Y.XmlElement("paragraph");
    body(doc).push([paragraph]);
    let text: Y.XmlText | undefined;
    for (const part of line) {
      if (typeof part === "object" && !Array.isArray(part)) {
        const atom = new Y.XmlElement("mathInline");
        paragraph.push([atom]);
        atom.setAttribute("latex", part.latex);
        text = undefined;
        continue;
      }
      if (!text) paragraph.push([(text = new Y.XmlText())]);
      const [content, link] = Array.isArray(part) ? part : [part];
      text.insert(text.length, content, link ? { link } : {});
    }
  }
  return Y.encodeStateAsUpdate(doc);
}
/** The shapes a link is edited in: alone in its line, beside an equation, and next to a run of it that is stored in full. */
const SHAPES: Record<string, (link: Link) => Part[][]> = {
  text: (link) => [["start ", ["one two", link], " end"]],
  equation: (link) => [["start ", ["one two", link], " end", { latex: "x" }, "rest"]],
  "stored in two ways": (link) => [["start ", ["one ", { ...full, ...link }], ["two", link], " end", { latex: "x" }, "rest"]],
};

function open(update: Uint8Array, clientID: number) {
  const doc = new Y.Doc({ gc: false });
  doc.clientID = clientID;
  body(doc);
  Y.applyUpdate(doc, update);
  return doc;
}
class Native {
  readonly doc: Y.Doc;
  readonly model;
  readonly history: Y.UndoManager;
  constructor(update: Uint8Array, clientID = 2) {
    this.doc = open(update, clientID);
    this.model = bindDocument(body(this.doc));
    this.history = new Y.UndoManager(body(this.doc), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  }
  at(needle: string, after = false) {
    for (const block of this.model.project().blocks) {
      if (block.kind !== "text-block") continue;
      const offset = block.inline
        .map((part) => (part.kind === "text" ? part.text : "\ufffc"))
        .join("")
        .indexOf(needle);
      if (offset >= 0) return { block: block.ref, offset: offset + (after ? needle.length : 0) };
    }
    throw new Error(`No "${needle}"`);
  }
  apply(intent: EditIntent) {
    expect(this.model.apply(intent, this.model.project().revision)).toMatchObject({ ok: true });
  }
  range = (from: string, to = from) => ({ from: this.at(from), to: this.at(to, true) });
  type(needle: string, text: string, after = false) {
    const point = this.at(needle, after);
    this.apply({ type: "replaceText", range: { from: point, to: point }, text });
  }
  replace = (from: string, to: string, text = "") => this.apply({ type: "replaceText", range: this.range(from, to), text });
  link = (attrs?: Link) => this.apply({ type: "toggleMark", range: this.range("one", "two"), mark: "link", attrs });
}

const place = (tr: Transform, needle: string, after = false) => {
  let found = -1;
  tr.doc.descendants((node, position) => {
    const offset = node.isTextblock ? node.textBetween(0, node.content.size, "", "\ufffc").indexOf(needle) : -1;
    if (found < 0 && offset >= 0) found = position + 1 + offset + (after ? needle.length : 0);
  });
  return found;
};
/** An edit in a browser: y-tiptap reads the document, the edit is made, and y-tiptap writes it back. */
function browser(doc: Y.Doc, edit: (tr: Transform) => void) {
  const { doc: before, meta } = initProseMirrorDoc(body(doc), schema);
  const tr = new Transform(before);
  edit(tr);
  updateYFragment(doc as never, body(doc), tr.doc, meta);
}
const unlinks = (tr: Transform) => tr.removeMark(place(tr, "one"), place(tr, "two", true), schema.marks.link);
const changesAddress = (tr: Transform) => {
  unlinks(tr);
  tr.addMark(place(tr, "one"), place(tr, "two", true), schema.marks.link.create({ href: "https://example.com/new" }));
};

const texts = (doc: Y.Doc) =>
  body(doc)
    .toArray()
    .flatMap((line) => (line as Y.XmlElement).toArray().filter((child) => child instanceof Y.XmlText));
/** Each text run with the address and title of its link, as a reader sees it. */
const seen = (doc: Y.Doc) =>
  body(doc)
    .toArray()
    .map((line) => {
      const runs: [string, string][] = [];
      for (const child of (line as Y.XmlElement).toArray()) {
        if (!(child instanceof Y.XmlText)) {
          runs.push(["=", ""]);
          continue;
        }
        for (const { insert, attributes } of child.toDelta() as { insert: string; attributes?: { link?: Link } }[]) {
          const link = attributes?.link ? `${attributes.link.href} ${attributes.link.title ?? ""}` : "";
          if (runs.at(-1)?.[1] === link) runs.at(-1)![0] += insert;
          else runs.push([insert, link]);
        }
      }
      return runs.map(([text, link]) => (link ? `[${text}](${link.trim()})` : text)).join("");
    });
const linksOf = (doc: Y.Doc) =>
  texts(doc).flatMap((text) => (text.toDelta() as { attributes?: { link?: Link } }[]).flatMap(({ attributes }) => (attributes?.link ? [attributes.link] : [])));

/** Both edit without having seen the other's edit; the server takes one first, then the other. Every side ends the same. */
function together(update: Uint8Array, onNative: (pad: Native) => void, inBrowser: (tr: Transform) => void, nativeFirst: boolean, ids: [number, number]) {
  const pad = new Native(update, ids[0]);
  const web = open(update, ids[1]);
  const before = Y.encodeStateVector(web);
  onNative(pad);
  browser(web, inBrowser);
  const edits = [Y.encodeStateAsUpdate(pad.doc, before), Y.encodeStateAsUpdate(web, before)];
  const server = open(update, 9);
  for (const edit of nativeFirst ? edits : edits.reverse()) Y.applyUpdate(server, edit);
  for (let round = 0; round < 2; round++)
    for (const doc of [pad.doc, web]) {
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(server));
      Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
    }
  expect(seen(pad.doc)).toEqual(seen(server));
  expect(seen(web)).toEqual(seen(server));
  return seen(server);
}

const EDITS: Record<string, (pad: Native) => void> = {
  "types in front of the link": (pad) => pad.type("start", "T", true),
  "types at its start": (pad) => pad.type("one", "T"),
  "types inside": (pad) => pad.type("one", "T", true),
  "types inside, twice": (pad) => (pad.type("one", "T", true), pad.type("two", "U")),
  "types at its end": (pad) => pad.type("two", "T", true),
  "types after it": (pad) => pad.type(" end", "T", true),
  "deletes a part": (pad) => pad.replace("ne", "ne"),
  "deletes across its end": (pad) => pad.replace("wo e", "wo e"),
  "replaces a part": (pad) => pad.replace("ne t", "ne t", "R"),
  "replaces its last word": (pad) => pad.replace("two", "two", "R"),
  "types, and undoes it": (pad) => (pad.type("one", "T", true), pad.history.undo()),
  "types, undoes and redoes it": (pad) => (pad.type("one", "T", true), pad.history.undo(), pad.history.redo()),
  "replaces a part, undoes and redoes it": (pad) => (pad.replace("ne t", "ne t", "R"), pad.history.undo(), pad.history.redo()),
  "makes a part bold and types in it": (pad) => (pad.apply({ type: "toggleMark", range: pad.range("one"), mark: "bold" }), pad.type("ne", "T")),
  "presses Enter inside": (pad) => pad.apply({ type: "splitBlock", ...pad.at("two") }),
};

for (const [how, link] of Object.entries(STORED))
  for (const [web, inBrowser] of Object.entries({ "takes the link off": unlinks, "changes its address": changesAddress }))
    test(`a link stored with ${how}: the iPad edits in and beside it while a browser ${web}, and it ends as a fully stored link does`, () => {
      for (const [shape, page] of Object.entries(SHAPES))
        for (const [edit, onNative] of Object.entries(EDITS))
          for (const nativeFirst of [true, false])
            for (const ids of [
              [2, 3],
              [3, 2],
            ] as [number, number][])
              expect(together(stored(...page(link)), onNative, inBrowser, nativeFirst, ids), `${shape}, the iPad ${edit}`).toEqual(
                together(stored(...page({ ...full, ...link })), onNative, inBrowser, nativeFirst, ids),
              );
    });

test("the word typed in an old link a browser takes off is plain, and so is the rest of the line", () => {
  for (const nativeFirst of [true, false])
    expect(together(stored(...SHAPES.text(old)), (pad) => pad.type("one", "T", true), unlinks, nativeFirst, [2, 3])).toEqual(["start oneT two end"]);
});

test("typing in and beside an old link stores no format, and the link stays as it is stored", () => {
  for (const link of Object.values(STORED))
    for (const [needle, after] of [
      ["start", true],
      ["one", false],
      ["one", true],
      ["two", true],
      ["end", true],
    ] as const) {
      const pad = new Native(stored(...SHAPES.text(link)));
      const before = Y.encodeStateVector(pad.doc);
      pad.type(needle, "typed", after);
      const { structs, ds } = Y.decodeUpdate(Y.encodeStateAsUpdate(pad.doc, before));
      expect(structs.map((struct) => (struct as Y.Item).content.constructor)).toEqual([Y.ContentString]);
      expect(ds.clients.size).toBe(0);
      expect(linksOf(pad.doc)).toEqual([link]);
    }
});

test("an edit in another part of a line with an equation leaves an old link as it is stored", () => {
  for (const link of Object.values(STORED)) {
    const pad = new Native(stored(...SHAPES.equation(link)));
    pad.replace("tar", "tar", "R");
    pad.replace(" end", " end", " done");
    expect(seen(pad.doc)).toEqual([`sRt [one two](${href}${link === STORED["a title and its address"] ? " Title" : ""}) done=rest`]);
    expect(linksOf(pad.doc)).toEqual([link]);
  }
});

test("text typed over a selection from an old link past an equation is in the link as it is stored, also beside content the iPad does not know", () => {
  for (const link of Object.values(STORED))
    for (const unknown of [false, true]) {
      const doc = open(stored(["start ", ["one two", link], { latex: "x" }, "rest"]), 4);
      if (unknown) (body(doc).get(0) as Y.XmlElement).push([new Y.XmlElement("futureInline")]);
      const pad = new Native(Y.encodeStateAsUpdate(doc));
      pad.replace("two", "re", "R");
      expect(seen(pad.doc)).toEqual([`start [one R](${href}${link === STORED["a title and its address"] ? " Title" : ""})st${unknown ? "=" : ""}`]);
      expect(linksOf(pad.doc)).toEqual([link]);
    }
});

test("two neighbouring runs of one link that are stored differently each stay as they are, and typing takes the format on its left", () => {
  const pad = new Native(stored(...SHAPES["stored in two ways"](old)));
  pad.type("one ", "T", true);
  expect(linksOf(pad.doc)).toEqual([full, old]);
  pad.replace("tart", "tart", "R");
  pad.replace("wo", "wo", "R");
  expect(seen(pad.doc)).toEqual([`sR [one TtR](${href}) end=rest`]);
  expect(linksOf(pad.doc)).toEqual([full, old]);
});

test("an edit of the link itself writes it in full, and keeps its title", () => {
  const pad = new Native(stored(...SHAPES.text(STORED["a title and its address"])));
  pad.link({ href: "https://example.com/new" });
  expect(linksOf(pad.doc)).toEqual([{ ...full, href: "https://example.com/new", title: "Title" }]);
  pad.link();
  expect(seen(pad.doc)).toEqual(["start one two end"]);
});

test("text the edit copies, or takes into another text node, has its link in full", () => {
  const front = (link: Link): Part[] => ["rest", { latex: "x" }, ["one two", link], " end"];
  const equation = (pad: Native) => {
    const { block, offset } = pad.at("rest", true);
    return { from: { block, offset }, to: { block, offset: offset + 1 } };
  };
  for (const link of Object.values(STORED)) {
    const whole = { ...full, ...link };
    const COPIES: [string, Part[], (pad: Native) => void, Link[]][] = [
      ["Enter", SHAPES.text(link)[0]!, (pad) => pad.apply({ type: "splitBlock", ...pad.at("two") }), [link, whole]],
      [
        "another block type",
        SHAPES.text(link)[0]!,
        (pad) => pad.apply({ type: "setBlockType", block: pad.at("one").block, blockType: "heading", level: 1 }),
        [whole],
      ],
      ["an equation before it deleted", front(link), (pad) => pad.apply({ type: "replaceText", range: equation(pad), text: "" }), [whole]],
      ["an equation before it typed over", front(link), (pad) => pad.apply({ type: "replaceText", range: equation(pad), text: "T" }), [whole]],
      [
        "the same words and an equation before it deleted",
        ["one two", { latex: "x" }, ["one two", link], " end"],
        (pad) => pad.apply({ type: "replaceText", range: { from: pad.at("one"), to: { ...pad.at("two", true), offset: 8 } }, text: "" }),
        [whole],
      ],
    ];
    for (const [what, line, edit, expected] of COPIES)
      for (const unknown of what.includes("equation") ? [false, true] : [false]) {
        const doc = open(stored(line), 4);
        if (unknown) (body(doc).get(0) as Y.XmlElement).push([new Y.XmlElement("futureInline")]);
        const pad = new Native(Y.encodeStateAsUpdate(doc));
        edit(pad);
        expect(linksOf(pad.doc), `${what}${unknown ? ", beside content the iPad does not know" : ""}`).toEqual(expected);
      }
  }
});

test("a line whose link has an attribute the iPad does not know stays protected, and typing in the next line leaves it alone", () => {
  const link = { ...old, future: "kept" };
  const pad = new Native(stored(["start ", ["one two", link], " end"], ["below"]));
  const point = pad.at("one", true);
  const before = Y.encodeStateAsUpdate(pad.doc);
  expect(pad.model.apply({ type: "replaceText", range: { from: point, to: point }, text: "T" }, pad.model.project().revision)).toEqual({
    ok: false,
    reason: "protected-content",
  });
  expect(Y.encodeStateAsUpdate(pad.doc)).toEqual(before);
  pad.type("below", "T", true);
  expect(linksOf(pad.doc)).toEqual([link]);
});

test("a word typed in a link keeps it when a browser gives the line another type at that moment, however the link is stored, and is plain when the browser took the link off too", () => {
  const heading = (tr: Transform) => tr.setBlockType(1, 1, schema.nodes.heading, { level: 1 });
  const HEADINGS: [string, (tr: Transform) => void, string][] = [
    ["heading", heading, `start [oneT two](${href}) endZ`],
    ["heading without the link", (tr) => (unlinks(tr), heading(tr)), "start oneT two endZ"],
  ];
  for (const link of [old, { href }, full])
    for (const [what, inBrowser, expected] of HEADINGS) {
      const update = stored(...SHAPES.text(link));
      const pad = new Native(update);
      const tracker = new MoveTracker(pad.doc);
      pad.type("one", "T", true);
      pad.type("end", "Z", true);
      const web = open(update, 3);
      browser(web, inBrowser);
      const server = new Y.Doc();
      Y.applyUpdate(server, Y.encodeStateAsUpdate(web));
      Y.applyUpdate(pad.doc, Y.encodeStateAsUpdate(server));
      tracker.repair(Y.snapshot(server));
      Y.applyUpdate(server, Y.encodeStateAsUpdate(pad.doc));
      expect(seen(server), what).toEqual([expected]);
      // One link, stored in one way: a removal takes all of it off.
      expect(new Set(linksOf(server).map((each) => JSON.stringify(each))).size, what).toBeLessThanOrEqual(1);
    }
});
