import { describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, DOCUMENT_REPAIR_ORIGIN, MoveTracker, type DocumentBinding } from "../src/index";
import { agree, apply, base, blocks, count, endOf, field, ipad, pull, ref, replica, send, strict, textOf, typeAt } from "./moves-fixture";

/**
 * The rules a repair rests on, each with the case that broke it in review and the thresholds on both sides:
 * - own text the server holds (read or acknowledged) never follows and never has its paragraph made again;
 * - another replica's change is a move only where a copy covers most of a node on each side, and delete wins is
 *   decided before any anchor is looked for;
 * - a copied node holds what it showed, and a text node of its own is never copied as a node.
 */

/** A paragraph of `value` as y-prosemirror writes one. */
function paragraph(value: string, name = "paragraph") {
  const node = new Y.XmlElement(name);
  const text = new Y.XmlText();
  text.insert(0, value);
  node.insert(0, [text]);
  return node;
}

/** An iPad with a fixed client ID, read once, so that what the server holds is known. */
function readIpad(origin: Uint8Array, server: Y.Doc, client?: number) {
  const device = ipad(origin);
  if (client !== undefined) {
    device.doc.clientID = client;
    device.tracker.addOwn(client);
  }
  pull(device, server);
  return device;
}

const insertAt = (model: DocumentBinding, block: number, offset: number, text: string) => {
  const target = model.project().blocks[block]!.ref;
  return apply(model, { type: "replaceText", range: { from: { block: target, offset }, to: { block: target, offset } }, text });
};

describe("own text the server holds is never brought back: delete wins, as on main", () => {
  /** The same steps with the tracker, and on a document that collects garbage without one (main's iPad). */
  for (const tracked of [true, false]) {
    const label = tracked ? "with the tracker" : "main, without a tracker";
    const start = (...paragraphs: string[]) => {
      const origin = base(...paragraphs);
      const server = replica(origin);
      const web = replica(origin);
      if (tracked) {
        const device = readIpad(origin, server);
        return { server, web, doc: device.doc, model: device.model, read: () => pull(device, server) };
      }
      const doc = replica(origin);
      return { server, web, doc, model: bindDocument(doc.getXmlFragment(field)), read: () => (send(server, doc), false) };
    };

    test(`a new paragraph the iPad sent, which the browser deletes before the iPad's next read, stays deleted (${label})`, () => {
      const { server, web, doc, model, read } = start("Alpha line");
      expect(apply(model, { type: "splitBlock", block: model.project().blocks[0]!.ref, offset: 10 })).toMatchObject({ ok: true });
      expect(insertAt(model, 1, 0, "unwanted line")).toMatchObject({ ok: true });
      send(doc, server);
      send(server, web);
      expect(blocks(web)).toEqual(["Alpha line", "unwanted line"]);
      web.getXmlFragment(field).delete(1, 1);
      send(web, server);
      expect(read()).toBe(false);
      send(doc, server);
      send(server, web);
      expect(agree(server, web, doc)).toEqual(["Alpha line"]);
    });

    test(`the browser deletes the sent text, then its empty paragraph, in one read: both stay deleted (${label})`, () => {
      const { server, web, doc, model, read } = start("Alpha line");
      apply(model, { type: "splitBlock", block: model.project().blocks[0]!.ref, offset: 10 });
      insertAt(model, 1, 0, "unwanted line");
      send(doc, server);
      send(server, web);
      ((web.getXmlFragment(field).get(1) as Y.XmlElement).get(0) as Y.XmlText).delete(0, 13);
      web.getXmlFragment(field).delete(1, 1);
      send(web, server);
      read();
      send(doc, server);
      send(server, web);
      expect(agree(server, web, doc)).toEqual(["Alpha line"]);
    });

    test(`the browser cuts the sent paragraph in one read and pastes it in the next: it shows once (${label})`, () => {
      const { server, web, doc, model, read } = start("Alpha line");
      apply(model, { type: "splitBlock", block: model.project().blocks[0]!.ref, offset: 10 });
      insertAt(model, 1, 0, "moved sentence");
      send(doc, server);
      send(server, web);
      web.getXmlFragment(field).delete(1, 1);
      send(web, server);
      read();
      send(doc, server);
      send(server, web);
      web.getXmlFragment(field).insert(0, [paragraph("moved sentence")]);
      send(web, server);
      read();
      send(doc, server);
      send(server, web);
      expect(agree(server, web, doc)).toEqual(["moved sentence", "Alpha line"]);
    });

    test(`the browser deletes a sent paragraph while the iPad types more into it: the typing goes with it (${label})`, () => {
      // The paragraph holds only the iPad's own text, which the browser saw: it was deleted with text it had.
      const { server, web, doc, model, read } = start("Alpha line");
      apply(model, { type: "splitBlock", block: model.project().blocks[0]!.ref, offset: 10 });
      insertAt(model, 1, 0, "sent line");
      send(doc, server);
      read();
      send(server, web);
      expect(insertAt(model, 1, 9, " typed after")).toMatchObject({ ok: true });
      web.getXmlFragment(field).delete(1, 1);
      send(web, server);
      read();
      send(doc, server);
      send(server, web);
      expect(agree(server, web, doc)).toEqual(["Alpha line"]);
    });

    test(`typing the iPad sent into an empty paragraph, which the browser then deletes, stays deleted (${label})`, () => {
      const { server, web, doc, model, read } = start("Alpha line", "");
      insertAt(model, 1, 0, "second thoughts");
      send(doc, server);
      send(server, web);
      web.getXmlFragment(field).delete(1, 1);
      send(web, server);
      read();
      send(doc, server);
      send(server, web);
      expect(agree(server, web, doc)).toEqual(["Alpha line"]);
    });
  }

  test("an acknowledgment holds the text at once, without a read: a rebuild and the live tracker agree", () => {
    const origin = base("Alpha line");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    apply(device.model, { type: "splitBlock", block: ref(device, 0), offset: 10 });
    insertAt(device.model, 1, 0, "acked line");
    const row = Y.encodeStateAsUpdate(device.doc, Y.encodeStateVector(server));
    // Typing into a new paragraph asks for a read before it leaves; once acknowledged, it no longer does.
    expect(device.tracker.unsettled()).toBe(true);
    send(device.doc, server);
    device.tracker.acknowledged(row);
    expect(device.tracker.unsettled()).toBe(false);
    send(server, web);
    web.getXmlFragment(field).delete(1, 1);
    send(web, server);
    // The read applies the deletion without telling the tracker first: the acknowledgment alone holds the text.
    send(server, device.doc);
    expect(device.tracker.repair(Y.snapshot(server))).toBe(false);
    send(device.doc, server);
    expect(agree(server, device.doc)).toEqual(["Alpha line"]);
  });

  test("typing into a paragraph that holds text the server holds needs no read", () => {
    const origin = base("Alpha line");
    const server = replica(origin);
    const device = readIpad(origin, server);
    insertAt(device.model, 0, 10, " more");
    expect(device.tracker.unsettled()).toBe(false);
  });
});

