import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { DOCUMENT_EDIT_ORIGIN } from "../src/index";
import { agree, apply, base, blocks, everyUnitBut, field, ipad, pull, ref, replica, send, typeAt, within } from "./moves-fixture";

/**
 * When an own copy settles, and when it stays (`MoveTracker`'s `keepUnseen`; the README, "Moves and their repair").
 *
 * The iPad joins a paragraph into the one before it, so it holds a copy; the server then says the paragraph is gone.
 * Another device moved the text, so the iPad's copy goes, or deleted it, so it goes too. But a copy the other device
 * wrote into a paragraph that was already gone on the server is collected there at once: the read then says only that
 * so many characters of that device are gone, exactly as if it had joined the text and deleted it. So once anything
 * arrives collected, a character settles only where the server shows it in the text that arrived with it.
 *
 * Every case starts from "Alpha", "ab", the source and "Omega". The iPad joins the source into the paragraph before it;
 * where "ab" is removed first, the server has that removal and the browser does not. Then the browser acts.
 */

const paragraph = (value: string) => {
  const node = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  text.insert(0, value);
  node.insert(0, [text]);
  return node;
};
const textAt = (doc: Y.Doc, block: number) => (doc.getXmlFragment(field).get(block) as Y.XmlElement).get(0) as Y.XmlText;
const remove = (doc: Y.Doc, block: number) => doc.getXmlFragment(field).delete(block, 1);
/** The browser's Backspace: the text of `from` written again at the end of `into`, and `from` deleted. */
const join = (doc: Y.Doc, into: number, from: number) =>
  doc.transact(() => {
    textAt(doc, into).insert(textAt(doc, into).length, textAt(doc, from).toString());
    remove(doc, from);
  });
/** The browser's Enter: the text past `at` written again in a new paragraph. */
const split = (doc: Y.Doc, block: number, at: number) =>
  doc.transact(() => {
    const text = textAt(doc, block);
    const tail = text.toString().slice(at);
    text.delete(at, tail.length);
    doc.getXmlFragment(field).insert(block + 1, [paragraph(tail)]);
  });
/** Typed into "Omega" and "Omega" removed, unread: other text of the browser that the server collects. */
const collectSomething = (doc: Y.Doc) => {
  typeAt(doc, 3, 5, " tmp");
  remove(doc, 3);
};

const sentence = "Beta line, a whole sentence";

type Scene = {
  source: string;
  /** Who removed "ab" before, in a change the server and the iPad have and the browser has not. */
  removed?: "the iPad" | "a third device";
  /** The body before anything, for what the server collected earlier. */
  body?: (doc: Y.Doc) => void;
  browser: (web: Y.Doc) => void;
  /** An earlier change of the browser's, which the iPad reads by itself. */
  earlier?: (web: Y.Doc) => void;
};

/** The scene up to the browser's change on the server, which the iPad has not read. */
function scene({ source, removed, body, browser, earlier }: Scene) {
  const seed = replica(base("Alpha", "ab", source, "Omega"));
  seed.clientID = 2;
  body?.(seed);
  const origin = Y.encodeStateAsUpdate(seed);
  const server = replica(origin);
  const web = replica(origin);
  web.clientID = 20;
  const device = ipad(origin);
  pull(device, server);
  if (removed === "the iPad") {
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    send(device.doc, server);
  } else if (removed) {
    const third = replica(origin);
    third.clientID = 30;
    remove(third, 1);
    send(third, server);
  }
  pull(device, server);
  const at = blocks(device.doc).indexOf(source);
  expect(apply(device.model, { type: "joinBlocks", block: ref(device, at - 1), next: ref(device, at) })).toMatchObject({ ok: true });
  if (earlier) {
    earlier(web);
    send(web, server);
    pull(device, server);
  }
  browser(web);
  send(web, server);
  return { server, web, device };
}

/** How many characters of the iPad's document the tracker reports it left. */
function leftUnits({ doc, tracker }: ReturnType<typeof ipad>) {
  let left = 0;
  for (const [client, structs] of doc.store.clients)
    for (const struct of structs) for (let k = 0; k < struct.length; k++) if (tracker.leftUnseen(Y.createID(client, struct.id.clock + k))) left++;
  return left;
}

/** The iPad reads, sends and reads; everyone then holds the same. */
function finish({ server, web, device }: ReturnType<typeof scene>) {
  pull(device, server);
  send(device.doc, server);
  pull(device, server);
  send(server, web);
  return agree(server, web, device.doc);
}

