import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { agree, apply, base, blocks, field, ipad, pull, ref, replica, send, typeAt } from "./moves-fixture";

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

  test("half of an emoji is never left behind: a pair of code units is decided as one", () => {
    // The two emoji share their second code unit, and the text shown is eight code units long with it.
    const [party, other] = ["\u{1F389}", "\u{1F789}"];
    expect([party[1], party[0]]).toEqual([other[1], "\uD83C"]);
    const { server, web, device } = scene({
      source: `${party}Tomatoe`,
      removed: "the iPad",
      browser: (doc) => {
        typeAt(doc, 3, 5, ` ${other}Tomatoe and bread and butter`);
        join(doc, 1, 2);
      },
    });
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    const [first] = agree(server, web, device.doc)!;
    expect(first).toBe(`Alpha${party}`);
  });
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
  function rebuilt(hidden: boolean) {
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
    else remove(web, 1);
    send(web, server);
    const read = Y.encodeStateAsUpdate(server, Y.encodeStateVector(replica(stored)));

    const device = ipad(stored);
    const opened = Y.snapshot(replica(stored));
    device.tracker.serverHolds(opened.sv, opened.ds);
    for (const row of live.written) device.tracker.replay(row, () => Y.applyUpdate(device.doc, row));
    Y.applyUpdate(device.doc, read);
    const known = Y.snapshot(server);
    device.tracker.serverHolds(known.sv, known.ds);
    device.tracker.repair(known);
    return finish({ server, web, device });
  }

  test("the browser's copy arrived collected: the iPad's stays", () => {
    expect(rebuilt(true)).toEqual([`Alpha${sentence}`, "Omega"]);
  });

  test("the browser deleted the paragraph the iPad joined, and nothing arrived collected but what the body held: delete wins", () => {
    expect(rebuilt(false)).toEqual(["Alpha", sentence, "Omega"]);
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

/** What the rule gives up, each with how it ends today (the editor README, "Limits"). None of them loses text but the first. */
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