describe("another replica's change is a move only where a copy covers most of a node on each side", () => {
  test("the browser deletes the paragraph the iPad types in and writes an unrelated one sharing four characters: that is no move, and the typing goes with the deleted paragraph", () => {
    const origin = base("The old plan is cancelled", "Budget");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    insertAt(device.model, 0, 25, " ITYPED");
    web.transact(() => {
      web.getXmlFragment(field).delete(0, 1);
      web.getXmlFragment(field).insert(1, [paragraph("The new budget is final")]);
    });
    send(web, server);
    expect(pull(device, server)).toBe(false);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Budget", "The new budget is final"]);
  });

  test("a copy covering exactly half of the deleted node is not a move", () => {
    const origin = base("xxaaaaxx", "Other");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    insertAt(device.model, 0, 4, "IPAD");
    web.transact(() => {
      web.getXmlFragment(field).delete(0, 1);
      web.getXmlFragment(field).insert(1, [paragraph("aaaa")]);
    });
    send(web, server);
    expect(pull(device, server)).toBe(false);
    send(device.doc, server);
    expect(count(server, "IPAD")).toBe(0);
    expect(agree(server, device.doc)).toEqual(["Other", "aaaa"]);
  });

  /** The browser replaces the paragraph "abcdefgh" (the iPad typed "IZ" at its end) with `copy`. */
  function replaced(copy: string) {
    const origin = base("abcdefgh", "Other");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    insertAt(device.model, 0, 8, "IZ");
    web.transact(() => {
      web.getXmlFragment(field).delete(0, 1);
      web.getXmlFragment(field).insert(0, [paragraph(copy)]);
    });
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    return agree(server, device.doc)[0];
  }

  test("coverage of the deleted node: five of eight units is a move, four is not", () => {
    // Whole inserted runs found inside the deleted one: "defgh" covers 5 of 8, "efgh" 4 of 8.
    expect(replaced("defgh")).toBe("defghIZ");
    expect(replaced("efgh")).toBe("efgh");
  });

  test("coverage of the copy: eight units in fifteen is a move, eight in sixteen is not", () => {
    expect(replaced("abcdefgh1234567")).toBe("abcdefghIZ1234567");
    expect(replaced("abcdefgh12345678")).toBe("abcdefgh12345678");
  });

  test("coverage is counted again once a match is dropped: what is left must cover most of the node on its own", () => {
    // "abc" (3 of 13 in its paragraph) fails the copy's coverage; without it, "gh" covers 2 of 8 units: no move. The
    // copy that fails comes after the one left, so a single pass, which counts the deleted node once, keeps "gh".
    const origin = base("abcdefgh", "Other");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    insertAt(device.model, 0, 8, "IZ");
    web.transact(() => {
      web.getXmlFragment(field).delete(0, 1);
      web.getXmlFragment(field).insert(1, [paragraph("ghX"), paragraph("abc0123456789")]);
    });
    send(web, server);
    expect(pull(device, server)).toBe(false);
    send(device.doc, server);
    expect(agree(server, device.doc)).toEqual(["Other", "ghX", "abc0123456789"]);
  });

  test("what the browser typed and moved before the iPad read either arrives without its text: no move, as on main", () => {
    // The browser types "cdefgh" into "ab" and joins it into "Alpha"; the server collects the deleted typing, so the iPad
    // reads only that "ab" went. It covers 2 of the copy's 8 units: "Z" goes with the deleted paragraph.
    const origin = base("Alpha", "ab");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    insertAt(device.model, 1, 2, "Z");
    typeAt(web, 1, 2, "cdefgh");
    send(web, server);
    webJoin(web, 1);
    send(web, server);
    expect(pull(device, server)).toBe(false);
    send(device.doc, server);
    expect(count(server, "Z")).toBe(0);
    expect(agree(server, device.doc)).toEqual(["Alphaabcdefgh"]);
  });

  test("a copy in stretches of two units is a move; one in single units is not", () => {
    expect(replaced("ab-cd-ef-gh")).toBe("ab-cd-ef-ghIZ");
    expect(replaced("a-b-c-d-e-f-g-h")).toBe("a-b-c-d-e-f-g-h");
  });

  test("a text node deleted with its text: own typing in it does not follow the copy of the text node beside it", () => {
    const origin = base(["wqy", "abc"]);
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    typeAt(device.doc, 0, 3, "X", 1);
    web.transact(() => {
      web.getXmlFragment(field).delete(0, 1);
      web.getXmlFragment(field).insert(0, [paragraph("wqy", "heading")]);
    });
    send(web, server);
    expect(pull(device, server)).toBe(false);
    send(device.doc, server);
    expect(agree(server, device.doc)).toEqual(["wqy"]);
  });

  /** The browser deletes "Hello world" (the iPad typed "X" at its end) and writes `others` paragraphs and "Hello brave world". */
  function among(others: number) {
    const origin = base("Hello world");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    insertAt(device.model, 0, 11, "X");
    web.transact(() => {
      const fragment = web.getXmlFragment(field);
      fragment.delete(0, 1);
      fragment.insert(0, [paragraph("Hello brave world"), ...Array.from({ length: others }, (_, i) => paragraph(`zq${i}`))]);
    });
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    return agree(server, device.doc)[0];
  }

  test("shared stretches are looked for when a transaction holds 64 pairs of runs, and not with 65 (only whole runs then)", () => {
    expect(among(63)).toBe("Hello brave worldX");
    expect(among(64)).toBe("Hello brave world");
  });
});

describe("own transactions keep the looser passes", () => {
  /** An own transaction that deletes the second paragraph and types `typed` at the end of the first: a move or not. */
  function ownMove(second: string, typed: string) {
    const origin = base("Alpha", second);
    const server = replica(origin);
    const device = readIpad(origin, server);
    device.doc.transact(() => {
      const fragment = device.doc.getXmlFragment(field);
      ((fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(5, typed);
      fragment.delete(1, 1);
    });
    return device.tracker.unsettled(Y.snapshot(server));
  }

  test("a common stretch of four units is a moved piece; three, with no near match, is not", () => {
    expect(ownMove("abcd_x_y_z", "abcd-x-y-z")).toBe(true);
    expect(ownMove("abc_x_y_z", "abc-x-y-z")).toBe(false);
  });

  test("units shared in order with one between are a moved piece", () => {
    expect(ownMove("ab1cd", "abcd")).toBe(true);
    expect(ownMove("ab12cd34ef", "abcdef")).toBe(false);
  });

  test("a near match is tried while the two stretches hold at most 250,000 unit pairs", () => {
    expect(ownMove("ab1cd" + "x".repeat(62_495), "abcd")).toBe(true);
    expect(ownMove("ab1cd" + "x".repeat(62_496), "abcd")).toBe(false);
  });
});

describe("bounds on what one transaction may cost", () => {
  /** The browser recreates "Alpha line" (the iPad typed "X" at its end) and writes a paragraph of `padding` units. */
  function recreated(padding: number) {
    const origin = base("Alpha line");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    insertAt(device.model, 0, 10, "X");
    web.transact(() => {
      const fragment = web.getXmlFragment(field);
      fragment.delete(0, 1);
      fragment.insert(0, [paragraph("Alpha line"), paragraph("p".repeat(padding))]);
    });
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    return agree(server, device.doc)[0];
  }

  test("a transaction of 200,000 units is matched; one of 200,001 is not, and delete wins", () => {
    // Deleted: the paragraph, its text node and 10 units; inserted: two paragraphs, two text nodes, 10 units and the padding.
    expect(recreated(200_000 - 12 - 14)).toBe("Alpha lineX");
    expect(recreated(200_000 - 12 - 13)).toBe("Alpha line");
  });

  /** The browser replaces a paragraph of `length` units with a copy whose last unit differs (the iPad typed "X" at its end). */
  function longCopy(length: number) {
    let text = "";
    for (let i = 0, seed = 7; i < length; i++) {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      text += String.fromCharCode(97 + (seed % 23));
    }
    const origin = base(text);
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    insertAt(device.model, 0, length, "X");
    web.transact(() => {
      const fragment = web.getXmlFragment(field);
      fragment.delete(0, 1);
      fragment.insert(0, [paragraph(text.slice(0, -1) + "#")]);
    });
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    return count(server, "X");
  }

  test("matching stops once 4,000,000 units are compared: a stretch within the work is found, one past it is not", () => {
    // Two searches of whole runs (about four times the length) and one table of length by length.
    expect(longCopy(1_998)).toBe(1);
    expect(longCopy(1_999)).toBe(0);
  });
});

describe("a node copy holds what the node showed, once", () => {
  test("Enter in a quote, typing, deleting a word: the browser recreates the quote and the own paragraph follows without the deleted word", () => {
    const doc = new Y.Doc();
    doc.clientID = 1;
    const quote = new Y.XmlElement("blockquote");
    quote.insert(0, [paragraph("Quoted text")]);
    doc.getXmlFragment(field).insert(0, [quote]);
    const origin = Y.encodeStateAsUpdate(doc);
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    const repairs: Uint8Array[] = [];
    device.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === DOCUMENT_REPAIR_ORIGIN) repairs.push(update);
    });
    const inner = () => (device.model.project().blocks[0] as unknown as { children: { ref: never }[] }).children;
    expect(apply(device.model, { type: "splitBlock", block: inner()[0]!.ref, offset: 11 })).toMatchObject({ ok: true });
    const target = inner()[inner().length - 1]!.ref;
    apply(device.model, { type: "replaceText", range: { from: { block: target, offset: 0 }, to: { block: target, offset: 0 } }, text: "kept PASSWORD123" });
    apply(device.model, { type: "replaceText", range: { from: { block: target, offset: 4 }, to: { block: target, offset: 16 } }, text: "" });
    web.transact(() => {
      const fragment = web.getXmlFragment(field);
      fragment.delete(0, 1);
      const again = new Y.XmlElement("blockquote");
      again.insert(0, [paragraph("Quoted text")]);
      fragment.insert(0, [again]);
    });
    send(web, server);
    expect(pull(device, server)).toBe(true);
    send(device.doc, server);
    send(server, web);
    const shown = web.getXmlFragment(field).toJSON();
    expect(shown).toBe("<blockquote><paragraph>Quoted text</paragraph><paragraph>kept</paragraph></blockquote>");
    expect(device.doc.getXmlFragment(field).toJSON()).toBe(shown);
    // What the repair rows carry: no deleted text.
    expect(repairs.length).toBeGreaterThan(0);
    for (const update of repairs) {
      for (const struct of Y.decodeUpdate(update).structs) {
        const content = struct instanceof Y.Item ? struct.content : undefined;
        if (content instanceof Y.ContentString) expect(content.str).not.toContain("PASSWORD");
      }
    }
  });

  for (const [ipadClient, webClient] of [
    [10, 20],
    [20, 10],
  ] as const) {
    test(`both type into an empty paragraph, the browser makes it a heading before the iPad's text node is sent: the iPad's text once (clients ${ipadClient}, ${webClient})`, () => {
      const doc = new Y.Doc();
      doc.clientID = 1;
      doc.getXmlFragment(field).insert(0, [paragraph("Alpha"), new Y.XmlElement("paragraph")]);
      const origin = Y.encodeStateAsUpdate(doc);
      const server = replica(origin);
      const web = replica(origin);
      web.clientID = webClient;
      const device = readIpad(origin, server, ipadClient);
      expect(insertAt(device.model, 1, 0, "iqxk")).toMatchObject({ ok: true });
      const own = new Y.XmlText();
      own.insert(0, "wqy");
      (web.getXmlFragment(field).get(1) as Y.XmlElement).insert(0, [own]);
      send(web, server);
      pull(device, server);
      web.transact(() => {
        const fragment = web.getXmlFragment(field);
        fragment.delete(1, 1);
        fragment.insert(1, [paragraph("wqy", "heading")]);
      });
      send(web, server);
      expect(pull(device, server)).toBe(true);
      send(device.doc, server);
      send(server, web);
      expect(count(server, "iqxk")).toBe(1);
      expect(agree(server, web, device.doc)[1]).toBe(ipadClient < webClient ? "iqxkwqy" : "wqyiqxk");
    });

    test(`the browser makes a two-node paragraph whose iPad node was sent a heading, in one read: the iPad's text once (walk seed 1069; clients ${ipadClient}, ${webClient})`, () => {
      const doc = new Y.Doc();
      doc.clientID = 1;
      doc.getXmlFragment(field).insert(0, [paragraph("Alpha"), new Y.XmlElement("paragraph")]);
      const origin = Y.encodeStateAsUpdate(doc);
      const server = replica(origin);
      const web = replica(origin);
      web.clientID = webClient;
      const device = readIpad(origin, server, ipadClient);
      const own = new Y.XmlText();
      own.insert(0, "Wtext");
      (web.getXmlFragment(field).get(1) as Y.XmlElement).insert(0, [own]);
      send(web, server);
      insertAt(device.model, 1, 0, "Itext");
      pull(device, server);
      send(device.doc, server);
      send(server, web);
      const both = blocks(web)[1]!;
      web.transact(() => {
        const fragment = web.getXmlFragment(field);
        fragment.delete(1, 1);
        fragment.insert(1, [paragraph(both, "heading")]);
      });
      send(web, server);
      pull(device, server);
      send(device.doc, server);
      send(server, web);
      expect(count(server, "Itext")).toBe(1);
      expect(agree(server, web, device.doc)).toEqual(["Alpha", both]);
    });
  }
});