describe("a copy whose text the server may show nowhere stays", () => {
  test("a third device, not the iPad, removed the paragraph the browser joined the text into", () => {
    expect(finish(scene({ source: "XYZ", removed: "a third device", browser: (web) => join(web, 1, 2) }))).toEqual(["AlphaXYZ", "Omega"]);
  });

  test("the browser split the paragraph and joined only its first half into the removed one: that half stays, the shown half settles", () => {
    const scenario = scene({
      source: `${sentence} and 9 more`,
      removed: "the iPad",
      browser: (web) => {
        split(web, 2, sentence.length);
        join(web, 1, 2);
      },
    });
    expect(blocks(scenario.server)).toEqual(["Alpha", " and 9 more", "Omega"]);
    expect(finish(scenario)).toEqual([`Alpha${sentence}`, " and 9 more", "Omega"]);
  });

  test("the same with a half too short to tell from new typing: it stays too, so it shows twice, and nothing is lost", () => {
    const scenario = scene({
      source: `${sentence} ok`,
      removed: "the iPad",
      browser: (web) => {
        split(web, 2, sentence.length);
        join(web, 1, 2);
      },
    });
    expect(finish(scenario)).toEqual([`Alpha${sentence} ok`, " ok", "Omega"]);
  });

  test("a phrase of the hidden half occurs in the shown half: it stands for that one alone", () => {
    const scenario = scene({
      source: "the copy of A. the copy of B is here",
      removed: "the iPad",
      browser: (web) => {
        split(web, 2, 15);
        join(web, 1, 2);
      },
    });
    expect(finish(scenario)).toEqual(["Alphathe copy of A. ", "the copy of B is here", "Omega"]);
  });

  test("the same with the shown half inside longer new typing: the longest stretch first, each shown character once", () => {
    const typed = " and then a good many words the browser typed after it";
    const scenario = scene({
      source: "the copy of A. the copy of B is here",
      removed: "the iPad",
      browser: (web) => {
        split(web, 2, 15);
        typeAt(web, 3, 21, typed);
        join(web, 1, 2);
      },
    });
    expect(finish(scenario)).toEqual(["Alphathe copy of A. ", `the copy of B is here${typed}`, "Omega"]);
  });

  test("the iPad typed the same text elsewhere and sent it since the last read: its own text is not the browser's copy", () => {
    const origin = base("Alpha", "ab", sentence, "Omega");
    const server = replica(origin);
    const web = replica(origin);
    const device = ipad(origin);
    pull(device, server);
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    const end = { block: ref(device, 2), offset: 5 };
    expect(apply(device.model, { type: "replaceText", range: { from: end, to: end }, text: sentence })).toMatchObject({ ok: true });
    send(device.doc, server);
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    join(web, 1, 2);
    send(web, server);
    expect(finish({ server, web, device })).toEqual([`Alpha${sentence}`, `Omega${sentence}`]);
  });

  test("the browser's copy arrived and was deleted again before the iPad repaired: the server does not show it", () => {
    const scenario = scene({ source: sentence, browser: (web) => join(web, 1, 2) });
    const { server, web, device } = scenario;
    // Applied, and the app stopped before the repair.
    send(server, device.doc);
    typeAt(web, 2, 5, " tmp");
    remove(web, 2);
    textAt(web, 1).delete(2, sentence.length);
    send(web, server);
    expect(finish(scenario)).toEqual(["Alpha", `ab${sentence}`]);
  });

  test("the same in the paragraph the text was cut from, right after it: what is gone again stands for nothing", () => {
    const head = "Zero, a line longer than the other ";
    const origin = base("Alpha", head + sentence, "Omega", "last");
    const [server, web] = [replica(origin), replica(origin)];
    web.clientID = 20;
    const device = ipad(origin);
    pull(device, server);
    expect(apply(device.model, { type: "splitBlock", block: ref(device, 1), offset: head.length })).toMatchObject({ ok: true });
    textAt(web, 1).delete(head.length, sentence.length);
    typeAt(web, 1, head.length, sentence);
    send(web, server);
    send(server, device.doc);
    textAt(web, 1).delete(head.length, sentence.length);
    typeAt(web, 3, 4, " tmp");
    remove(web, 3);
    send(web, server);
    expect(finish({ server, web, device })).toEqual(["Alpha", head, sentence, "Omega"]);
  });

  const [anna, ben] = ["Call the dentist about Anna", "Call the dentist about Ben"];
  test.each<[string, string, string, (web: Y.Doc) => void, string[]]>([
    ["joined a similar paragraph into one that shows", anna, ben, (web) => join(web, 3, 4), [`Omega${ben}`]],
    ["joined an equal paragraph into one that shows", "Milk", "Milk", (web) => join(web, 3, 4), ["OmegaMilk"]],
    [
      "joined a similar paragraph into one that shows, and typed in it",
      anna,
      ben,
      (web) => {
        join(web, 3, 4);
        typeAt(web, 3, 5 + "Call the dentist".length, " again");
      },
      ["OmegaCall the dentist again about Ben"],
    ],
    ...([5, 14, 20] as const).map((at): [string, string, string, (web: Y.Doc) => void, string[]] => [
      `joined a similar paragraph into one that shows, and typed a letter after ${at} characters of it`,
      anna,
      ben,
      (web) => {
        join(web, 3, 4);
        typeAt(web, 3, 5 + at, "x");
      },
      [`Omega${ben.slice(0, at)}x${ben.slice(at)}`],
    ]),
    [
      "joined a shorter paragraph the text begins with, and typed in it",
      "Call the dentist",
      ben,
      (web) => {
        join(web, 3, 4);
        typeAt(web, 3, 5 + "Call the dentist ab".length, "x");
      },
      ["OmegaCall the dentist abxout Ben"],
    ],
    [
      "joined a paragraph that holds the whole of a short hidden one, and typed in it",
      "Milk",
      "Oat Milk",
      (web) => {
        join(web, 3, 4);
        typeAt(web, 3, 5 + "Oa".length, "x");
      },
      ["OmegaOaxt Milk"],
    ],
    [
      "joined a paragraph that starts with the whole of a short hidden one, and typed in it",
      "Milk",
      "Milk 2x",
      (web) => {
        join(web, 3, 4);
        typeAt(web, 3, 5 + "Milk ".length, "x");
      },
      ["OmegaMilk x2x"],
    ],
    [
      "joined a paragraph that starts with the whole of a short hidden one, most of it, and typed in it",
      "Milk 2",
      "Milk 2x",
      (web) => {
        join(web, 3, 4);
        typeAt(web, 3, 5 + "Milk 2".length, "y");
      },
      ["OmegaMilk 2yx"],
    ],
    ["pressed Enter in a similar paragraph", anna, `Ben says: ${ben}`, (web) => split(web, 4, 10), ["Omega", "Ben says: ", ben]],
  ])("the browser also %s: that text stands for its own source, not for the hidden one", (_, source, other, also, rest) => {
    const scenario = scene({
      source,
      removed: "the iPad",
      body: (doc) => doc.getXmlFragment(field).insert(4, [paragraph(other)]),
      browser: (web) => {
        also(web);
        join(web, 1, 2);
      },
    });
    expect(finish(scenario)).toEqual([`Alpha${source}`, ...rest]);
  });

  test("the iPad gave back to the server what it had lost of the browser's, so the browser's client counts as own: its collected units count", () => {
    const origin = base("Alpha", "ab", sentence, "Omega");
    const [server, web] = [replica(origin), replica(origin)];
    web.clientID = 20;
    const device = ipad(origin);
    pull(device, server);
    typeAt(web, 3, 5, " typed");
    const lost = Y.encodeStateAsUpdate(web, Y.encodeStateVector(server));
    // As `openTracked` replays a row that carries server state, once the server acknowledged it.
    device.tracker.replay(lost, () => Y.applyUpdate(device.doc, lost));
    Y.applyUpdate(server, lost);
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    send(device.doc, server);
    pull(device, server);
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    join(web, 1, 2);
    send(web, server);
    expect(finish({ server, web, device })).toEqual([`Alpha${sentence}`, "Omega typed"]);
  });

  test("the browser typed on where it had written the same text before: only what arrives with the deletion counts, though Yjs holds both as one item", () => {
    const scenario = scene({
      source: sentence,
      removed: "the iPad",
      earlier: (web) => typeAt(web, 3, 5, ` ${sentence}`),
      browser: (web) => {
        typeAt(web, 3, 6 + sentence.length, " and more");
        join(web, 1, 2);
      },
    });
    expect(finish(scenario)).toEqual([`Alpha${sentence}`, `Omega ${sentence} and more`]);
  });

  test("the page already held the same text when the iPad opened it, and this read is its first: only what arrives counts", () => {
    const origin = base("Alpha", "ab", sentence, `Omega ${sentence}`);
    const [server, web] = [replica(origin), replica(origin)];
    web.clientID = 20;
    const device = ipad(origin);
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    send(device.doc, server);
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    join(web, 1, 2);
    send(web, server);
    expect(finish({ server, web, device })).toEqual([`Alpha${sentence}`, `Omega ${sentence}`]);
  });

  test("the browser typed something else with the same letters: they are not the text", () => {
    const scenario = scene({
      source: "Beta",
      removed: "the iPad",
      browser: (web) => {
        typeAt(web, 3, 5, " and then a tea");
        join(web, 1, 2);
      },
    });
    expect(finish(scenario)).toEqual(["AlphaBeta", "Omega and then a tea"]);
  });

  for (const [source, written, left] of [
    ["Buy milk and bread", "Buy eggs and butter", "Buy milk and bread"],
    ["Milk 2x", "Milk", "Milk 2x"],
    // A stretch of 8 or more counts, with what the two share beside it, and the rest stays.
    ["Call Anna on Monday", "Call Bob on Monday", "Anna"],
  ] as const)
    test(`the browser also wrote a new paragraph, "${written}": ${left === source ? "a similar one is not" : "only its longer stretch is"} the hidden "${source}"`, () => {
      const scenario = scene({
        source,
        removed: "the iPad",
        browser: (web) => {
          web.getXmlFragment(field).insert(4, [paragraph(written)]);
          join(web, 1, 2);
        },
      });
      expect(finish(scenario)).toEqual([`Alpha${left}`, "Omega", written]);
    });

  test("a new line holds the whole of a short hidden one as a word, in bold and so an item of its own: a word is not the text", () => {
    // Exactly half of the line is no more than a word of it, too.
    for (const line of ["We need Milk today", "Milk 2xy"]) {
      const scenario = scene({
        source: "Milk",
        removed: "the iPad",
        browser: (web) => {
          web.getXmlFragment(field).insert(4, [paragraph(line)]);
          textAt(web, 4).format(line.indexOf("Milk"), "Milk".length, { bold: {} });
          join(web, 1, 2);
        },
      });
      expect(finish(scenario)[0]).toBe("AlphaMilk");
    }
  });

  test.each([
    ["a hyphen", "-"],
    ["U+FFFE", "\uFFFE"],
    ["U+FFFF", "\uFFFF"],
  ])("%s in the text, before a stretch of it that starts a paragraph elsewhere: the repair compares it like any character", (_, mark) => {
    for (const [source, written, left] of [
      [`first${mark}meeting in May`, "meeting in May", `first${mark}`],
      ["meeting in May", `${mark}meeting in May`, ""],
    ] as const) {
      const scenario = scene({
        source,
        removed: "the iPad",
        body: (doc) => doc.getXmlFragment(field).insert(4, [paragraph("one more")]),
        browser: (web) => {
          join(web, 3, 4);
          web.getXmlFragment(field).insert(4, [paragraph(written)]);
          join(web, 1, 2);
        },
      });
      expect(finish(scenario)).toEqual([`Alpha${left}`, "Omegaone more", written]);
    }
  });

  // The texts compared mark each unit that is matched already. When U+FFFF and U+FFFE were the marks, whatever a page held,
  // the text that stays here went beside one of the two, and stayed beside a hyphen.
  test.each<[string, (mark: string) => { source: string; other: string; typed: string; written: string }, (mark: string) => string]>([
    [
      "a short hidden line stays, though the browser typed its letters after a line it moved",
      (mark) => ({ source: `${mark}Milk`, other: "Call the dentist", typed: "Milk", written: "one more" }),
      (mark) => `${mark}Milk`,
    ],
    [
      "one letter after the hidden line stays, though a new line ends with it",
      (mark) => ({ source: "Call the dentist 5", other: "Call the dentist", typed: "", written: `Call the dentist ${mark}5` }),
      () => "5",
    ],
    [
      "a space before it stays too, though the new line has one left over",
      (mark) => ({ source: "9 Call the dentist", other: "one more", typed: "", written: `Call the dentist ${mark}5` }),
      () => "9 ",
    ],
  ])("one character of the text counts for one, U+FFFE and U+FFFF too: %s", (_, texts, left) => {
    for (const mark of ["-", "\uFFFE", "\uFFFF"]) {
      const { source, other, typed, written } = texts(mark);
      const scenario = scene({
        source,
        removed: "the iPad",
        body: (doc) => doc.getXmlFragment(field).insert(4, [paragraph(other)]),
        browser: (web) => {
          join(web, 3, 4);
          if (typed) typeAt(web, 3, 5 + other.length, typed);
          web.getXmlFragment(field).insert(4, [paragraph(written)]);
          join(web, 1, 2);
        },
      });
      expect(finish(scenario)).toEqual([`Alpha${left(mark)}`, `Omega${other}${typed}`, written]);
    }
  });

  // The repair compares texts joined with two characters none of them holds. A page can hold every one there is.
  describe("the browser moved the text and wrote every UTF-16 code unit there is elsewhere, but for", () => {
    test.each<[string, number[], boolean]>([
      ["none: nothing can stand between the texts, so nothing counts as seen, and the copy stays", [], true],
      ["one, U+0000: the two are never the same character, so the copy stays", [0], true],
      ["one, U+FFFF: the same", [0xffff], true],
      ["two: these stand between the texts, and the copy settles", [0, 1], false],
    ])("%s", (_, missing, stays) => {
      const every = everyUnitBut(missing);
      const scenario = scene({
        source: sentence,
        browser: (web) => {
          collectSomething(web);
          web.getXmlFragment(field).insert(3, [paragraph(every)]);
          join(web, 1, 2);
        },
      });
      within(20_000, () => pull(scenario.device, scenario.server));
      const shown = finish(scenario).map((text) => (text === every ? "every character" : text));
      expect(shown).toEqual(["Alpha", `ab${sentence}${stays ? sentence : ""}`, "every character"]);
    }, 60_000);
  });

  test("the browser typed a word of the text elsewhere: a shared word is not the text", () => {
    const scenario = scene({
      source: "with care",
      removed: "the iPad",
      browser: (web) => {
        typeAt(web, 3, 5, ", within limits");
        join(web, 1, 2);
      },
    });
    expect(finish(scenario)).toEqual(["Alphawith care", "Omega, within limits"]);
  });

  test("it stays for good: the next read, which brings nothing collected, does not settle it", () => {
    const scenario = scene({ source: "XYZ", removed: "the iPad", browser: (web) => join(web, 1, 2) });
    const { server, web, device } = scenario;
    pull(device, server);
    expect(blocks(device.doc)).toEqual(["AlphaXYZ", "Omega"]);
    for (const word of [" one", " two"]) {
      send(server, web);
      typeAt(web, blocks(web).indexOf("Omega" + (word === " two" ? " one" : "")), word === " two" ? 9 : 5, word);
      send(web, server);
      pull(device, server);
      expect(blocks(device.doc)[0]).toBe("AlphaXYZ");
    }
    expect(finish(scenario)).toEqual(["AlphaXYZ", "Omega one two"]);
  });

  for (const split of [false, true])
    test(`it stays for good, ${split ? "and so does a copy an Enter made of it" : "though the browser writes the same text elsewhere later"}`, () => {
      const scenario = scene({ source: sentence, removed: "the iPad", browser: (web) => join(web, 1, 2) });
      const { server, web, device } = scenario;
      pull(device, server);
      // Enter keeps the longer half in place: the shorter one, all of it the copy's, goes to a new paragraph.
      if (split) expect(apply(device.model, { type: "splitBlock", block: ref(device, 0), offset: 20 })).toMatchObject({ ok: true });
      const kept = split ? [`Alpha${sentence.slice(0, 15)}`, sentence.slice(15)] : [`Alpha${sentence}`];
      expect(blocks(device.doc)).toEqual([...kept, "Omega"]);
      send(server, web);
      typeAt(web, blocks(web).indexOf("Omega"), 5, sentence);
      send(web, server);
      // Two reads before the iPad sends: the tracker still knows at the second what it left at the first.
      pull(device, server);
      pull(device, server);
      expect(blocks(device.doc)).toEqual([...kept, `Omega${sentence}`]);
      expect(finish(scenario)).toEqual([...kept, `Omega${sentence}`]);
    });

  test("the tracker says which copies it left, and only those", () => {
    const { server, device } = scene({
      source: `${sentence} and 9 more`,
      removed: "the iPad",
      browser: (web) => {
        split(web, 2, sentence.length);
        join(web, 1, 2);
      },
    });
    /** The iPad's copy, a character at a time: its text and whether the tracker left it. */
    const copy = () => {
      const units: [string, boolean][] = [];
      for (let item = textAt(device.doc, 0)._start; item; item = item.right)
        if (!item.deleted && item.id.client === device.doc.clientID && item.content instanceof Y.ContentString)
          for (let k = 0; k < item.length; k++) units.push([item.content.str[k]!, device.tracker.leftUnseen(Y.createID(item.id.client, item.id.clock + k))]);
      return units;
    };
    expect(copy().some(([, left]) => left)).toBe(false);
    pull(device, server);
    expect(
      copy()
        .map(([character]) => character)
        .join(""),
    ).toBe(sentence);
    expect(copy().every(([, left]) => left)).toBe(true);
  });

  test("a copy a settle deleted is not one it left, though a later read before the send brings collected text", () => {
    const { server, web, device } = scene({ source: sentence, browser: (doc) => remove(doc, 2) });
    pull(device, server);
    expect(blocks(device.doc)).toEqual(["Alpha", "ab", "Omega"]);
    typeAt(web, 2, 5, " tmp");
    remove(web, 2);
    send(web, server);
    pull(device, server);
    expect(leftUnits(device)).toBe(0);
  });

  test("a left copy that an Enter moved is still reported, as its text is still there", () => {
    const scenario = scene({ source: sentence, removed: "the iPad", browser: (web) => join(web, 1, 2) });
    const { server, device } = scenario;
    pull(device, server);
    expect(leftUnits(device)).toBe(sentence.length);
    expect(apply(device.model, { type: "splitBlock", block: ref(device, 0), offset: 20 })).toMatchObject({ ok: true });
    expect(blocks(device.doc)).toEqual([`Alpha${sentence.slice(0, 15)}`, sentence.slice(15), "Omega"]);
    expect(leftUnits(device)).toBe(sentence.length);
    expect(finish(scenario)).toEqual([`Alpha${sentence.slice(0, 15)}`, sentence.slice(15), "Omega"]);
  });

  test("the iPad undid the join before the read, and redoes it after: the copy written again stays too", () => {
    const origin = base("Alpha", "ab", sentence, "Omega");
    const [server, web] = [replica(origin), replica(origin)];
    web.clientID = 20;
    const device = ipad(origin);
    pull(device, server);
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    send(device.doc, server);
    pull(device, server);
    const manager = new Y.UndoManager(device.doc.getXmlFragment(field), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    manager.undo();
    join(web, 1, 2);
    send(web, server);
    pull(device, server);
    expect([blocks(device.doc), leftUnits(device)]).toEqual([["Alpha", sentence, "Omega"], sentence.length]);
    manager.redo();
    expect(blocks(device.doc)).toEqual([`Alpha${sentence}`, "Omega"]);
    send(server, web);
    typeAt(web, blocks(web).indexOf("Omega"), 5, sentence);
    send(web, server);
    expect(finish({ server, web, device })).toEqual([`Alpha${sentence}`, `Omega${sentence}`]);
  });

  test("half of an emoji is never left behind, and does not count as a character of a stretch", () => {
    // The two emoji share their second code unit.
    const [party, other] = ["\u{1F389}", "\u{1F789}"];
    expect([party[1], party[0]]).toEqual([other[1], "\uD83C"]);
    const left = (word: string) => {
      const { server, web, device } = scene({
        source: `${party}${word}`,
        removed: "the iPad",
        browser: (doc) => {
          typeAt(doc, 3, 5, ` ${other}${word} and bread and butter`);
          join(doc, 1, 2);
        },
      });
      pull(device, server);
      send(device.doc, server);
      send(server, web);
      return agree(server, web, device.doc)![0];
    };
    // Seven characters and half an emoji are not eight.
    expect(left("Tomatoe")).toBe(`Alpha${party}Tomatoe`);
    expect(left("Tomatoes")).toBe(`Alpha${party}`);
  });
});

describe("a repair that settles nothing (`settle: false`)", () => {
  test("still notes which copies stay for good: a later repair keeps them, though the same words arrived before", () => {
    const start = base("Alpha", "Gamma line", "ab", "Omega");
    const server = replica(start);
    const device = ipad(start);
    device.tracker.serverHolds(Y.snapshot(server).sv, Y.snapshot(server).ds);
    const other = replica(start);
    other.getXmlFragment(field).insert(4, [paragraph("Gamma line")]);
    send(other, server);
    pull(device, server);
    const web = replica(Y.encodeStateAsUpdate(server));
    apply(device.model, { type: "backspaceAtBlockStart", block: ref(device, 1) });
    remove(server, 2);
    join(web, 2, 1);
    send(web, server);
    device.tracker.serverHolds(Y.snapshot(server).sv);
    send(server, device.doc);
    device.tracker.repair(Y.snapshot(server), { settle: false });
    pull(device, server);
    expect(blocks(device.doc)).toEqual(["AlphaGamma line", "Omega", "Gamma line"]);
  });

  test("notes the copies of text the iPad itself has hidden as well: the browser joined it into a paragraph the iPad deleted", () => {
    const start = base("Alpha", "ab", "Gamma line", "Omega");
    const server = replica(start);
    const web = replica(start);
    const device = ipad(start);
    device.tracker.serverHolds(Y.snapshot(server).sv, Y.snapshot(server).ds);
    apply(device.model, { type: "deleteBlock", block: ref(device, 1) });
    apply(device.model, { type: "backspaceAtBlockStart", block: ref(device, 1) });
    join(web, 1, 2);
    send(web, server);
    device.tracker.serverHolds(Y.snapshot(server).sv);
    send(server, device.doc);
    device.tracker.repair(Y.snapshot(server), { settle: false });
    pull(device, server);
    send(device.doc, server);
    expect(agree(server, device.doc)).toEqual(["AlphaGamma line", "Omega"]);
  });

  /** The iPad joined "ab" and `line` up, in two steps; the browser joined `line` to "ab" only, and `then` changed it. */
  const joinedFurther = (line: string, then: (web: Y.Doc, read: () => void) => void = () => undefined, bold = 0) => {
    const seed = replica(base("Alpha", "ab", line, "Omega"));
    seed.clientID = 2;
    if (bold) textAt(seed, 2).format(0, bold, { bold: {} });
    const start = Y.encodeStateAsUpdate(seed);
    const server = replica(start);
    const web = replica(start);
    const device = ipad(start);
    device.tracker.serverHolds(Y.snapshot(server).sv, Y.snapshot(server).ds);
    apply(device.model, { type: "backspaceAtBlockStart", block: ref(device, 1) });
    apply(device.model, { type: "backspaceAtBlockStart", block: ref(device, 1) });
    web.transact(() => {
      textAt(web, 1).applyDelta([{ retain: 2 }, ...textAt(web, 2).toDelta()]);
      remove(web, 2);
    });
    const read = () => {
      send(web, server);
      device.tracker.serverHolds(Y.snapshot(server).sv);
      send(server, device.doc);
    };
    then(web, read);
    read();
    device.tracker.repair(Y.snapshot(server), { settle: false });
    const waiting = blocks(device.doc);
    return { server, device, waiting };
  };

  test.each([0, "Gamma".length])("deletes the copy of a line that it wrote again itself, from where the iPad had hidden it: the line shows once (%i bold)", (bold) => {
    const { server, device, waiting } = joinedFurther("Gamma line", undefined, bold);
    expect(waiting).toEqual(["AlphaabGamma line", "Omega"]);
    send(device.doc, server);
    pull(device, server);
    expect(agree(server, device.doc)).toEqual(["AlphaabGamma line", "Omega"]);
  });

  test("keeps it when it wrote only a part again, or a line too short to tell: that shows twice until a repair that settles", () => {
    const cut = (web: Y.Doc) => textAt(web, 1).delete("abGamma".length, " line".length);
    const cutAndTyped = (web: Y.Doc) => {
      cut(web);
      textAt(web, 1).insert("abGamma".length, "Gamma");
    };
    for (const [line, then, left] of [
      ["Gamma line", cut, "Gamma"],
      // As many characters found as the line has, but five of them twice.
      ["Gamma line", cutAndTyped, "GammaGamma"],
      ["Tea", undefined, "Tea"],
    ] as const) {
      const { server, device, waiting } = joinedFurther(line, then);
      expect(waiting).toEqual([`Alphaab${left}${line}`, "Omega"]);
      pull(device, server);
      expect(blocks(device.doc)).toEqual([`Alphaab${left}`, "Omega"]);
    }
  });

  test.each<[string, (web: Y.Doc, read: () => void) => void]>([
    [
      "the browser typed its end again after the iPad had read it",
      (web, read) => {
        read();
        textAt(web, 1).delete("abGamma".length, " line".length);
        textAt(web, 1).insert("abGamma".length, " line");
      },
    ],
    [
      "the browser typed its start again",
      (web) => {
        textAt(web, 1).delete("ab".length, "Gamma".length);
        textAt(web, 1).insert("ab".length, "Gamma");
      },
    ],
    [
      "another browser typed its end again",
      (web) => {
        const other = replica(Y.encodeStateAsUpdate(web));
        textAt(other, 1).delete("abGamma".length, " line".length);
        textAt(other, 1).insert("abGamma".length, " line");
        send(other, web);
      },
    ],
  ])("keeps it when the browser's line was not written in one go: that shows twice until a repair that settles (%s)", (_how, then) => {
    const { server, device, waiting } = joinedFurther("Gamma line", then);
    expect(waiting).toEqual(["AlphaabGamma lineGamma line", "Omega"]);
    pull(device, server);
    expect(blocks(device.doc)).toEqual(["AlphaabGamma line", "Omega"]);
  });

  test("keeps it when it wrote the line again in another one: a tab that has not read that one deletes it, and the line is still there", () => {
    const start = base("Alpha", "ab", "Keep", "Gamma line", "Omega");
    const [server, web, tab] = [replica(start), replica(start), replica(start)];
    const device = ipad(start);
    device.tracker.serverHolds(Y.snapshot(server).sv, Y.snapshot(server).ds);
    apply(device.model, { type: "backspaceAtBlockStart", block: ref(device, 3) });
    apply(device.model, { type: "backspaceAtBlockStart", block: ref(device, 1) });
    web.transact(() => {
      textAt(web, 1).insert("ab".length, "Gamma line");
      remove(web, 3);
    });
    send(web, server);
    device.tracker.serverHolds(Y.snapshot(server).sv);
    send(server, device.doc);
    device.tracker.repair(Y.snapshot(server), { settle: false });
    expect(blocks(device.doc)).toEqual(["AlphaabGamma line", "KeepGamma line", "Omega"]);
    send(device.doc, server);
    remove(tab, 0);
    send(tab, server);
    pull(device, server);
    expect(agree(server, device.doc)).toEqual(["KeepGamma line", "Omega"]);
  });
});

test("a repair goes by the state it is given: typing in it is copied, and typing it holds as deleted is given up for good", () => {
  const start = base("Alpha", "Beta line", "Omega");
  const copied = (deleted: boolean) => {
    const server = replica(start);
    const web = replica(start);
    const device = ipad(start);
    device.tracker.serverHolds(Y.snapshot(server).sv, Y.snapshot(server).ds);
    apply(device.model, { type: "backspaceAtBlockStart", block: ref(device, 1) });
    typeAt(web, 1, "Beta line".length, " theirs");
    send(web, server);
    send(server, device.doc);
    // A browser deleted the word and the server lost that: the state the iPad knew holds the deletion, the server does not.
    const known = replica(Y.encodeStateAsUpdate(server));
    if (deleted) textAt(known, 1).delete("Beta line".length, " theirs".length);
    device.tracker.repair(Y.snapshot(known), { settle: false });
    pull(device, server);
    send(device.doc, server);
    return blocks(server);
  };
  expect(copied(false)).toEqual(["AlphaBeta line theirs", "Omega"]);
  expect(copied(true)).toEqual(["AlphaBeta line", "Omega"]);
});

describe("a copy whose text the server shows, or that nothing can be hiding, settles", () => {
  test("the browser's copy is shown and other text of the browser arrives collected", () => {
    const scenario = scene({
      source: sentence,
      browser: (web) => {
        collectSomething(web);
        join(web, 1, 2);
      },
    });
    expect(finish(scenario)).toEqual(["Alpha", `ab${sentence}`]);
  });

  test("the browser deleted the paragraph and nothing arrived collected: delete wins", () => {
    expect(finish(scene({ source: sentence, browser: (web) => remove(web, 2) }))).toEqual(["Alpha", "ab", "Omega"]);
  });

  test("the same where the page already held collected text when the iPad opened it: only what arrives counts", () => {
    const body = (doc: Y.Doc) => {
      doc.getXmlFragment(field).insert(4, [paragraph("old text")]);
      remove(doc, 4);
    };
    expect(finish(scene({ source: sentence, body, browser: (web) => remove(web, 2) }))).toEqual(["Alpha", "ab", "Omega"]);
  });

  test("the same where an earlier read brought the collected text: only what arrives with the deletion counts", () => {
    expect(finish(scene({ source: sentence, earlier: collectSomething, browser: (web) => remove(web, 2) }))).toEqual(["Alpha", "ab"]);
  });

  for (const other of ["Eggs", "Call the dentist"])
    test(`a short text the browser joined into a paragraph along with ${other === "Eggs" ? "another" : "a longer one, most of what it wrote there"}: the two arrive as one insertion, and both are seen`, () => {
      const scenario = scene({
        source: "Milk",
        body: (doc) => doc.getXmlFragment(field).insert(3, [paragraph(other)]),
        browser: (web) => {
          typeAt(web, 4, 5, " tmp");
          remove(web, 4);
          join(web, 1, 2);
          join(web, 1, 2);
        },
      });
      expect(finish(scenario)).toEqual(["Alpha", `abMilk${other}`]);
    });

  test("a short text the browser moved into a paragraph of its own, out of one both devices split: it is seen", () => {
    const origin = base("Alpha", "Bread Milk", "Omega", "last");
    const [server, web] = [replica(origin), replica(origin)];
    web.clientID = 20;
    const device = ipad(origin);
    pull(device, server);
    expect(apply(device.model, { type: "splitBlock", block: ref(device, 1), offset: 6 })).toMatchObject({ ok: true });
    split(web, 1, 6);
    typeAt(web, 4, 4, " tmp");
    remove(web, 4);
    send(web, server);
    // Both new paragraphs stay, as a settle takes text only.
    expect(finish({ server, web, device })).toEqual(["Alpha", "Bread ", "Milk", "", "Omega"]);
  });

  test("text deleted beside it, or an equal paragraph deleted elsewhere, in an earlier read: neither is what the browser moved now", () => {
    for (const [source, extra, before] of [
      ["Oat Milk", undefined, (web: Y.Doc) => textAt(web, 2).delete(0, 4)],
      ["Milk", "Milk", (web: Y.Doc) => remove(web, 4)],
    ] as const) {
      const scenario = scene({
        source,
        body: (doc) => (extra ? doc.getXmlFragment(field).insert(4, [paragraph(extra)]) : undefined),
        earlier: before,
        browser: (web) => {
          collectSomething(web);
          join(web, 1, 2);
        },
      });
      expect(finish(scenario)).toEqual(["Alpha", "abMilk"]);
    }
  });

  for (const [end, source, other, shown, left] of [
    [
      "end",
      " lines goes on and then it ends",
      "At first the first of the lines goes on",
      "At first the first of the lines goes on and then it ends",
      " lines goes on",
    ],
    [
      "start",
      "At first the first of the",
      " first of the lines goes on and then it ends",
      "At first the first of the lines goes on and then it ends",
      " first of the",
    ],
  ] as const)
    test(`text of which the ${end === "end" ? "start" : "end"} is shown once for two paragraphs: the longer one takes that, and the ${end} left over is seen all the same`, () => {
      const scenario = scene({
        source,
        body: (doc) => doc.getXmlFragment(field).insert(4, [paragraph(other)]),
        browser: (web) => {
          web.getXmlFragment(field).insert(5, [paragraph(shown)]);
          remove(web, 4);
          collectSomething(web);
          remove(web, 2);
        },
      });
      expect(finish(scenario)).toEqual(["Alpha", `ab${left}`, shown]);
    });

  test("an equal paragraph moved as well, so that the text shows twice: each stands for one, and both are seen", () => {
    const scenario = scene({
      source: sentence,
      body: (doc) => doc.getXmlFragment(field).insert(4, [paragraph(sentence), paragraph("last")]),
      browser: (web) => {
        typeAt(web, 5, 4, " tmp");
        remove(web, 5);
        join(web, 3, 4);
        join(web, 1, 2);
      },
    });
    expect(finish(scenario)).toEqual(["Alpha", `ab${sentence}`, `Omega${sentence}`]);
  });

  test("the browser typed between its first letters: what it wrote there is found by the order it was written in, beside the longer stretch", () => {
    const scenario = scene({
      source: sentence,
      browser: (web) => {
        collectSomething(web);
        join(web, 1, 2);
        for (const at of [2, 1]) typeAt(web, 1, 2 + at, "-");
      },
    });
    expect(finish(scenario)).toEqual(["Alpha", `ab${sentence[0]}-${sentence[1]}-${sentence.slice(2)}`]);
  });

  test("past the bound on what is compared nothing is: the copy stays beside the browser's", () => {
    const scenario = scene({
      source: sentence,
      body: (doc) => doc.getXmlFragment(field).insert(4, [paragraph("x".repeat(200_001))]),
      browser: (web) => {
        remove(web, 4);
        collectSomething(web);
        join(web, 1, 2);
      },
    });
    expect(finish(scenario)).toEqual(["Alpha", `ab${sentence}${sentence}`]);
  });

  for (const [source, left] of [
    ["Tomatoes", ""],
    ["Tomatos", "Tomatos"],
  ] as const) {
    test(`${source.length} characters shown inside a longer stretch of new typing, other text collected: ${left ? "too few to tell, the copy stays" : "seen, the copy goes"}`, () => {
      const scenario = scene({
        source,
        browser: (web) => {
          collectSomething(web);
          join(web, 1, 2);
          typeAt(web, 1, 2 + source.length, " and bread and butter");
        },
      });
      expect(finish(scenario)).toEqual(["Alpha", `ab${source} and bread and butter${left}`]);
    });
  }
});

// The app builds a page from its body, then the rows the server has, then its own unsent ones, and settles nothing it
// finds there (the editor README, "As built"). A build that replays them in the order they were stored sees the move and
// the deletion of its source before any repair: whatever settles then, or at the next read, goes by the same rule.
describe("a build that replays the iPad's join and then the stored read, which it repairs against", () => {
  /** `went` is where the browser put the text: into a paragraph gone by then, nowhere, or where it shows, other text collected. */
  function rebuilt(went: "hidden" | "nowhere" | "shown", onEmpty = false) {
    const hidden = went === "hidden";
    const seed = replica(base("Alpha", "ab", sentence, "Omega", "written and removed before"));
    remove(seed, 4);
    const body = Y.encodeStateAsUpdate(seed);
    const server = replica(body);
    const web = replica(body);
    web.clientID = 20;
    if (hidden) remove(server, 1);
    const stored = Y.encodeStateAsUpdate(server);
    const live = ipad(stored);
    expect(apply(live.model, { type: "joinBlocks", block: ref(live, 0), next: ref(live, 1) })).toMatchObject({ ok: true });
    if (hidden) join(web, 1, 2);
    else if (went === "nowhere") remove(web, 1);
    else {
      collectSomething(web);
      join(web, 0, 1);
    }
    send(web, server);
    const read = Y.encodeStateAsUpdate(server, Y.encodeStateVector(replica(stored)));

    const device = ipad(onEmpty ? Y.encodeStateAsUpdate(new Y.Doc()) : stored);
    if (onEmpty) Y.applyUpdate(device.doc, stored);
    const opened = Y.snapshot(replica(stored));
    device.tracker.serverHolds(opened.sv, opened.ds);
    for (const row of live.written) device.tracker.replay(row, () => Y.applyUpdate(device.doc, row));
    Y.applyUpdate(device.doc, read);
    const known = Y.snapshot(server);
    device.tracker.serverHolds(known.sv, known.ds);
    device.tracker.repair(known);
    return finish({ server, web, device });
  }

  // The app makes its tracker on an empty document and applies the body after; a session's follows one that has it.
  for (const onEmpty of [false, true]) {
    const made = onEmpty ? "made before the body" : "made on the body";
    test(`the browser's copy arrived collected: the iPad's stays (a tracker ${made})`, () => {
      expect(rebuilt("hidden", onEmpty)).toEqual([`Alpha${sentence}`, "Omega"]);
    });

    test(`the browser deleted the paragraph the iPad joined, and nothing arrived collected but what the body held: delete wins (a tracker ${made})`, () => {
      expect(rebuilt("nowhere", onEmpty)).toEqual(["Alpha", sentence, "Omega"]);
    });

    test(`the browser's copy is shown and other text of it arrived collected: the iPad's goes (a tracker ${made})`, () => {
      expect(rebuilt("shown", onEmpty)).toEqual(["Alphaab", sentence]);
    });
  }
});

/**
 * A page opened again applies what the server holds first, and takes the moves its own rows made from a tracker that saw
 * them in the order they were stored (`takeOwnMoves`; the app's `openTracked`).
 */
describe("own moves taken from a tracker that applied the same rows in another order", () => {
  /** The iPad joins the source into "Alpha" and so does the browser; each order of the iPad's row and the read, one tracker. */
  function both(browser: (web: Y.Doc) => void) {
    const stored = base("Alpha", sentence, "Omega");
    const server = replica(stored);
    const web = replica(stored);
    web.clientID = 20;
    const live = ipad(stored);
    expect(apply(live.model, { type: "joinBlocks", block: ref(live, 0), next: ref(live, 1) })).toMatchObject({ ok: true });
    browser(web);
    send(web, server);
    const read = Y.encodeStateAsUpdate(server, Y.encodeStateVector(replica(stored)));
    const known = Y.snapshot(server);
    const opened = (first: "the read" | "the row") => {
      const device = ipad(stored);
      const start = Y.snapshot(replica(stored));
      device.tracker.serverHolds(start.sv, start.ds);
      const rows = [
        () => Y.applyUpdate(device.doc, read),
        () => live.written.forEach((row) => device.tracker.replay(row, () => Y.applyUpdate(device.doc, row))),
      ];
      for (const apply of first === "the read" ? rows : rows.reverse()) apply();
      device.tracker.serverHolds(known.sv, known.ds);
      return device;
    };
    return { known, page: opened("the read"), asStored: opened("the row") };
  }

  test("a line both joined shows once: with the read first the join finds its line gone, and its copy stayed", () => {
    const alone = both((web) => join(web, 0, 1));
    alone.page.tracker.repair(alone.known);
    expect(blocks(alone.page.doc)).toEqual([`Alpha${sentence}${sentence}`, "Omega"]);
    const { known, page, asStored } = both((web) => join(web, 0, 1));
    page.tracker.takeOwnMoves(asStored.tracker);
    page.tracker.repair(known);
    expect(blocks(page.doc)).toEqual([`Alpha${sentence}`, "Omega"]);
  });

  test("nothing settles before a read says so, and it is settled at the first one that does", () => {
    const { known, page, asStored } = both((web) => join(web, 0, 1));
    page.tracker.takeOwnMoves(asStored.tracker);
    page.tracker.repair(known, { settle: false });
    expect(blocks(page.doc)).toEqual([`Alpha${sentence}${sentence}`, "Omega"]);
    page.tracker.repair(known);
    expect(blocks(page.doc)).toEqual([`Alpha${sentence}`, "Omega"]);
  });

  test("what someone typed into the line comes to the copy once", () => {
    const { known, page, asStored } = both((web) => typeAt(web, 1, 4, " and more"));
    page.tracker.takeOwnMoves(asStored.tracker);
    page.tracker.repair(known);
    expect(blocks(page.doc)).toEqual([`Alpha${sentence.slice(0, 4)} and more${sentence.slice(4)}`, "Omega"]);
    page.tracker.repair(known);
    expect(blocks(page.doc)).toEqual([`Alpha${sentence.slice(0, 4)} and more${sentence.slice(4)}`, "Omega"]);
  });
});

describe("what is not a character (a hard break, a mention) in the text both devices moved", () => {
  /** The source is "Beta line", a node, "Gamma line": the iPad joins it into "ab", and so does the browser. */
  function withNode(kind: "hardBreak" | "userMention", collected: boolean) {
    const seed = replica(base("Alpha", "ab", ["Beta line", "Gamma line"], "Omega"));
    seed.clientID = 2;
    const node = new Y.XmlElement(kind);
    if (kind === "userMention") for (const [name, value] of Object.entries({ userId: "u1", name: "Ada" })) node.setAttribute(name, value);
    (seed.getXmlFragment(field).get(2) as Y.XmlElement).insert(1, [node]);
    const origin = Y.encodeStateAsUpdate(seed);
    const server = replica(origin);
    const web = replica(origin);
    web.clientID = 20;
    const device = ipad(origin);
    pull(device, server);
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 1), next: ref(device, 2) })).toMatchObject({ ok: true });
    web.transact(() => {
      if (collected) collectSomething(web);
      const [into, from] = [1, 2].map((at) => web.getXmlFragment(field).get(at) as Y.XmlElement) as [Y.XmlElement, Y.XmlElement];
      into.insert(
        into.length,
        from.toArray().map((child) => child.clone() as Y.XmlText | Y.XmlElement),
      );
      remove(web, 2);
    });
    send(web, server);
    const text = finish({ server, web, device });
    const nodes = (server.getXmlFragment(field).get(1) as Y.XmlElement).toArray().filter((child) => child instanceof Y.XmlElement);
    return { text, nodes: nodes.map((child) => child.nodeName) };
  }

  for (const kind of ["hardBreak", "userMention"] as const)
    for (const collected of [true, false])
      test(`a ${kind}, ${collected ? "other text collected: the tracker is not sure of it" : "nothing collected: a settle deletes only characters"}, so its copy stays beside the browser's, and the characters around it settle`, () => {
        expect(withNode(kind, collected)).toEqual({ text: ["Alpha", "abBeta lineGamma line", ...(collected ? [] : ["Omega"])], nodes: [kind, kind] });
      });

  test("an embed never comes to it: the model refuses to join a paragraph that holds one", () => {
    const seed = replica(base("Alpha", "Beta line"));
    textAt(seed, 1).insertEmbed(4, { image: "x" });
    const device = ipad(Y.encodeStateAsUpdate(seed));
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: false });
  });
});

