import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { DOCUMENT_EDIT_ORIGIN } from "../src/index";
import { apply, everyUnitBut, field, ipad, pull, ref, replica, send, within } from "./moves-fixture";

/**
 * The tracker compares one character per unit, so in its texts an embed, a text node and a node of some name each have
 * one that stands for them. It is a character that none of the texts compared holds (`standInsFor` in moves.ts): a usual
 * one (U+FFFC for an embed, U+E000 for a text node, U+E100 and up for nodes by name), or another where a text holds that.
 * When the usual ones were the only ones, the same character typed as text was taken for that node, moved: it went when
 * the node was deleted. Icon fonts use these.
 *
 * So each scene here ends with such a character as it does with a letter in its place.
 */

const embed = { embed: true };
type Part = string | typeof embed | { node: string };
type Line = readonly Part[];
const [hardBreak, mention] = [{ node: "hardBreak" }, { node: "userMention" }];

/** Text and embeds in a row share a text node; a node ends it. */
function append(paragraph: Y.XmlElement, line: Line) {
  let text: Y.XmlText | undefined;
  for (const part of line) {
    if (typeof part === "object" && "node" in part) {
      paragraph.insert(paragraph.length, [new Y.XmlElement(part.node)]);
      text = undefined;
      continue;
    }
    if (!text) paragraph.insert(paragraph.length, [(text = new Y.XmlText())]);
    if (typeof part === "string") text.insert(text.length, part);
    else text.insertEmbed(text.length, { image: "x" });
  }
}
const blocksOf = (doc: Y.Doc) => doc.getXmlFragment(field);
function insertLine(doc: Y.Doc, block: number, line: Line) {
  const node = new Y.XmlElement("paragraph");
  blocksOf(doc).insert(block, [node]);
  append(node, line);
}
const remove = (doc: Y.Doc, block: number) => blocksOf(doc).delete(block, 1);
const paragraphAt = (doc: Y.Doc, block: number) => blocksOf(doc).get(block) as Y.XmlElement;
const textAt = (doc: Y.Doc, block: number, child = 0) => paragraphAt(doc, block).get(child) as Y.XmlText;
/** Writes a line at the end of a text, embeds as embeds. */
function write(text: Y.XmlText, line: readonly (string | typeof embed)[]) {
  for (const part of line)
    if (typeof part === "string") text.insert(text.length, part);
    else text.insertEmbed(text.length, { image: "x" });
}
/** Each paragraph: its texts in braces, an embed as "@", a node by its name. */
const shown = (doc: Y.Doc) =>
  blocksOf(doc)
    .toArray()
    .map((_, block) =>
      paragraphAt(doc, block)
        .toArray()
        .map((child) => {
          if (!(child instanceof Y.XmlText)) return `<${(child as Y.XmlElement).nodeName}>`;
          const delta = child.toDelta() as { insert: unknown }[];
          return `{${delta.map(({ insert }) => (typeof insert === "string" ? insert : "@")).join("")}}`;
        })
        .join(""),
    );

type Device = ReturnType<typeof ipad>;
type Scene = {
  lines: readonly Line[];
  /** What the iPad does first, which the server gets and the browser has not read. */
  before?: (device: Device) => void;
  /** What it does next, which nobody gets before the browser's save is there. */
  unsent: (device: Device) => void;
  browser: (web: Y.Doc) => void;
};

/** Plays a scene to the end: the iPad reads, sends and reads, and everyone shows the same. */
function play({ lines, before, unsent, browser }: Scene) {
  const seed = new Y.Doc();
  seed.clientID = 1;
  for (const line of lines) insertLine(seed, blocksOf(seed).length, line);
  const origin = Y.encodeStateAsUpdate(seed);
  const [server, web] = [replica(origin), replica(origin)];
  web.clientID = 20;
  const device = ipad(origin);
  pull(device, server);
  if (before) {
    before(device);
    send(device.doc, server);
    pull(device, server);
  }
  within(20_000, () => unsent(device));
  web.transact(() => browser(web));
  send(web, server);
  within(20_000, () => pull(device, server));
  send(device.doc, server);
  within(20_000, () => pull(device, server));
  send(server, web);
  const left = shown(server);
  expect(shown(device.doc)).toEqual(left);
  expect(shown(web)).toEqual(left);
  return { left, device };
}
/** One step of the iPad's. */
const step = ({ doc }: Device, act: (doc: Y.Doc) => void) => doc.transact(() => act(doc), DOCUMENT_EDIT_ORIGIN);