test("a rescue that anchors at a copy the same repair wrote finds it in the next round", () => {
  const origin = base("Alpha", "Beta", "Gamma");
  const server = replica(origin);
  const web = replica(origin);
  const device = readIpad(origin, server);
  // The iPad joins Beta into Alpha and types at the end of Gamma.
  expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
  typeAt(device.doc, 1, endOf(device.doc, 1), "I");
  // The browser types into Beta, then joins Gamma into it.
  web.transact(() => {
    const fragment = web.getXmlFragment(field);
    ((fragment.get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(4, "W");
    ((fragment.get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(5, "Gamma");
    fragment.delete(2, 1);
  });
  send(web, server);
  // One repair: the browser's text follows the join, then the iPad's typing follows that copy.
  expect(pull(device, server)).toBe(true);
  send(device.doc, server);
  send(server, web);
  expect(agree(server, web, device.doc)).toEqual(["AlphaBetaWGammaI"]);
});

/** The browser joins a paragraph into the one before it, as y-tiptap writes Backspace at its start. */
function webJoin(web: Y.Doc, block: number) {
  web.transact(() => {
    const fragment = web.getXmlFragment(field);
    const left = (fragment.get(block - 1) as Y.XmlElement).get(0) as Y.XmlText;
    const right = (fragment.get(block) as Y.XmlElement).get(0) as Y.XmlText;
    left.insert(left.length, right.toString());
    fragment.delete(block, 1);
  });
}

describe("the iPad joined text away that the browser joined into a paragraph the iPad removed: its copy settles only once a rescue shows the browser's", () => {
  // The browser's join deletes nothing the iPad still shows, so no move is inferred from it; its copy arrives inside
  // the iPad's removed paragraph and goes with it once the iPad's change reaches the server.
  test.each(["XYZ", "X"])("the iPad deleted that paragraph: no rescue shows the browser's copy of %s, and the iPad's copy stays, as on main", (moved) => {
    const origin = base("Alpha", "ab", moved);
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    webJoin(web, 2);
    send(web, server);
    expect(blocks(server)).toEqual(["Alpha", `ab${moved}`]);
    pull(device, server);
    expect(blocks(device.doc)).toEqual([`Alpha${moved}`]);
    // A later read before the send settles it no more: the browser's copy is no rescue candidate by then.
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual([`Alpha${moved}`]);
  });

  test("the iPad joined that paragraph away too: the rescue shows the browser's copy beside its neighbour, and the iPad's settles", () => {
    const origin = base("Alpha", "ab", "XYZ");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    expect(blocks(device.doc)).toEqual(["AlphaabXYZ"]);
    webJoin(web, 2);
    send(web, server);
    expect(pull(device, server)).toBe(true);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["AlphaabXYZ"]);
  });

  test("the browser cut its copy again: the server shows that text nowhere, and the iPad's copy settles (delete wins)", () => {
    const origin = base("Alpha", "ab", "XYZ");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    webJoin(web, 2);
    ((web.getXmlFragment(field).get(1) as Y.XmlElement).get(0) as Y.XmlText).delete(2, 3);
    send(web, server);
    expect(blocks(server)).toEqual(["Alpha", "ab"]);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Alpha"]);
  });

  test("the browser cut that text and typed into the removed paragraph, which holds the same text: only what it typed counts, and the iPad's copy settles", () => {
    const origin = base("Alpha", "abXYZ", "XYZ");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    typeAt(web, 1, 0, "Q");
    ((web.getXmlFragment(field).get(2) as Y.XmlElement).get(0) as Y.XmlText).delete(0, 3);
    send(web, server);
    expect(blocks(server)).toEqual(["Alpha", "QabXYZ", ""]);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Alpha"]);
  });

  // One unit the copy shares with the browser's hidden text is enough to keep the whole copy: the browser may have moved
  // that X and deleted the rest. Before the review's correction one character was no copy of more and the copy settled;
  // now the iPad's copy stays, as on main, and what the browser deleted from it comes back with it.
  test("the browser cut that text and typed one of its characters into the removed paragraph: one shared character may be the copy, and the iPad's copy stays whole, as on main", () => {
    const origin = base("Alpha", "ab", "XYZ");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    typeAt(web, 1, 2, "X");
    ((web.getXmlFragment(field).get(2) as Y.XmlElement).get(0) as Y.XmlText).delete(0, 3);
    send(web, server);
    expect(blocks(server)).toEqual(["Alpha", "abX", ""]);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["AlphaXYZ"]);
  });

  /**
   * The iPad deletes "ab" and joins `moved` into "Alpha"; the browser joins `moved` into "ab", then edits its own copy
   * there with `edit` before the iPad reads. The copy is decided whole: a unit of it outside the text the two copies still
   * share settles no more than the rest.
   */
  const editedCopy = (moved: string, edit: (text: Y.XmlText) => void) => {
    const origin = base("Alpha", "ab", moved);
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    webJoin(web, 2);
    edit((web.getXmlFragment(field).get(1) as Y.XmlElement).get(0) as Y.XmlText);
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    return { server, web, device };
  };

  test("the browser types Q inside its copy (X, Q, YZ): the iPad's copy stays whole, as on main", () => {
    const { server, web, device } = editedCopy("XYZ", (text) => text.insert(3, "Q"));
    expect(agree(server, web, device.doc)).toEqual(["AlphaXYZ"]);
  });

  test("the browser deletes Y from its copy: the iPad's copy stays whole, as on main, so X and Z stay", () => {
    const { server, web, device } = editedCopy("XYZ", (text) => text.delete(3, 1));
    expect(agree(server, web, device.doc)).toEqual(["AlphaXYZ"]);
  });

  test("two-letter text XY moved, the browser types Q between: the iPad's copy stays whole, as on main", () => {
    const { server, web, device } = editedCopy("XY", (text) => text.insert(3, "Q"));
    expect(agree(server, web, device.doc)).toEqual(["AlphaXY"]);
  });

  test("the browser makes the middle of its copy bold: the iPad's copy stays whole", () => {
    const { server, web, device } = editedCopy("XYZ", (text) => text.format(3, 1, { bold: true }));
    expect(agree(server, web, device.doc)).toEqual(["AlphaXYZ"]);
  });

  /** "Alpha", "ab", "XYZ", "Beta", "Gamma": the iPad joins "XYZ" into "Alpha" and "Gamma" into "Beta". */
  const twoJoins = (removed: "ab" | "Gamma") => {
    const origin = base("Alpha", "ab", "XYZ", "Beta", "Gamma");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    // The paragraph the iPad deletes outright has no moved unit for a rescue to anchor at; the one it joins has.
    if (removed === "ab") expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    else expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    if (removed === "Gamma") expect(apply(device.model, { type: "deleteBlock", block: ref(device, 2) })).toMatchObject({ ok: true });
    else expect(apply(device.model, { type: "joinBlocks", block: ref(device, 1), next: ref(device, 2) })).toMatchObject({ ok: true });
    return { server, web, device };
  };

  test("the browser also types XY where a rescue shows it: XY shown elsewhere settles no copy of the moved XYZ", () => {
    const { server, web, device } = twoJoins("ab");
    expect(blocks(device.doc)).toEqual(["AlphaXYZ", "BetaGamma"]);
    typeAt(web, 4, 5, "XY");
    webJoin(web, 2);
    send(web, server);
    expect(blocks(server)).toEqual(["Alpha", "abXYZ", "Beta", "GammaXY"]);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["AlphaXYZ", "BetaGammaXY"]);
  });

  // The browser types XYZ again and moves XYZ: the iPad's copy shares its whole text with both, and settles once a
  // rescue shows either, as it did before this check.
  test("the moved XYZ is where no rescue shows it, the typed one where a rescue does: the copy settles, and the moved text goes (what remains)", () => {
    const { server, web, device } = twoJoins("ab");
    typeAt(web, 4, 5, "XYZ");
    webJoin(web, 2);
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Alpha", "BetaGammaXYZ"]);
  });

  test("the moved XYZ is where a rescue shows it, the typed one where none does: the copy settles, and XYZ shows once", () => {
    const { server, web, device } = twoJoins("Gamma");
    typeAt(web, 4, 5, "XYZ");
    webJoin(web, 2);
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["AlphaabXYZ", "Beta"]);
  });

  test("the browser also types an X where no rescue shows it: that X keeps no copy of the moved X, which a rescue shows", () => {
    const { server, web, device } = twoJoins("Gamma");
    expect(blocks(device.doc)).toEqual(["AlphaabXYZ", "Beta"]);
    typeAt(web, 4, 5, "X");
    webJoin(web, 2);
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["AlphaabXYZ", "Beta"]);
  });
});