/** What the rule gives up, each with how it ends today (the editor README, "Limits"). The first four lose text, whole or in part. */
describe("LIMITS of the rule", () => {
  test("LIMIT: the browser cut the text in one save and pasted it later into a paragraph gone by then: the cut read as a deletion, and the copy settled, before anything was collected", () => {
    const scenario = scene({
      source: sentence,
      removed: "the iPad",
      earlier: (web) => textAt(web, 2).delete(0, sentence.length),
      browser: (web) => typeAt(web, 1, 2, sentence),
    });
    // Wanted: [`Alpha${sentence}`, "", "Omega"], which no read tells from a deletion.
    expect(finish(scenario).join("\n")).not.toContain(sentence);
  });

  test("LIMIT: the browser pasted the text into a paragraph gone by then in one save and deleted the original in a later one: what was collected came before the read that deletes the source", () => {
    const scenario = scene({
      source: sentence,
      removed: "the iPad",
      earlier: (web) => typeAt(web, 1, 2, sentence),
      browser: (web) => remove(web, 2),
    });
    // Wanted: [`Alpha${sentence}`, "Omega"].
    expect(finish(scenario).join("\n")).not.toContain(sentence);
  });

  test("LIMIT: the browser cut a similar text in one save and pasted it in the one that hides this: it stands for this one, which goes", () => {
    const scenario = scene({
      source: "Call the dentist about Anna",
      removed: "the iPad",
      body: (doc) => doc.getXmlFragment(field).insert(4, [paragraph("Call the dentist about Ben")]),
      earlier: (web) => remove(web, 4),
      browser: (web) => {
        typeAt(web, 3, 5, "Call the dentist about Ben");
        join(web, 1, 2);
      },
    });
    // Wanted: "AlphaCall the dentist about Anna".
    expect(finish(scenario)).toEqual(["AlphaAnna", "OmegaCall the dentist about Ben"]);
  });

  test("LIMIT: a new paragraph holds the whole of a short hidden one, which is more than half of it: the hidden one goes", () => {
    const scenario = scene({
      source: "Milk",
      removed: "the iPad",
      browser: (web) => {
        web.getXmlFragment(field).insert(4, [paragraph("Milk 2x")]);
        join(web, 1, 2);
      },
    });
    // Wanted: ["AlphaMilk", "Omega", "Milk 2x"].
    expect(finish(scenario)).toEqual(["Alpha", "Omega", "Milk 2x"]);
  });

  test("LIMIT: a whole equal run is a text node's, not the paragraph's: the text after a mention goes for the same after another in a new paragraph", () => {
    const mention = (name: string) => {
      const node = new Y.XmlElement("userMention");
      for (const [key, value] of Object.entries({ userId: name, name })) node.setAttribute(key, value);
      return node;
    };
    /** `before`, a mention, `after`: three nodes of one paragraph. */
    const withMention = (before: string, name: string, after: string) => {
      const node = paragraph(before);
      const text = new Y.XmlText();
      text.insert(0, after);
      node.insert(1, [mention(name), text]);
      return node;
    };
    const names = (doc: Y.Doc, block: number) =>
      (doc.getXmlFragment(field).get(block) as Y.XmlElement)
        .toArray()
        .flatMap((child) => (child instanceof Y.XmlElement ? [child.getAttribute("name")] : []));
    // "Beta" takes the text: a join of a mention into the page's first paragraph has a fault of its own.
    const seed = replica(base("Alpha", "Beta ", "ab", "Omega"));
    seed.clientID = 2;
    seed.getXmlFragment(field).insert(3, [withMention("Buy milk ", "Anna", " at 5")]);
    const origin = Y.encodeStateAsUpdate(seed);
    const [server, web] = [replica(origin), replica(origin)];
    web.clientID = 20;
    const device = ipad(origin);
    pull(device, server);
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 2) })).toMatchObject({ ok: true });
    send(device.doc, server);
    pull(device, server);
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 1), next: ref(device, 2) })).toMatchObject({ ok: true });
    web.getXmlFragment(field).insert(5, [withMention("Meet ", "Ben", " at 5")]);
    // Backspace: the paragraph's nodes written again in the one that is gone on the server.
    web.transact(() => {
      const [into, from] = [2, 3].map((at) => web.getXmlFragment(field).get(at) as Y.XmlElement) as [Y.XmlElement, Y.XmlElement];
      into.insert(
        into.length,
        from.toArray().map((child) => child.clone() as Y.XmlText | Y.XmlElement),
      );
      remove(web, 3);
    });
    send(web, server);
    // `blocks` leaves the mentions out. Wanted: "Beta Buy milk @Anna at 5", all of it.
    expect(finish({ server, web, device })).toEqual(["Alpha", "Beta Buy milk ", "Omega", "Meet  at 5"]);
    expect([1, 3].map((block) => names(server, block))).toEqual([["Anna"], ["Ben"]]);
  });

  test("LIMIT: the iPad joined two similar lines, the browser hid the one and typed in the other: they are paired crosswise, which tears the hidden one, though no character is lost", () => {
    const [anna, ben] = ["Call the dentist about Anna", "Call the dentist about Ben"];
    const origin = base("Alpha", "ab", anna, "Omega", ben);
    const [server, web] = [replica(origin), replica(origin)];
    web.clientID = 20;
    const device = ipad(origin);
    pull(device, server);
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    send(device.doc, server);
    pull(device, server);
    for (const at of [0, 1]) expect(apply(device.model, { type: "joinBlocks", block: ref(device, at), next: ref(device, at + 1) })).toMatchObject({ ok: true });
    join(web, 3, 4);
    typeAt(web, 3, 5 + "Call the dentist".length, " again");
    join(web, 1, 2);
    send(web, server);
    // Wanted: [`Alpha${anna}`, "OmegaCall the dentist again about Ben"].
    expect(finish({ server, web, device })).toEqual(["Alphabout Anna", "OmegaCall the dentist again about BenCall the dentist"]);
  });

  test("LIMIT: a short text shown inside new typing while other text arrives collected: it shows twice", () => {
    const scenario = scene({
      source: "Milk",
      browser: (web) => {
        collectSomething(web);
        join(web, 1, 2);
        typeAt(web, 1, 6, " and bread and butter");
      },
    });
    expect(finish(scenario)).toEqual(["Alpha", "abMilk and bread and butterMilk"]);
  });

  test("LIMIT: the browser deleted the paragraph on purpose while other text of it arrives collected: the iPad's copy brings the text back", () => {
    const scenario = scene({
      source: sentence,
      browser: (web) => {
        collectSomething(web);
        remove(web, 2);
      },
    });
    expect(finish(scenario)).toEqual(["Alpha", `ab${sentence}`]);
  });
});