const code = (character: string) => `U+${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
/**
 * The usual ones (a node's by the order names were met in, so a few), and the first few that are looked at where a text
 * holds these.
 */
const CHARACTERS = [0xe000, 0xe100, 0xe101, 0xe102, 0xe103, 0xe104, 0xe105, 0xf8ff, 0xfffb, 0xfffc, 0xfffd, 0xfffe, 0xffff].map((unit) =>
  String.fromCharCode(unit),
);

/** Each scene by what it shows, with how it ends for `c`, the character. */
const SCENES: [string, (c: string) => Scene, (c: string) => string[]][] = [
  ...(
    [
      ["a line of text", ["Beta"]],
      ["a line with a hard break", ["Be", hardBreak, "ta"]],
      ["a line with a mention and a hard break", [mention, "Beta", hardBreak]],
      ["a line with an embed", ["Be", embed, "ta"]],
    ] as [string, Line][]
  ).map(([what, line]): (typeof SCENES)[number] => [
    `typed by the iPad in the step that deletes ${what}, which the browser deletes too: it stays`,
    (c) => ({
      lines: [["Alpha"], line, ["Omega"]],
      unsent: (device) =>
        step(device, (doc) => {
          remove(doc, 1);
          write(textAt(doc, 0), [c]);
        }),
      browser: (web) => remove(web, 1),
    }),
    (c) => [`{Alpha${c}}`, "{Omega}"],
  ]),
  [
    "deleted with its line in the step in which the iPad puts in an embed: the embed is not that one moved, and what the browser types there goes with the line",
    (c) => ({
      lines: [["Alpha"], [c], ["Omega"]],
      unsent: (device) =>
        step(device, (doc) => {
          remove(doc, 1);
          write(textAt(doc, 0), [embed]);
        }),
      browser: (web) => write(textAt(web, 1), [" web"]),
    }),
    () => ["{Alpha@}", "{Omega}"],
  ],
  [
    "typed by the iPad before an embed it moves, which the browser types after: that lands after the embed",
    (c) => ({
      lines: [["Alpha"], [embed], ["Omega"]],
      unsent: (device) =>
        step(device, (doc) => {
          remove(doc, 1);
          write(textAt(doc, 0), [c, embed]);
        }),
      browser: (web) => write(textAt(web, 1), [" web"]),
    }),
    (c) => [`{Alpha${c}@ web}`, "{Omega}"],
  ],
  [
    "alone after the place the iPad splits a line at, and deleted by the browser: the new line keeps its text node",
    (c) => ({
      lines: [["Alpha"], [`Beta${c}`], ["Omega"]],
      unsent: (device) => expect(apply(device.model, { type: "splitBlock", block: ref(device, 1), offset: 4 })).toMatchObject({ ok: true }),
      browser: (web) => textAt(web, 1).delete(4, 1),
    }),
    () => ["{Alpha}", "{Beta}", "{}", "{Omega}"],
  ],
  [
    "a line of its own that the iPad joins into the one above while the browser types after it: both are kept",
    (c) => ({
      lines: [["Alpha"], [c], ["Omega"]],
      unsent: (device) => expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true }),
      browser: (web) => textAt(web, 1).insert(1, " web"),
    }),
    (c) => [`{Alpha${c} web}`, "{Omega}"],
  ],
  [
    "written by the browser for the embeds of a line: that is no move, and what the iPad typed there goes with the line",
    (c) => ({
      lines: [["Alpha"], [embed, embed, embed, "5"], ["Omega"]],
      unsent: ({ doc }) => write(textAt(doc, 1), [" iPad"]),
      browser: (web) => {
        remove(web, 1);
        insertLine(web, 1, [`${c.repeat(3)}5a`]);
      },
    }),
    (c) => ["{Alpha}", `{${c.repeat(3)}5a}`, "{Omega}"],
  ],
  [
    "a line of them for which the browser writes embeds: that is no move either",
    (c) => ({
      lines: [["Alpha"], [c.repeat(3)], ["Omega"]],
      unsent: ({ doc }) => write(textAt(doc, 1), [" iPad"]),
      browser: (web) => {
        remove(web, 1);
        insertLine(web, 1, [embed, embed, embed]);
      },
    }),
    () => ["{Alpha}", "{@@@}", "{Omega}"],
  ],
  [
    "written by the browser beside the embeds of a line it moves: what the iPad typed there follows",
    (c) => ({
      lines: [["Alpha"], [embed, embed, "5"], ["Omega"]],
      unsent: ({ doc }) => write(textAt(doc, 1), [" iPad"]),
      browser: (web) => {
        remove(web, 1);
        insertLine(web, 1, [`${c}5`, embed, embed, "5"]);
      },
    }),
    (c) => ["{Alpha}", `{${c}5@@5 iPad}`, "{Omega}"],
  ],
  [
    "written by the browser after a word, where the iPad had deleted embeds: that is not the line moved",
    (c) => ({
      lines: [["Alpha"], ["Milk", embed, embed, embed, embed, embed], ["Omega"]],
      before: ({ doc }) => textAt(doc, 1).delete(4, 5),
      unsent: ({ doc }) => textAt(doc, 1).insert(4, " iPad"),
      browser: (web) => {
        remove(web, 1);
        insertLine(web, 1, [`Milk${c.repeat(5)}`]);
      },
    }),
    (c) => ["{Alpha}", `{Milk${c.repeat(5)}}`, "{Omega}"],
  ],
  [
    "written by the browser after a word, where the iPad had moved embeds away: that is not the two moved",
    (c) => ({
      lines: [["Alpha"], [embed, embed, embed, embed, embed], ["Milk"], ["Omega"]],
      unsent: (device) => {
        step(device, (doc) => {
          remove(doc, 1);
          write(textAt(doc, 0), [embed, embed, embed, embed, embed]);
        });
        textAt(device.doc, 1).insert(4, " iPad");
      },
      browser: (web) => {
        blocksOf(web).delete(1, 2);
        insertLine(web, 1, [`Milk${c.repeat(5)}`]);
      },
    }),
    (c) => ["{Alpha@@@@@}", `{Milk${c.repeat(5)}}`, "{Omega}"],
  ],
  [
    "deleted by the iPad where the browser, which has not read that, writes an embed: the text past it does not count for the move",
    (c) => ({
      lines: [["Alpha"], [`ab${c}cdef`], ["Omega"]],
      before: ({ doc }) => textAt(doc, 1).delete(2, 3),
      unsent: ({ doc }) => write(textAt(doc, 1), [" iPad"]),
      browser: (web) => {
        remove(web, 1);
        insertLine(web, 1, ["ab", embed, "cd-ef"]);
      },
    }),
    () => ["{Alpha}", "{ab@cd-ef}", "{Omega}"],
  ],
  [
    "beside a letter that the iPad moved away, where the browser writes an embed beside that letter: the letter does not count for the move",
    (c) => ({
      lines: [["Alpha"], [`5${c}`], ["ab"], ["Omega"]],
      unsent: (device) => {
        step(device, (doc) => {
          remove(doc, 1);
          write(textAt(doc, 0), [`5${c}`]);
        });
        write(textAt(device.doc, 1), [" iPad"]);
      },
      browser: (web) => {
        blocksOf(web).delete(1, 2);
        insertLine(web, 1, ["ab-5", embed]);
      },
    }),
    () => ["{Alpha}", "{ab-5@}", "{Omega}"],
  ],
];

describe.each(SCENES)("%s", (_what, scene, left) => {
  test("a letter", () => expect(play(scene("x")).left).toEqual(left("x")));
  test.each(CHARACTERS.map((c) => [code(c), c]))("%s", (_name, c) => expect(play(scene(c)).left).toEqual(left(c)));
});

/** How many units of the iPad's document the tracker reports it left when their copies settled. */
function leftUnits({ doc, tracker }: Device) {
  let left = 0;
  for (const [client, structs] of doc.store.clients)
    for (const struct of structs) for (let k = 0; k < struct.length; k++) if (tracker.leftUnseen(Y.createID(client, struct.id.clock + k))) left++;
  return left;
}

// The browser joined the line into one that was gone on the server already, so nobody can see its copy there.
describe.each<[string, Line]>([
  ["embeds", Array.from({ length: 8 }, () => embed)],
  ["hard breaks", Array.from({ length: 8 }, () => hardBreak)],
])("typed by the browser in a new line, as many as a moved line has %s: the tracker does not take these for seen", (_what, line) => {
  test.each(["x", ...CHARACTERS].map((c) => [code(c), c]))("%s", (_name, c) => {
    const { left, device } = play({
      lines: [["Alpha"], ["ab"], line, ["Omega"]],
      before: ({ doc }) => remove(doc, 1),
      unsent: (made) =>
        step(made, (doc) => {
          remove(doc, 1);
          append(paragraphAt(doc, 0), line);
        }),
      browser: (web) => {
        append(paragraphAt(web, 1), line);
        remove(web, 2);
        insertLine(web, 2, [c.repeat(8)]);
      },
    });
    expect(left).toHaveLength(3);
    expect(left[1]).toBe(`{${c.repeat(8)}}`);
    // The text node the embeds are in counts as well.
    expect(leftUnits(device)).toBe(line[0] === embed ? 9 : 8);
  });
});

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, k) => String.fromCharCode(from + k)).join("");

describe("a text that holds many of them", () => {
  const nodes = Array.from({ length: 300 }, (_, k) => ({ node: `plugin_${k}` }));
  const texts: [string, string][] = [
    ["U+E100 to U+E2FF", range(0xe100, 0xe2ff)],
    ["the whole private use area", range(0xe000, 0xf8ff)],
    // Below these come the halves of emoji, which stand for nothing.
    ["every one from U+E000 up", range(0xe000, 0xffff)],
  ];
  const named = (text: string) => (shownText: string) => shownText.replaceAll(text, "[text]");

  test.each(texts)("typed by the iPad in the step that deletes a line with 300 kinds of nodes: %s", (_name, text) => {
    const { left } = play({
      lines: [["Alpha"], ["Beta", embed, ...nodes], ["Omega"]],
      unsent: (device) =>
        step(device, (doc) => {
          remove(doc, 1);
          write(textAt(doc, 0), [text]);
        }),
      browser: (web) => remove(web, 1),
    });
    expect(left.map(named(text))).toEqual(["{Alpha[text]}", "{Omega}"]);
  });

  test.each(texts)("joined by the iPad into the line above, while the browser types at its end: %s", (_name, text) => {
    const { left } = play({
      lines: [["Alpha"], [text], ["Omega"]],
      unsent: (device) => expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true }),
      browser: (web) => write(textAt(web, 1), [" web"]),
    });
    expect(left.map(named(text))).toEqual(["{Alpha[text] web}", "{Omega}"]);
  });

  test.each(texts)(
    "typed by the iPad before an embed and half of the text after it, which it moves: what the browser types before the embed stays there: %s",
    (_name, text) => {
      const { left } = play({
        lines: [["Alpha"], [embed, "Call the dentist"], ["Omega"]],
        unsent: (device) =>
          step(device, (doc) => {
            remove(doc, 1);
            write(textAt(doc, 0), [text, embed, "Call the"]);
          }),
        browser: (web) => textAt(web, 1).insert(0, "web "),
      });
      expect(left.map(named(text))).toEqual(["{Alpha[text]web @Call the}", "{Omega}"]);
    },
  );
});

describe("nodes of different names are never one", () => {
  // The names had 5,888 characters, in the order they were met in, and then the first one's again.
  const names = Array.from({ length: 0x1700 }, (_, k) => ({ node: `wide_${k}` }));

  test.each([
    ["wide_0", true],
    ["wide_5888", false],
  ])("%s, put in by the step that deletes a line of 5,888 nodes, wide_0 to wide_5887: a copy of the first is %s", (name, copy) => {
    const seed = new Y.Doc();
    seed.clientID = 1;
    for (const line of [["Alpha"], names] as Line[]) insertLine(seed, blocksOf(seed).length, line);
    const device = ipad(Y.encodeStateAsUpdate(seed));
    const source = paragraphAt(device.doc, 1).get(0)._item!.id;
    step(device, (doc) => {
      remove(doc, 1);
      append(paragraphAt(doc, 0), [{ node: name }]);
    });
    expect(shown(device.doc)).toEqual([`{Alpha}<${name}>`]);
    const made = device.tracker.copiedFrom(paragraphAt(device.doc, 0).get(1)._item!.id);
    expect(made && { client: made.client, clock: made.clock }).toEqual(copy ? { client: source.client, clock: source.clock } : undefined);
  });
});

describe("a page can hold so many characters that too few are left to stand for its nodes: nothing is compared then", () => {
  const sentence = "Call the dentist about Anna";
  const every = (missing: number) => everyUnitBut(Array.from({ length: missing }, (_, k) => k));
  const named = (text: string) => (shownText: string) => shownText.replace(text, "[text]");

  // A paragraph, a text node and an embed take one each, and two stand between the texts.
  test.each([
    ["ordinary text", "Beta", true],
    ["every UTF-16 code unit but five", every(5), true],
    ["every one but four", every(4), false],
    ["every one but two, which are enough for text alone", every(2), false],
  ])("the iPad moves a line with an embed beside %s: what the browser types there is followed: %#", (_name, text, followed) => {
    const { left } = play({
      lines: [["Alpha"], [sentence, embed], ["Omega"]],
      unsent: (device) =>
        step(device, (doc) => {
          remove(doc, 1);
          insertLine(doc, 2, [sentence, embed]);
          insertLine(doc, 3, [text]);
        }),
      browser: (web) => textAt(web, 1).insert(sentence.length, " web"),
    });
    expect(left.map(named(text))).toEqual(["{Alpha}", "{Omega}", `{${sentence}${followed ? " web" : ""}@}`, "{[text]}"]);
  });

  // A text node, a hard break and a mention take one each. The copy the server shows is not found, so the iPad's stays.
  test.each([
    ["ordinary text", "Beta", true],
    ["every UTF-16 code unit but five", every(5), true],
    ["every one but two, which are enough for text alone", every(2), false],
  ])("the iPad and the browser both move the text of a line with nodes, and the browser writes %s: it shows once: %#", (_name, text, once) => {
    const line = [sentence, hardBreak, mention];
    const { left } = play({
      lines: [["Alpha"], ["ab"], line, ["Omega"], ["last"]],
      unsent: (device) =>
        step(device, (doc) => {
          remove(doc, 2);
          append(paragraphAt(doc, 0), line);
        }),
      browser: (web) => {
        // Typed into a line that goes, so that text of the browser arrives collected.
        write(textAt(web, 4), [" tmp"]);
        remove(web, 4);
        append(paragraphAt(web, 1), line);
        remove(web, 2);
        insertLine(web, 3, [text]);
      },
    });
    const nodes = "<hardBreak><userMention>";
    expect(left.map(named(text))).toEqual([`{Alpha}{${once ? "" : sentence}}${nodes}`, `{ab}{${sentence}}${nodes}`, "{Omega}", "{[text]}"]);
  });
});

describe("an embed or a node has its place in the texts compared", () => {
  const typed = ({ doc }: Device, block: number, at: number) => textAt(doc, block).insert(at, " iPad");
  const rewrite = (web: Y.Doc, lines: number, line: Line) => {
    blocksOf(web).delete(1, lines);
    insertLine(web, 1, line);
  };

  test("a word is not the line moved that also held five embeds", () => {
    const { left } = play({
      lines: [["Alpha"], ["ab", embed, embed, embed, embed, embed], ["Omega"]],
      unsent: (device) => typed(device, 1, 2),
      browser: (web) => rewrite(web, 1, ["ab"]),
    });
    expect(left).toEqual(["{Alpha}", "{ab}", "{Omega}"]);
  });

  test("text past an embed that the iPad had deleted counts for the move", () => {
    const { left } = play({
      lines: [["Alpha"], ["ab", embed, "cdef"], ["Omega"]],
      before: ({ doc }) => textAt(doc, 1).delete(2, 3),
      unsent: (device) => typed(device, 1, 4),
      browser: (web) => rewrite(web, 1, ["ab", embed, "cd-ef"]),
    });
    expect(left).toEqual(["{Alpha}", "{ab@cd-ef iPad}", "{Omega}"]);
  });

  test("so does a letter beside an embed that the iPad had moved away", () => {
    const { left } = play({
      lines: [["Alpha"], ["5", embed], ["ab"], ["Omega"]],
      unsent: (device) => {
        step(device, (doc) => {
          remove(doc, 1);
          write(textAt(doc, 0), ["5", embed]);
        });
        typed(device, 1, 2);
      },
      browser: (web) => rewrite(web, 2, ["ab-5", embed]),
    });
    expect(left).toEqual(["{Alpha@}", "{ab iPad-5@}", "{Omega}"]);
  });

  // Halves of emoji are compared in a way of their own, so none stands for an embed, also where the last 8,192 are taken.
  test.each<[string, Line, Line, number, string]>([
    ["before a letter", [embed, "a1"], ["x", embed, "a"], 2, "{x@a iPad}"],
    ["after a letter", ["1a", embed], ["a", embed, "x"], 3, "{a@ iPadx}"],
  ])("an embed %s counts as one unit of the two, beside a line of every character from U+E000 up", (_name, line, written, at, moved) => {
    const { left } = play({
      lines: [["Alpha"], line, ["Omega"]],
      unsent: (device) => typed(device, 1, at),
      browser: (web) => {
        rewrite(web, 1, written);
        insertLine(web, 2, [range(0xe000, 0xffff)]);
      },
    });
    expect([left[0], left[1], left[3]]).toEqual(["{Alpha}", moved, "{Omega}"]);
  });

  /** The iPad joined `line` into the first line, and the browser into one that is gone on the server; it wrote `lines` as well. */
  function hidden(line: readonly (string | typeof embed)[], ...lines: string[]) {
    const { left } = play({
      lines: [["Alpha"], ["12"], line, ["Omega"]],
      before: ({ doc }) => remove(doc, 1),
      unsent: (device) =>
        step(device, (doc) => {
          remove(doc, 1);
          write(textAt(doc, 0), line);
        }),
      browser: (web) => {
        append(paragraphAt(web, 1), line);
        remove(web, 2);
        lines.forEach((text, k) => insertLine(web, 2 + k, [text]));
      },
    });
    return left;
  }

  test("a new line with the word of a hidden one that also held an embed is not that one", () => {
    expect(hidden(["ab"], "ab")).toEqual(["{Alpha}", "{ab}", "{Omega}"]);
    expect(hidden(["ab", embed], "ab")).toEqual(["{Alphaab@}", "{ab}", "{Omega}"]);
  });
});