/**
 * Decided in review, not an accident: another device's deletion of a node together with an equal copy written in the
 * same read counts as a move, whatever the length, down to one character. That is what a cut and paste or a drag looks
 * like, and the iPad cannot tell it from deleting the text and typing it again elsewhere. The iPad's typing there was
 * never sent, so nobody deleted it knowingly: it goes into the equal copy and shows once, beside the text it was typed
 * after, where main loses it without a trace. Typing the server acknowledged stays out of it: delete wins.
 */
describe("decided: another device deletes a paragraph and writes an equal one in the same read, and the iPad's unsent typing goes into the equal copy, whatever its length", () => {
  /** "First", `word`, "Middle", "Last": the iPad types after `word`; the browser deletes it and writes `word` at the end. */
  const equalCopy = (word: string, acknowledged: boolean) => {
    const origin = base("First", word, "Middle", "Last");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    expect(insertAt(device.model, 1, word.length, " IPADTYPED")).toMatchObject({ ok: true });
    if (acknowledged)
      for (const update of device.written) {
        Y.applyUpdate(server, update);
        device.tracker.acknowledged(update);
      }
    web.transact(() => {
      const fragment = web.getXmlFragment(field);
      fragment.delete(1, 1);
      fragment.insert(3, [paragraph(word)]);
    });
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    return agree(server, web, device.doc);
  };

  test.each(["x", "ok", "TODO", "\u{1F44D}", "中文", "  ", "Hello world"])(
    "deleted %j and an equal paragraph written two paragraphs down: the typing shows once, in the equal copy",
    (word) => {
      expect(equalCopy(word, false)).toEqual(["First", "Middle", "Last", `${word} IPADTYPED`]);
    },
  );

  test("two list items with equal text: the browser deletes the one the iPad typed into and adds an equal one, which takes the typing", () => {
    const doc = new Y.Doc();
    doc.clientID = 1;
    const list = new Y.XmlElement("bulletList");
    for (const value of ["Buy milk", "Call", "Call"]) {
      const item = new Y.XmlElement("listItem");
      item.insert(0, [paragraph(value)]);
      list.insert(list.length, [item]);
    }
    doc.getXmlFragment(field).insert(0, [list]);
    const origin = Y.encodeStateAsUpdate(doc);
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    const listBlock = device.model.project().blocks[0] as unknown as { children: { children?: { ref: never }[]; ref: never }[] };
    const target = listBlock.children[1]!.children?.[0]?.ref ?? listBlock.children[1]!.ref;
    expect(apply(device.model, { type: "replaceText", range: { from: { block: target, offset: 4 }, to: { block: target, offset: 4 } }, text: " Anna" })).toMatchObject({
      ok: true,
    });
    web.transact(() => {
      const webList = web.getXmlFragment(field).get(0) as Y.XmlElement;
      webList.delete(1, 1);
      const item = new Y.XmlElement("listItem");
      item.insert(0, [paragraph("Call")]);
      webList.insert(webList.length, [item]);
    });
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    const items = (replicaDoc: Y.Doc) =>
      (replicaDoc.getXmlFragment(field).get(0) as Y.XmlElement).toArray().map((item) => textOf((item as Y.XmlElement).get(0) as Y.XmlElement));
    for (const other of [web, device.doc]) expect(items(other)).toEqual(items(server));
    expect(items(server)).toEqual(["Buy milk", "Call", "Call Anna"]);
  });

  test("the limit: the same steps with the typing acknowledged leave it nowhere (delete wins, the acknowledgment rule)", () => {
    expect(equalCopy("Hello world", true)).toEqual(["First", "Middle", "Last", "Hello world"]);
    expect(equalCopy("x", true)).toEqual(["First", "Middle", "Last", "x"]);
  });
});

/**
 * Decided in review, on the same grounds as the equal copy: another device that deletes a paragraph and writes a
 * different one sharing more than half of each in the same read looks exactly like a browser rewriting the paragraph,
 * the common case, which must keep working. The iPad's unsent typing in the deleted paragraph lands where its nearest
 * shared character maps to, inside the other person's new text, so it can end mid-word; it shows once, where main
 * drops it.
 */
describe("decided: another device deletes a paragraph and writes a similar one in the same read, and the iPad's unsent typing lands inside the new text, even mid-word", () => {
  /** "First", `gone`, "Middle", "Last": the iPad types " IPAD" after `gone`; the browser deletes it and writes `written` at the end. */
  const rewritten = (gone: string, written: string, reads: 1 | 2, acknowledged = false) => {
    const origin = base("First", gone, "Middle", "Last");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    expect(insertAt(device.model, 1, gone.length, " IPAD")).toMatchObject({ ok: true });
    if (acknowledged)
      for (const update of device.written) {
        Y.applyUpdate(server, update);
        device.tracker.acknowledged(update);
      }
    web.transact(() => web.getXmlFragment(field).delete(1, 1));
    if (reads === 2) {
      send(web, server);
      pull(device, server);
    }
    web.transact(() => web.getXmlFragment(field).insert(3, [paragraph(written)]));
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    return agree(server, web, device.doc);
  };
  const examples = [
    ["the cat sat on the mat", "the dog sat on the log", "the dog sat on the  IPADlog"],
    ["Buy milk and bread", "Buy eggs and butter", "Buy eggs and b IPADutter"],
  ] as const;

  test.each(examples)("deleted %j and %j written in the same read: the typing shows once, inside the new text", (gone, written, shown) => {
    expect(rewritten(gone, written, 1)).toEqual(["First", "Middle", "Last", shown]);
  });

  test.each(examples)("deleted %j, then %j written after the iPad's next read: no move, and the typing goes with the deleted paragraph, as on main", (gone, written) => {
    expect(rewritten(gone, written, 2)).toEqual(["First", "Middle", "Last", written]);
  });

  test("the limit: the same steps with the typing acknowledged leave it nowhere (delete wins, the acknowledgment rule)", () => {
    expect(rewritten("the cat sat on the mat", "the dog sat on the log", 1, true)).toEqual(["First", "Middle", "Last", "the dog sat on the log"]);
  });
});

describe("a node another device writes again is a copy of the one it deleted only where the text it copied is most of each", () => {
  /** A paragraph of two text nodes, as the iPad writes text with two formats. */
  const twoNodes = (...values: string[]) => {
    const node = new Y.XmlElement("paragraph");
    node.insert(
      0,
      values.map((value) => {
        const text = new Y.XmlText();
        text.insert(0, value);
        return text;
      }),
    );
    return node;
  };
  // The iPad presses Enter at the end of a quoted paragraph of "short" and "a much longer second part" and types in the
  // new paragraph; before it sends, the browser deletes the quote and writes a new one holding a paragraph of `kept`.
  test.each([
    ["short", "5 of its 30 characters: no copy of the quote, and the iPad's new paragraph goes with it, as on main", [["short"]]],
    ["a much longer second part", "25 of 30: a copy, and the iPad's new paragraph follows into it", [["a much longer second part", "IPAD"]]],
  ])("the browser's new quote keeps %j, %s", (kept, _what, quotes) => {
    const doc = new Y.Doc();
    doc.clientID = 1;
    const quote = new Y.XmlElement("blockquote");
    quote.insert(0, [twoNodes("short", "a much longer second part")]);
    doc.getXmlFragment(field).insert(0, [paragraph("Top"), quote, paragraph("End")]);
    const origin = Y.encodeStateAsUpdate(doc);
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    const leaves = () => {
      const found: { ref: never }[] = [];
      const walk = (block: { ref: never; children?: unknown[] }) => (block.children?.length ? block.children.forEach((child) => walk(child as never)) : found.push(block));
      device.model.project().blocks.forEach((block) => walk(block as never));
      return found;
    };
    expect(apply(device.model, { type: "splitBlock", block: leaves()[1]!.ref, offset: 30 })).toMatchObject({ ok: true });
    const typed = leaves()[2]!.ref;
    expect(apply(device.model, { type: "replaceText", range: { from: { block: typed, offset: 0 }, to: { block: typed, offset: 0 } }, text: "IPAD" })).toMatchObject({ ok: true });
    web.transact(() => {
      const fragment = web.getXmlFragment(field);
      const copy = new Y.XmlElement("blockquote");
      copy.insert(0, [paragraph(kept)]);
      fragment.delete(1, 1);
      fragment.insert(2, [copy]);
    });
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Top", "End", ""]);
    const quoted = (replicaDoc: Y.Doc) =>
      (replicaDoc.getXmlFragment(field).get(2) as Y.XmlElement).toArray().map((node) => textOf(node as Y.XmlElement));
    for (const other of [web, device.doc]) expect(quoted(other)).toEqual(quoted(server));
    expect([quoted(server)]).toEqual(quotes);
  });
});

describe("a settle removes the iPad's copy and nothing beside it", () => {
  test("the browser cut the text the iPad joined after Alpha, and Beta, joined after it, stays", () => {
    const origin = base("Alpha", "ab", "XYZ", "Beta");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    expect(blocks(device.doc)).toEqual(["AlphaXYZBeta"]);
    webJoin(web, 2);
    ((web.getXmlFragment(field).get(1) as Y.XmlElement).get(0) as Y.XmlText).delete(2, 3);
    send(web, server);
    expect(blocks(server)).toEqual(["Alpha", "ab", "Beta"]);
    expect(pull(device, server)).toBe(true);
    expect(blocks(device.doc)).toEqual(["AlphaBeta"]);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["AlphaBeta"]);
  });
});

describe("an undo writes again what it brings back (Yjs notes it on what it replaced, `redone`)", () => {
  const history = (device: ReturnType<typeof ipad>) =>
    new Y.UndoManager(device.doc.getXmlFragment(field), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  /** The iPad splits "Alpha Beta" before "Beta" and sends it; the browser reads it; the iPad undoes the split. */
  const undoneEnter = () => {
    const origin = base("Zero", "Alpha Beta");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    const manager = history(device);
    expect(apply(device.model, { type: "splitBlock", block: ref(device, 1), offset: 6 })).toMatchObject({ ok: true });
    const row = Y.encodeStateAsUpdate(device.doc, Y.encodeStateVector(server));
    send(device.doc, server);
    device.tracker.acknowledged(row);
    send(server, web);
    expect(blocks(web)).toEqual(["Zero", "Alpha ", "Beta"]);
    manager.undo();
    expect(blocks(device.doc)).toEqual(["Zero", "Alpha Beta"]);
    return { server, web, device };
  };

  test("undoing an Enter moves its copy back: the browser joins the paragraph the text came back to, and the text follows", () => {
    const { server, web, device } = undoneEnter();
    webJoin(web, 1);
    send(web, server);
    expect(pull(device, server)).toBe(true);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["ZeroAlpha Beta"]);
  });

  test("undoing an Enter moves its copy back: the browser deleted that copy meanwhile, and the deletion holds", () => {
    const { server, web, device } = undoneEnter();
    webJoin(web, 1);
    web.getXmlFragment(field).delete(1, 1);
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["ZeroAlpha "]);
  });

  /** The iPad deletes "Beta", unsent, and undoes it: the undo writes the held text again as new items. */
  const undoneDeletion = () => {
    const origin = base("Zero", "Alpha Beta");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    const manager = history(device);
    const target = ref(device, 1);
    expect(apply(device.model, { type: "replaceText", range: { from: { block: target, offset: 6 }, to: { block: target, offset: 10 } }, text: "" })).toMatchObject({ ok: true });
    manager.undo();
    expect(blocks(device.doc)).toEqual(["Zero", "Alpha Beta"]);
    return { server, web, device };
  };

  test("what an undo writes again of text the server holds is held: the browser cut that text and joined its paragraph, and the cut holds", () => {
    const { server, web, device } = undoneDeletion();
    ((web.getXmlFragment(field).get(1) as Y.XmlElement).get(0) as Y.XmlText).delete(6, 4);
    webJoin(web, 1);
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["ZeroAlpha "]);
  });

  test("the browser's copy of held text an undo wrote again carries it: typing after it follows it there", () => {
    const { server, web, device } = undoneDeletion();
    typeAt(device.doc, 1, 10, " Gamma");
    webJoin(web, 1);
    send(web, server);
    expect(pull(device, server)).toBe(true);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["ZeroAlpha Beta Gamma"]);
  });
});

describe("a paragraph another replica deletes holding text the iPad deleted: it had that text unless the server had the deletion", () => {
  for (const known of [false, true]) {
    test(`the iPad deletes a paragraph's text, ${known ? "sends it and reads" : "unsent"}, then types there; the browser deletes the paragraph: ${known ? "made again with the typing" : "delete wins, as on main"}`, () => {
      const origin = base("Zero", "Alpha");
      const server = replica(origin);
      const web = replica(origin);
      const device = readIpad(origin, server);
      const target = ref(device, 1);
      expect(apply(device.model, { type: "replaceText", range: { from: { block: target, offset: 0 }, to: { block: target, offset: 5 } }, text: "" })).toMatchObject({ ok: true });
      if (known) {
        send(device.doc, server);
        pull(device, server);
        send(server, web);
        expect(blocks(web)).toEqual(["Zero", ""]);
      }
      expect(insertAt(device.model, 1, 0, "Typed")).toMatchObject({ ok: true });
      web.getXmlFragment(field).delete(1, 1);
      send(web, server);
      pull(device, server);
      send(device.doc, server);
      send(server, web);
      expect(agree(server, web, device.doc)).toEqual(known ? ["Zero", "Typed"] : ["Zero"]);
    });
  }
});

/**
 * The browser's Enter as y-prosemirror writes it: the paragraph keeps its text node, the characters after the caret
 * are deleted from it, and a new paragraph holds a copy of them, in one transaction. With `to`, the selection from
 * `offset` to `to` is deleted first.
 */
function webEnter(web: Y.Doc, block: number, offset: number, to = offset) {
  web.transact(() => {
    const fragment = web.getXmlFragment(field);
    const text = (fragment.get(block) as Y.XmlElement).get(0) as Y.XmlText;
    const tail = text.toString().slice(to);
    text.delete(offset, text.length - offset);
    fragment.insert(block + 1, [paragraph(tail)]);
  });
}

describe("the browser's Enter moves the end of a paragraph: where the sends are strict, the iPad's unsent typing follows the text it was typed after", () => {
  const start = (value: string) => {
    const origin = base(value);
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    const finish = () => {
      send(device.doc, server);
      send(server, web);
      return agree(server, web, device.doc);
    };
    return { origin, server, web, device, finish };
  };

  test("typing at the end of the paragraph follows the half that moved (the harness's case)", () => {
    const { server, web, device, finish } = start("Gamma first second");
    expect(insertAt(device.model, 0, 18, " ilateenter")).toMatchObject({ ok: true });
    webEnter(web, 0, 5);
    send(web, server);
    expect(pull(device, server, strict)).toBe(true);
    expect(blocks(device.doc)).toEqual(["Gamma", " first second ilateenter"]);
    expect(finish()).toEqual(["Gamma", " first second ilateenter"]);
  });

  test("main, without a tracker: the typing stays in the half that did not move (the fault)", () => {
    const origin = base("Gamma first second");
    const server = replica(origin);
    const web = replica(origin);
    const doc = replica(origin);
    const model = bindDocument(doc.getXmlFragment(field));
    expect(insertAt(model, 0, 18, " ilateenter")).toMatchObject({ ok: true });
    webEnter(web, 0, 5);
    send(web, server);
    send(server, doc);
    send(doc, server);
    send(server, web);
    expect(agree(server, web, doc)).toEqual(["Gamma ilateenter", " first second"]);
  });

  test("typing inside the half that moved follows to its place in it", () => {
    const { server, web, device, finish } = start("Gamma first second");
    expect(insertAt(device.model, 0, 11, " XX")).toMatchObject({ ok: true });
    webEnter(web, 0, 5);
    send(web, server);
    expect(pull(device, server, strict)).toBe(true);
    expect(finish()).toEqual(["Gamma", " first XX second"]);
  });

  test("two pieces typed one after the other follow in their order", () => {
    const { server, web, device, finish } = start("Gamma first second");
    expect(insertAt(device.model, 0, 18, " ab")).toMatchObject({ ok: true });
    expect(insertAt(device.model, 0, 21, "cd")).toMatchObject({ ok: true });
    expect(insertAt(device.model, 0, 11, " XX")).toMatchObject({ ok: true });
    webEnter(web, 0, 5);
    send(web, server);
    expect(pull(device, server, strict)).toBe(true);
    expect(finish()).toEqual(["Gamma", " first XX second abcd"]);
  });

  test("the repair deletes the typing it moves and lists it in its own delete set, so a strict send names it", () => {
    const { server, web, device } = start("Gamma first second");
    expect(insertAt(device.model, 0, 18, " late")).toMatchObject({ ok: true });
    const typed = Y.decodeUpdate(device.written[device.written.length - 1]!).structs.filter((struct) => struct instanceof Y.Item);
    webEnter(web, 0, 5);
    send(web, server);
    const repairs: Uint8Array[] = [];
    device.doc.on("update", (bytes: Uint8Array, origin: unknown) => {
      if (origin === DOCUMENT_REPAIR_ORIGIN) repairs.push(bytes);
    });
    expect(pull(device, server, strict)).toBe(true);
    const { ds } = Y.decodeUpdate(Y.mergeUpdates(repairs));
    const deletedHere = Y.createDeleteSetFromStructStore(device.doc.store);
    for (const struct of typed) {
      for (let offset = 0; offset < struct.length; offset++) {
        const id = Y.createID(struct.id.client, struct.id.clock + offset);
        expect(Y.isDeleted(ds, id)).toBe(true);
        expect(Y.isDeleted(deletedHere, id)).toBe(true);
      }
    }
  });

  test("a later read writes nothing more", () => {
    const { server, web, device, finish } = start("Gamma first second");
    insertAt(device.model, 0, 18, " late");
    webEnter(web, 0, 5);
    send(web, server);
    expect(pull(device, server, strict)).toBe(true);
    expect(pull(device, server, strict)).toBe(false);
    send(device.doc, server);
    expect(pull(device, server, strict)).toBe(false);
    expect(finish()).toEqual(["Gamma", " first second late"]);
  });

  test("typing after a character that stays, the last before the caret, stays", () => {
    const { server, web, device, finish } = start("Gamma first second");
    insertAt(device.model, 0, 5, "Q");
    webEnter(web, 0, 5);
    send(web, server);
    expect(pull(device, server, strict)).toBe(false);
    expect(finish()).toEqual(["GammaQ", " first second"]);
  });

  test("typing at the start of the paragraph stays", () => {
    const { server, web, device, finish } = start("Gamma first second");
    insertAt(device.model, 0, 0, "Q");
    webEnter(web, 0, 5);
    send(web, server);
    expect(pull(device, server, strict)).toBe(false);
    expect(finish()).toEqual(["QGamma", " first second"]);
  });

  test("typing the server took before it learnt of the Enter is held where the server put it, as between two browsers", () => {
    const { server, web, device, finish } = start("Gamma first second");
    insertAt(device.model, 0, 18, " late");
    webEnter(web, 0, 5);
    send(web, server);
    // The iPad's typing reaches the server after the Enter, which put it after the deleted characters.
    send(device.doc, server);
    expect(blocks(server)).toEqual(["Gamma late", " first second"]);
    expect(pull(device, server, strict)).toBe(false);
    expect(finish()).toEqual(["Gamma late", " first second"]);
  });

  test("typing after the iPad read the Enter, at the end of what stayed, stays: Yjs puts it after the deleted characters, but it came after the move", () => {
    const { server, web, device, finish } = start("Gamma first second");
    webEnter(web, 0, 5);
    send(web, server);
    expect(pull(device, server, strict)).toBe(false);
    expect(insertAt(device.model, 0, 5, " after")).toMatchObject({ ok: true });
    expect(pull(device, server, strict)).toBe(false);
    webEnter(web, 1, 6);
    send(web, server);
    expect(pull(device, server, strict)).toBe(false);
    expect(finish()).toEqual(["Gamma after", " first", " second"]);
  });

  test("a build that replays that typing behind the stored read: it stays there too, as the move's record says it came later", () => {
    const { origin, server, web, device } = start("Gamma first second");
    webEnter(web, 0, 5);
    send(web, server);
    const read = Y.encodeStateAsUpdate(server, Y.encodeStateVector(device.doc));
    expect(pull(device, server, strict)).toBe(false);
    expect(insertAt(device.model, 0, 5, " after")).toMatchObject({ ok: true });
    // The app is killed before the typing is sent. The build applies the body and the stored read, then the unsent row.
    const rebuilt = ipad(origin, [device.doc.clientID]);
    Y.applyUpdate(rebuilt.doc, read);
    for (const row of device.written) rebuilt.tracker.replay(row, () => Y.applyUpdate(rebuilt.doc, row));
    expect(rebuilt.tracker.repair(Y.snapshot(server), strict)).toBe(false);
    expect(blocks(rebuilt.doc)).toEqual(["Gamma after", " first second"]);
    send(rebuilt.doc, server);
    send(server, web);
    expect(agree(server, web, rebuilt.doc)).toEqual(["Gamma after", " first second"]);
  });

  test("a tail of one character is no move, and the typing after it stays; a tail of two is", () => {
    for (const [at, expected] of [
      [17, ["Gamma first secon late", "d"]],
      [16, ["Gamma first seco", "nd late"]],
    ] as const) {
      const { server, web, device, finish } = start("Gamma first second");
      insertAt(device.model, 0, 18, " late");
      webEnter(web, 0, at);
      send(web, server);
      pull(device, server, strict);
      expect(finish()).toEqual(expected);
    }
  });

  test("Enter over a selection deletes text it does not move: typing after the deleted text stays", () => {
    const { server, web, device, finish } = start("Gamma first second");
    insertAt(device.model, 0, 11, "X");
    webEnter(web, 0, 5, 11);
    send(web, server);
    expect(pull(device, server, strict)).toBe(false);
    expect(finish()).toEqual(["GammaX", " second"]);
  });

  test("the browser cleared the half that moved before the iPad read: no copy to follow, and the typing stays", () => {
    const { server, web, device, finish } = start("Gamma first second");
    insertAt(device.model, 0, 18, " late");
    webEnter(web, 0, 5);
    ((web.getXmlFragment(field).get(1) as Y.XmlElement).get(0) as Y.XmlText).delete(0, 13);
    send(web, server);
    expect(pull(device, server, strict)).toBe(false);
    expect(finish()).toEqual(["Gamma late", ""]);
  });

  test("plain sends, no follow asked: the typing stays where Yjs puts it, as on main, and the move is forgotten", () => {
    const { server, web, device, finish } = start("Gamma first second");
    insertAt(device.model, 0, 18, " ilateenter");
    webEnter(web, 0, 5);
    send(web, server);
    expect(pull(device, server)).toBe(false);
    expect(blocks(device.doc)).toEqual(["Gamma ilateenter", " first second"]);
    // A later repair that would follow has no move left to follow.
    expect(device.tracker.repair(Y.snapshot(server), strict)).toBe(false);
    expect(finish()).toEqual(["Gamma ilateenter", " first second"]);
  });

  test("the follow is an own move: it names its source, and until the server holds it the plain rule reads before a send", () => {
    const { server, web, device, finish } = start("Gamma first second");
    insertAt(device.model, 0, 18, " late");
    webEnter(web, 0, 5);
    send(web, server);
    const before = Y.getState(device.doc.store, device.doc.clientID);
    expect(pull(device, server, strict)).toBe(true);
    expect(device.tracker.copiedFrom(Y.createID(device.doc.clientID, before))).toBeDefined();
    expect(device.tracker.unsettled(Y.snapshot(server))).toBe(true);
    expect(finish()).toEqual(["Gamma", " first second late"]);
    expect(device.tracker.unsettled(Y.snapshot(server))).toBe(false);
  });

  test("two Enters in two reads before one repair (a build replays both): the typing follows the copy of the copy", () => {
    const { server, web, device, finish } = start("Gamma first second");
    insertAt(device.model, 0, 18, " late");
    webEnter(web, 0, 5);
    send(web, server);
    // The first read is stored and applied; its repair does not run.
    device.tracker.serverHolds(Y.snapshot(server).sv);
    send(server, device.doc);
    webEnter(web, 1, 6);
    send(web, server);
    expect(pull(device, server, strict)).toBe(true);
    expect(finish()).toEqual(["Gamma", " first", " second late"]);
  });

  test("typing continued after own text the server holds, in one Yjs item: it follows after the copy of that text, in order", () => {
    const { server, web, device, finish } = start("Gamma first second");
    insertAt(device.model, 0, 18, " la");
    send(device.doc, server);
    pull(device, server, strict);
    send(server, web);
    // Typed at the caret after the sent text, into the same Yjs item; the Enter deletes the held part and splits it.
    insertAt(device.model, 0, 21, "te!");
    webEnter(web, 0, 5);
    send(web, server);
    expect(pull(device, server, strict)).toBe(true);
    expect(finish()).toEqual(["Gamma", " first second late!"]);
  });

  test("typing continued after own text the server took before the browser's Enter, which the browser had not seen: it stays whole after that text", () => {
    const { server, web, device, finish } = start("Gamma first second");
    insertAt(device.model, 0, 18, " la");
    send(device.doc, server);
    pull(device, server, strict);
    // One Yjs item, its first three units held; the browser presses Enter without them, so they stay where they are.
    insertAt(device.model, 0, 21, "te!");
    webEnter(web, 0, 5);
    send(web, server);
    expect(pull(device, server, strict)).toBe(false);
    expect(blocks(device.doc)).toEqual(["Gamma late!", " first second"]);
    expect(finish()).toEqual(["Gamma late!", " first second"]);
  });

  test("typing larger than one repair row stays where it is, whole", () => {
    const { server, web, device, finish } = start("Gamma first second");
    // 38,501 characters: past `MAX_REPAIR_BYTES` at three bytes each.
    const long = ` ${"long words ".repeat(3_500)}`;
    insertAt(device.model, 0, 18, long);
    webEnter(web, 0, 5);
    send(web, server);
    expect(pull(device, server, strict)).toBe(false);
    expect(finish()).toEqual([`Gamma${long}`, " first second"]);
  });

  test("typing inside bold text follows with its formatting: the marks the Enter deleted with the text count", () => {
    const doc = new Y.Doc();
    doc.clientID = 1;
    const node = new Y.XmlElement("paragraph");
    const text = new Y.XmlText();
    node.insert(0, [text]);
    doc.getXmlFragment(field).insert(0, [node]);
    text.insert(0, "Gamma ");
    text.insert(6, "bold words", { bold: {} });
    text.insert(16, " tail", {});
    const origin = Y.encodeStateAsUpdate(doc);
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    expect(insertAt(device.model, 0, 11, "XX")).toMatchObject({ ok: true });
    const textAt = (on: Y.Doc, block: number) => (on.getXmlFragment(field).get(block) as Y.XmlElement).get(0) as Y.XmlText;
    expect(textAt(device.doc, 0).toDelta()).toEqual([{ insert: "Gamma " }, { insert: "bold XXwords", attributes: { bold: {} } }, { insert: " tail" }]);
    // y-prosemirror's Enter at 5: the formatted tail is deleted, with its marks, and written into a new paragraph.
    web.transact(() => {
      const kept = textAt(web, 0);
      const delta = kept.toDelta() as { insert: string; attributes?: Record<string, unknown> }[];
      kept.delete(5, kept.length - 5);
      const moved = new Y.XmlText();
      const next = new Y.XmlElement("paragraph");
      next.insert(0, [moved]);
      web.getXmlFragment(field).insert(1, [next]);
      let at = 0;
      let position = 0;
      for (const { insert, attributes } of delta) {
        const from = Math.max(0, 5 - position);
        if (from < insert.length) {
          moved.insert(at, insert.slice(from), attributes ?? {});
          at += insert.length - from;
        }
        position += insert.length;
      }
    });
    send(web, server);
    expect(pull(device, server, strict)).toBe(true);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Gamma", " bold XXwords tail"]);
    for (const shown of [server, web, device.doc])
      expect(textAt(shown, 1).toDelta()).toEqual([{ insert: " " }, { insert: "bold XXwords", attributes: { bold: {} } }, { insert: " tail" }]);
  });

  test("a rebuilt document attached between the Enter's read and its repair: the move named the old document's text, and the typing stays, as on main", () => {
    const { server, web, device } = start("Gamma first second");
    insertAt(device.model, 0, 18, " late");
    webEnter(web, 0, 5);
    send(web, server);
    device.tracker.serverHolds(Y.snapshot(server).sv);
    send(server, device.doc);
    const rebuilt = replica(Y.encodeStateAsUpdate(device.doc), false);
    device.tracker.attach(rebuilt);
    expect(device.tracker.repair(Y.snapshot(server), strict)).toBe(false);
    expect(blocks(rebuilt)).toEqual(["Gamma late", " first second"]);
  });

  test("past 256 moves of characters waiting for one repair, the oldest are forgotten: their typing stays, the newest follows", () => {
    const count = 257;
    const texts = Array.from({ length: count }, (_, k) => `P${k} first second`);
    const origin = base(...texts);
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    texts.forEach((value, k) => insertAt(device.model, k, value.length, " late"));
    // One Enter per read, each stored and applied without its repair, the last paragraph's first.
    for (let k = count - 1; k >= 0; k--) {
      webEnter(web, k, `P${k}`.length);
      send(web, server);
      device.tracker.serverHolds(Y.snapshot(server).sv);
      send(server, device.doc);
    }
    expect(pull(device, server, strict)).toBe(true);
    send(device.doc, server);
    send(server, web);
    const shown = agree(server, web, device.doc);
    expect(shown.slice(0, 2)).toEqual(["P0", " first second late"]);
    expect(shown.slice(-2)).toEqual([`P${count - 1} late`, " first second"]);
  });
});

describe("the moved text written twice in one read (the Enter's copy and a paste, or a cut pasted twice): not sure, the typing stays", () => {
  const start = (...values: string[]) => {
    const origin = base(...values);
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    const finish = () => {
      expect(pull(device, server, strict)).toBe(false);
      send(device.doc, server);
      send(server, web);
      return agree(server, web, device.doc);
    };
    return { server, web, device, finish };
  };
  const paste = (web: Y.Doc, index: number, value: string) => web.transact(() => web.getXmlFragment(field).insert(index, [paragraph(value)]));
  const cut = (web: Y.Doc, block: number, from: number, length: number) =>
    web.transact(() => ((web.getXmlFragment(field).get(block) as Y.XmlElement).get(0) as Y.XmlText).delete(from, length));

  test("Enter, then a paste of the moved half as a paragraph elsewhere", () => {
    const { server, web, device, finish } = start("Gamma first second", "Omega");
    insertAt(device.model, 0, 18, " END");
    webEnter(web, 0, 5);
    paste(web, 3, " first second");
    send(web, server);
    expect(finish()).toEqual(["Gamma END", " first second", "Omega", " first second"]);
  });

  test("a paste of the half first, then Enter", () => {
    const { server, web, device, finish } = start("Gamma first second", "Omega");
    insertAt(device.model, 0, 18, " END");
    paste(web, 2, " first second");
    webEnter(web, 0, 5);
    send(web, server);
    expect(finish()).toEqual(["Gamma END", " first second", "Omega", " first second"]);
  });

  test("a cut pasted as a paragraph twice", () => {
    const { server, web, device, finish } = start("Gamma first second", "Omega");
    insertAt(device.model, 0, 11, "X");
    cut(web, 0, 5, 6);
    paste(web, 2, " first");
    paste(web, 1, " first");
    send(web, server);
    expect(finish()).toEqual(["GammaX second", " first", "Omega", " first"]);
  });

  test("a copy pasted first, then the cut pasted", () => {
    const { server, web, device, finish } = start("Gamma first second", "Omega");
    insertAt(device.model, 0, 11, "X");
    paste(web, 1, " first");
    cut(web, 0, 5, 6);
    paste(web, 3, " first");
    send(web, server);
    expect(finish()).toEqual(["GammaX second", " first", "Omega", " first"]);
  });

  test("a cut pasted once has one copy: the typing follows it", () => {
    const origin = base("Gamma first second", "Omega");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    insertAt(device.model, 0, 11, "X");
    cut(web, 0, 5, 6);
    paste(web, 2, " first");
    send(web, server);
    expect(pull(device, server, strict)).toBe(true);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Gamma second", "Omega", " firstX"]);
  });
});

describe("the check for characters moved within a paragraph runs only for a change that also makes a node", () => {
  test("another device's Backspaces and typing are compared with nothing; its Enter is, once", () => {
    const origin = base("Gamma first second");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    insertAt(device.model, 0, 18, " late");
    const infer = vi.spyOn(MoveTracker.prototype as unknown as { inferMoves: () => void }, "inferMoves");
    try {
      const text = () => (web.getXmlFragment(field).get(0) as Y.XmlElement).get(0) as Y.XmlText;
      for (let k = 0; k < 20; k++) {
        text().delete(text().length - 1, 1);
        send(web, server);
        pull(device, server);
        text().insert(text().length, "x");
        send(web, server);
        pull(device, server);
      }
      expect(infer).toHaveBeenCalledTimes(0);
      webEnter(web, 0, 5);
      send(web, server);
      pull(device, server);
      expect(infer).toHaveBeenCalledTimes(1);
    } finally {
      infer.mockRestore();
    }
  });

  test("an Enter and the Backspace that joins it back in one read make no node that stays: compared with nothing", () => {
    const origin = base("Gamma first second");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    insertAt(device.model, 0, 18, " late");
    const infer = vi.spyOn(MoveTracker.prototype as unknown as { inferMoves: () => void }, "inferMoves");
    try {
      webEnter(web, 0, 5);
      webJoin(web, 1);
      send(web, server);
      pull(device, server, strict);
      expect(infer).toHaveBeenCalledTimes(0);
    } finally {
      infer.mockRestore();
    }
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toHaveLength(1);
  });

  test("an Enter in a paragraph the iPad removed: characters out of a text node no longer shown, compared with nothing", () => {
    const origin = base("Alpha", "Gamma first second");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    const infer = vi.spyOn(MoveTracker.prototype as unknown as { inferMoves: () => void }, "inferMoves");
    try {
      webEnter(web, 1, 5);
      send(web, server);
      pull(device, server, strict);
      expect(infer).toHaveBeenCalledTimes(0);
    } finally {
      infer.mockRestore();
    }
  });
});

// To fix before the Document editor is switched on (the editor README, "Not yet supported"): a settle takes the server's
// deletion of the source for the other device's move, though its copy may be where nothing shows it.
describe("a settle needs to see where the other device's copy of the text went", () => {
  /** The iPad removes "ab" and sends it, then joins "XYZ" into "Alpha"; the browser, not knowing, joins "XYZ" into "ab". */
  function collectedCopy() {
    const origin = base("Alpha", "ab", "XYZ");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    expect(apply(device.model, { type: "deleteBlock", block: ref(device, 1) })).toMatchObject({ ok: true });
    send(device.doc, server);
    pull(device, server);
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    expect(blocks(device.doc)).toEqual(["AlphaXYZ"]);
    webJoin(web, 2);
    send(web, server);
    return { server, web, device };
  }

  test("the fault's setup: the server collected the browser's copy with the paragraph the iPad removed, and shows XYZ nowhere", () => {
    const { server, device } = collectedCopy();
    expect(blocks(server)).toEqual(["Alpha"]);
    expect(blocks(device.doc)).toEqual(["AlphaXYZ"]);
  });

  test.fails("FAULT: the iPad's removal of a paragraph reached the server before the browser joined text into it: the browser's copy arrives collected, and the iPad's settle leaves the text nowhere", () => {
    const { server, web, device } = collectedCopy();
    pull(device, server);
    expect(blocks(device.doc)).toEqual(["AlphaXYZ"]);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["AlphaXYZ"]);
  });

  test("the browser's copy of the joined text is shown, and the same read brings collected text from elsewhere: the iPad's copy settles", () => {
    const origin = base("Alpha", "ab", "XYZ", "Z9");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 1), next: ref(device, 2) })).toMatchObject({ ok: true });
    expect(blocks(device.doc)).toEqual(["Alpha", "abXYZ", "Z9"]);
    webJoin(web, 2);
    // Typed into a paragraph and the paragraph removed before the iPad reads: the server collects that text.
    typeAt(web, 2, 2, "tmp");
    web.getXmlFragment(field).delete(2, 1);
    send(web, server);
    expect(blocks(server)).toEqual(["Alpha", "abXYZ"]);
    expect(pull(device, server)).toBe(true);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Alpha", "abXYZ"]);
  });
});

describe("another device's text moved into a paragraph an own move removed", () => {
  test("the browser joins text into an empty paragraph the iPad's Backspace removed: the paragraph is made again with it", () => {
    const origin = base("Alpha", "", "Gamma");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    expect(blocks(device.doc)).toEqual(["Alpha", "Gamma"]);
    webJoin(web, 2);
    send(web, server);
    expect(blocks(server)).toEqual(["Alpha", "Gamma"]);
    expect(pull(device, server)).toBe(true);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Alpha", "Gamma"]);
  });

  test("the browser typed that text into the empty paragraph: typing only, it stays deleted with it", () => {
    const origin = base("Alpha", "", "Gamma");
    const server = replica(origin);
    const web = replica(origin);
    const device = readIpad(origin, server);
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    typeAt(web, 1, 0, "Typed");
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Alpha", "Gamma"]);
  });
});
