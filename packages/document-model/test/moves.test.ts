import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, DOCUMENT_REPAIR_ORIGIN } from "../src/index";
import { agree, apply, base, blocks, count, endOf, field, ipad, pull, ref, replica, send, typeAt } from "./moves-fixture";

/**
 * Moves and their repair with plain Yjs replicas: an iPad (the model and a `MoveTracker` on a document that keeps
 * deleted content), the browser (direct Yjs writes as y-tiptap makes them) and the server (a document that collects
 * garbage, as the server's does). Each scenario names its delivery order.
 */

describe("a join while the browser types into the joined paragraph", () => {
  const start = () => {
    const origin = base("Alpha line", "Beta line");
    const server = replica(origin);
    const web = replica(origin);
    const device = ipad(origin);
    return { server, web, device };
  };

  test("offline: the browser's saved typing is rescued once into the joined paragraph, where it was typed", () => {
    const { server, web, device } = start();
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    typeAt(web, 1, endOf(web, 1), " wjoinlost");
    typeAt(web, 1, 4, " wmid");
    send(web, server);
    expect(device.tracker.unsettled(Y.snapshot(server))).toBe(true);
    // Before sending, the iPad reads the server: it sees the typing inside the paragraph it deleted.
    expect(pull(device, server)).toBe(true);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Alpha lineBeta wmid line wjoinlost"]);
    expect(device.tracker.unsettled(Y.snapshot(server))).toBe(false);
    // Read again: nothing more to do.
    expect(pull(device, server)).toBe(false);
  });

  test("without the repair the typing is lost on every side (the fault it removes)", () => {
    const origin = base("Alpha line", "Beta line");
    const server = replica(origin);
    const web = replica(origin);
    const doc = replica(origin, false);
    const model = bindDocument(doc.getXmlFragment(field));
    expect(apply(model, { type: "joinBlocks", block: model.project().blocks[0]!.ref, next: model.project().blocks[1]!.ref })).toMatchObject({ ok: true });
    typeAt(web, 1, endOf(web, 1), " wjoinlost");
    send(web, server);
    send(server, doc);
    send(doc, server);
    send(server, web);
    expect(agree(server, web, doc)).toEqual(["Alpha lineBeta line"]);
  });

  test("the join reaches the server one request before the rescue, with a read between: the rescue stays", () => {
    const { server, web, device } = start();
    apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) });
    typeAt(web, 1, endOf(web, 1), " wjoinlost");
    send(web, server);
    expect(pull(device, server)).toBe(true);
    const [join, rescue] = device.written;
    expect(device.written).toHaveLength(2);
    Y.applyUpdate(server, join!);
    // The server shows the rescued typing deleted now, by the join's deletion of its paragraph.
    pull(device, server);
    Y.applyUpdate(server, rescue!);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Alpha lineBeta line wjoinlost"]);
    expect(pull(device, server)).toBe(false);
  });

  test("the typing reaches the iPad in an ordinary read while its join waits to be sent", () => {
    const { server, web, device } = start();
    apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) });
    typeAt(web, 1, endOf(web, 1), " w1");
    send(web, server);
    pull(device, server);
    typeAt(web, 1, endOf(web, 1), " w2");
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Alpha lineBeta line w1 w2"]);
  });

  test("the join reaches the server first: typing that reached it after is the round trip the web has too", () => {
    const { server, web, device } = start();
    apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) });
    expect(pull(device, server)).toBe(false);
    send(device.doc, server);
    typeAt(web, 1, endOf(web, 1), " wlate");
    send(web, server);
    pull(device, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Alpha lineBeta line"]);
  });

  // The iPad's stored copy went (its edits were locked), so its rows are opened on what the server holds by now.
  test.each(["the browser that wrote the line", "another browser"])("the unsent join is replayed on a state that has the typing already, from %s: it is rescued once", (who) => {
    const { server, web, device } = start();
    apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) });
    // The browser that wrote "Beta line" types on: Yjs keeps the line and the typing as one item, which the join deletes.
    if (who === "the browser that wrote the line") web.clientID = 1;
    typeAt(web, 1, endOf(web, 1), " wjoinlost");
    send(web, server);
    const again = ipad(Y.encodeStateAsUpdate(server), [device.doc.clientID]);
    for (const row of device.written) again.tracker.replay(row, () => Y.applyUpdate(again.doc, row));
    expect(blocks(again.doc)).toEqual(["Alpha lineBeta line"]);
    expect(pull(again, server)).toBe(true);
    send(again.doc, server);
    send(server, web);
    expect(agree(server, web, again.doc)).toEqual(["Alpha lineBeta line wjoinlost"]);
    expect(pull(again, server)).toBe(false);
  });

  test("after a relaunch the replayed rows show the rescue was done: it is not written twice", () => {
    const { server, web, device } = start();
    apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) });
    typeAt(web, 1, endOf(web, 1), " wjoinlost");
    send(web, server);
    const known = Y.encodeStateAsUpdate(server);
    pull(device, server);
    // The app is killed before anything is sent. The new build applies server state, then its rows, in order.
    const rows = [...device.written];
    const rebuilt = ipad(known);
    for (const row of rows) rebuilt.tracker.replay(row, () => Y.applyUpdate(rebuilt.doc, row));
    expect(rebuilt.tracker.repair(Y.snapshot(server))).toBe(false);
    expect(rebuilt.tracker.unsettled(Y.snapshot(server))).toBe(true);
    send(rebuilt.doc, server);
    send(server, web);
    expect(agree(server, web, rebuilt.doc)).toEqual(["Alpha lineBeta line wjoinlost"]);
  });

  test("relaunched once the join was acknowledged and the rescue not: the replayed rescue is not settled away", () => {
    const { server, web, device } = start();
    const origin = Y.encodeStateAsUpdate(server);
    apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) });
    typeAt(web, 1, endOf(web, 1), " wjoinlost");
    send(web, server);
    const read = Y.encodeStateAsUpdate(server, Y.encodeStateVector(device.doc));
    pull(device, server);
    const [join, rescue] = device.written;
    Y.applyUpdate(server, join!);
    // As a build orders them: the body, the acknowledged join and the stored read by sequence, then the unsent rescue.
    const rebuilt = ipad(origin);
    rebuilt.tracker.replay(join!, () => Y.applyUpdate(rebuilt.doc, join!));
    Y.applyUpdate(rebuilt.doc, read);
    rebuilt.tracker.replay(rescue!, () => Y.applyUpdate(rebuilt.doc, rescue!));
    expect(blocks(rebuilt.doc)).toEqual(["Alpha lineBeta line wjoinlost"]);
    pull(rebuilt, server);
    send(rebuilt.doc, server);
    send(server, web);
    expect(agree(server, web, rebuilt.doc)).toEqual(["Alpha lineBeta line wjoinlost"]);
  });

  test("killed between the join and the read: the next build finds the typing and rescues it", () => {
    const { server, web, device } = start();
    apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) });
    const rows = [...device.written];
    typeAt(web, 1, endOf(web, 1), " wjoinlost");
    send(web, server);
    // The new build applies what the server held when it last read (the original), its row, then reads.
    const rebuilt = ipad(base("Alpha line", "Beta line"));
    for (const row of rows) rebuilt.tracker.replay(row, () => Y.applyUpdate(rebuilt.doc, row));
    expect(pull(rebuilt, server)).toBe(true);
    send(rebuilt.doc, server);
    send(server, web);
    expect(agree(server, web, rebuilt.doc)).toEqual(["Alpha lineBeta line wjoinlost"]);
  });

  test("a build that stored the read but not the rescue rescues it from the replayed rows", () => {
    const { server, web, device } = start();
    apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) });
    const rows = [...device.written];
    typeAt(web, 1, endOf(web, 1), " wjoinlost");
    send(web, server);
    // Server state (with the typing) is applied before the unsent join row, as a session build does.
    const rebuilt = ipad(Y.encodeStateAsUpdate(server));
    for (const row of rows) rebuilt.tracker.replay(row, () => Y.applyUpdate(rebuilt.doc, row));
    expect(blocks(rebuilt.doc)).toEqual(["Alpha lineBeta line"]);
    expect(rebuilt.tracker.repair(Y.snapshot(server))).toBe(true);
    send(rebuilt.doc, server);
    send(server, web);
    expect(agree(server, web, rebuilt.doc)).toEqual(["Alpha lineBeta line wjoinlost"]);
  });

  test("the browser deletes a word of the paragraph the iPad joined: the deletion holds", () => {
    const { server, web, device } = start();
    apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) });
    ((web.getXmlFragment(field).get(1) as Y.XmlElement).get(0) as Y.XmlText).delete(4, 5);
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Alpha lineBeta"]);
  });

  test("repair meets undo: undoing the join after the rescue keeps every text once", () => {
    const { server, web, device } = start();
    const manager = new Y.UndoManager(device.doc.getXmlFragment(field), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]) });
    apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) });
    typeAt(web, 1, endOf(web, 1), " wjoinlost");
    send(web, server);
    pull(device, server);
    // The repair is not the person's step: undo takes back the join only.
    manager.undo();
    expect(blocks(device.doc)).toEqual(["Alpha line wjoinlost", "Beta line"]);
    expect(pull(device, server)).toBe(false);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Alpha line wjoinlost", "Beta line"]);
    manager.redo();
    send(device.doc, server);
    send(server, web);
    expect(pull(device, server)).toBe(false);
    for (const token of ["Alpha line", "Beta line", "wjoinlost"]) expect(count(server, token)).toBe(1);
    agree(server, web, device.doc);
  });
});

describe("two iPads join the same paragraphs while the browser types", () => {
  test("the first join to reach the server keeps its copy; the other iPad drops its own and rescues nothing twice", () => {
    const origin = base("Alpha line", "Beta line");
    const server = replica(origin);
    const web = replica(origin);
    const a = ipad(origin);
    const b = ipad(origin);
    apply(a.model, { type: "joinBlocks", block: ref(a, 0), next: ref(a, 1) });
    apply(b.model, { type: "joinBlocks", block: ref(b, 0), next: ref(b, 1) });
    typeAt(web, 1, endOf(web, 1), " wjoinlost");
    send(web, server);
    pull(a, server);
    send(a.doc, server);
    // B reads after A's join reached the server: the paragraph's text is deleted there, so B's copy goes.
    expect(b.tracker.unsettled(Y.snapshot(server))).toBe(true);
    pull(b, server);
    send(b.doc, server);
    pull(a, server);
    send(server, web);
    expect(agree(server, web, a.doc, b.doc)).toEqual(["Alpha lineBeta line wjoinlost"]);
  });

  test("both read before either join reaches the server: the joined text shows twice, nothing is lost (the window)", () => {
    const origin = base("Alpha line", "Beta line");
    const server = replica(origin);
    const web = replica(origin);
    const a = ipad(origin);
    const b = ipad(origin);
    apply(a.model, { type: "joinBlocks", block: ref(a, 0), next: ref(a, 1) });
    apply(b.model, { type: "joinBlocks", block: ref(b, 0), next: ref(b, 1) });
    typeAt(web, 1, endOf(web, 1), " wjoinlost");
    send(web, server);
    pull(a, server);
    pull(b, server);
    send(a.doc, server);
    send(b.doc, server);
    pull(a, server);
    pull(b, server);
    send(server, web);
    agree(server, web, a.doc, b.doc);
    expect(count(server, "Beta line")).toBe(2);
    expect(count(server, "wjoinlost")).toBe(2);
  });
});

describe("Enter in a paragraph with two text nodes while the browser rewrites it", () => {
  /** The browser's rewrite of a two-node paragraph as y-tiptap's `updateYText` writes it: the second node's text
   * appended to the first, the typing after it, and the second node deleted. */
  function rewrite(web: Y.Doc, typed: string) {
    const paragraph = web.getXmlFragment(field).get(0) as Y.XmlElement;
    const [first, second] = paragraph.toArray() as Y.XmlText[];
    web.transact(() => {
      first!.insert(first!.length, second!.toString() + typed);
      paragraph.delete(1, 1);
    });
  }

  for (const [where, offset, readFirst, expected, twice] of [
    // Split after "wqy": the longer right half stays in place, its emptied first node with it, so the browser's rewrite
    // of that node lands in the second paragraph whatever the order, and the split holds.
    ["between the nodes, read before the send", 3, true, ["wqy", "iqxkwend"], undefined],
    ["between the nodes, sent before the read", 3, false, ["wqy", "iqxkwend"], undefined],
    // Split after "wqyiq": the left half stays; the browser copied "xk" into the first node, so the moved half settles.
    ["inside the second node, read before the send", 5, true, ["wqyiqxkwend", ""], undefined],
    // Both copies of "xk" reached the server before either side saw the other's: the window a read before the send
    // closes (the README, "What remains").
    ["inside the second node, sent before the read", 5, false, ["wqyiqxkwend", "xk"], "xk"],
  ] as const) {
    test(`${where}: ${twice ? `"${twice}" twice (the window)` : "each character once"}`, () => {
      const origin = base(["wqy", "iqxk"]);
      const server = replica(origin);
      const web = replica(origin);
      const device = ipad(origin);
      expect(apply(device.model, { type: "splitBlock", block: ref(device, 0), offset })).toMatchObject({ ok: true });
      rewrite(web, "wend");
      send(web, server);
      if (readFirst) pull(device, server);
      send(device.doc, server);
      pull(device, server);
      send(device.doc, server);
      send(server, web);
      const shown = agree(server, web, device.doc);
      expect(shown).toEqual(expected);
      for (const token of ["wqy", "iq", "xk", "wend"]) expect(count(server, token)).toBe(token === twice ? 2 : 1);
    });
  }

  test("without the browser's rewrite, the split stays", () => {
    const origin = base(["wqy", "iqxk"]);
    const server = replica(origin);
    const web = replica(origin);
    const device = ipad(origin);
    apply(device.model, { type: "splitBlock", block: ref(device, 0), offset: 5 });
    typeAt(web, 0, 0, "w0");
    send(web, server);
    expect(pull(device, server)).toBe(false);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["w0wqyiq", "xk"]);
  });
});

describe("typing into a text node the browser merged away", () => {
  /** y-tiptap's `mergeNextYText`: the browser appends its second node's text to the first and deletes it. */
  function merge(web: Y.Doc) {
    const paragraph = web.getXmlFragment(field).get(0) as Y.XmlElement;
    const [first, second] = paragraph.toArray() as Y.XmlText[];
    web.transact(() => {
      first!.applyDelta([{ retain: first!.length }, ...second!.toDelta()]);
      paragraph.delete(1, 1);
    });
  }

  test("sent before the iPad read the merge: the server holds the typing inside the deleted node, and it stays lost, as on main", () => {
    const origin = base(["iqx", "wqy"]);
    const server = replica(origin);
    const web = replica(origin);
    const device = ipad(origin);
    merge(web);
    send(web, server);
    expect(
      apply(device.model, {
        type: "replaceText",
        range: { from: { block: ref(device, 0), offset: 6 }, to: { block: ref(device, 0), offset: 6 } },
        text: "izafter",
      }),
    ).toMatchObject({ ok: true });
    // Typing into a text node that follows another one asks for a read before it leaves (the next test).
    expect(device.tracker.unsettled(Y.snapshot(server))).toBe(true);
    // Sent without it: on the server the typing is inside the deleted node. Acknowledged text never follows.
    send(device.doc, server);
    expect(blocks(server)).toEqual(["iqxwqy"]);
    expect(pull(device, server)).toBe(false);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["iqxwqy"]);
    expect(device.tracker.unsettled(Y.snapshot(server))).toBe(false);
  });

  test("read before sending: the typing is moved before it leaves", () => {
    const origin = base(["iqx", "wqy"]);
    const server = replica(origin);
    const web = replica(origin);
    const device = ipad(origin);
    merge(web);
    send(web, server);
    apply(device.model, {
      type: "replaceText",
      range: { from: { block: ref(device, 0), offset: 6 }, to: { block: ref(device, 0), offset: 6 } },
      text: "izafter",
    });
    expect(pull(device, server)).toBe(true);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["iqxwqyizafter"]);
  });

  for (const sentFirst of [false, true]) {
    test(`typing the browser saw moves with its merge; ${sentFirst ? "the rest, sent before the read, stays lost" : "only the rest follows"}`, () => {
      const origin = base(["iqx", "wqy"]);
      const server = replica(origin);
      const web = replica(origin);
      const device = ipad(origin);
      const at = (offset: number) => ({ from: { block: ref(device, 0), offset }, to: { block: ref(device, 0), offset } });
      apply(device.model, { type: "replaceText", range: at(6), text: "zz" });
      send(device.doc, server);
      send(server, web);
      apply(device.model, { type: "replaceText", range: at(8), text: "yy" });
      merge(web);
      send(web, server);
      if (sentFirst) send(device.doc, server);
      pull(device, server);
      send(device.doc, server);
      send(server, web);
      // Sent before the read, "yy" arrived inside the deleted node: the server holds it, and it stays lost, as on main.
      expect(agree(server, web, device.doc)).toEqual([sentFirst ? "iqxwqyzz" : "iqxwqyzzyy"]);
      expect(pull(device, server)).toBe(false);
    });
  }

  test("the browser deleted the node's text instead of moving it: the iPad's typing goes with it", () => {
    const origin = base(["iqx", "wqy"]);
    const server = replica(origin);
    const web = replica(origin);
    const device = ipad(origin);
    (web.getXmlFragment(field).get(0) as Y.XmlElement).delete(1, 1);
    send(web, server);
    apply(device.model, {
      type: "replaceText",
      range: { from: { block: ref(device, 0), offset: 6 }, to: { block: ref(device, 0), offset: 6 } },
      text: "izafter",
    });
    send(device.doc, server);
    expect(pull(device, server)).toBe(false);
    expect(agree(server, device.doc)).toEqual(["iqx"]);
  });
});

describe("a history restore, which replaces every block with fresh copies of a version's text", () => {
  /** The server replaces every block with fresh copies of `texts`, in one transaction (the server's `setProsemirrorJSON`). */
  const restore = (server: Y.Doc, ...texts: string[]) =>
    server.transact(() => {
      const fragment = server.getXmlFragment(field);
      fragment.delete(0, fragment.length);
      fragment.insert(
        0,
        texts.map((value) => {
          const paragraph = new Y.XmlElement("paragraph");
          paragraph.insert(0, [new Y.XmlText(value)]);
          return paragraph;
        }),
      );
    });

  test("own typing the server held at the read before, in a paragraph the restore replaced: the restore removed it, and it stays removed", () => {
    const origin = base("Live alpha", "Live beta");
    const server = replica(origin);
    const device = ipad(origin);
    typeAt(device.doc, 1, endOf(device.doc, 1), " isent");
    send(device.doc, server);
    expect(pull(device, server)).toBe(false);
    restore(server, "Live alpha", "Live beta");
    expect(pull(device, server)).toBe(false);
    send(device.doc, server);
    expect(agree(server, device.doc)).toEqual(["Live alpha", "Live beta"]);
  });

  for (const known of ["acknowledged", "read with the restore"] as const) {
    test(`own typing sent since the last read stays removed: the server held it from its acknowledgment (${known})`, () => {
      const origin = base("Live alpha", "Live beta");
      const server = replica(origin);
      const device = ipad(origin);
      device.tracker.serverHolds(Y.snapshot(server).sv);
      typeAt(device.doc, 1, endOf(device.doc, 1), " isent");
      const row = Y.encodeStateAsUpdate(device.doc, Y.encodeStateVector(server));
      send(device.doc, server);
      if (known === "acknowledged") device.tracker.acknowledged(row);
      restore(server, "Live alpha", "Live beta");
      expect(pull(device, server)).toBe(false);
      send(device.doc, server);
      expect(agree(server, device.doc)).toEqual(["Live alpha", "Live beta"]);
    });
  }

  for (const order of ["read before sending", "sent before the read"] as const) {
    test(`own typing made offline in a paragraph the restore replaced follows the restored copy only while unsent; an own new paragraph stays (${order})`, () => {
      const origin = base("Hist alpha", "Hist beta");
      const server = replica(origin);
      const device = ipad(origin);
      device.tracker.serverHolds(Y.snapshot(server).sv);
      typeAt(device.doc, 0, endOf(device.doc, 0), " ihidden");
      // A paragraph of its own that the restore did not see.
      const paragraph = new Y.XmlElement("paragraph");
      paragraph.insert(0, [new Y.XmlText("isurvive")]);
      device.doc.getXmlFragment(field).insert(2, [paragraph]);
      restore(server, "Hist alpha", "Hist beta");
      if (order === "sent before the read") send(device.doc, server);
      // Sent before the read, the server holds the typing: the restore removed it, and it stays removed.
      expect(pull(device, server)).toBe(order === "read before sending");
      send(device.doc, server);
      expect(agree(server, device.doc)).toEqual([order === "read before sending" ? "Hist alpha ihidden" : "Hist alpha", "Hist beta", "isurvive"]);
    });
  }
});

describe("a node another replica removed around own text, with nothing to follow", () => {
  test("the browser merges away an empty text node the iPad's join filled: the joined text stays once", () => {
    const origin = base(["iqx", ""], "next");
    const server = replica(origin);
    const web = replica(origin);
    const device = ipad(origin);
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    const merged = web.getXmlFragment(field).get(0) as Y.XmlElement;
    web.transact(() => {
      (merged.get(0) as Y.XmlText).insert(3, "w");
      merged.delete(1, 1);
    });
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["iqxwnext"]);
    expect(pull(device, server)).toBe(false);
  });

  test("undoing typing that made a text node removes it while the browser joined text into it: the text comes back", () => {
    const origin = base("Alpha", [], "Beta");
    const server = replica(origin);
    const web = replica(origin);
    const device = ipad(origin);
    apply(device.model, { type: "replaceText", range: { from: { block: ref(device, 1), offset: 0 }, to: { block: ref(device, 1), offset: 0 } }, text: "two" });
    send(device.doc, server);
    send(server, web);
    // The browser's Backspace at the start of "Beta": its text goes into the text node the iPad's typing made.
    const fragment = web.getXmlFragment(field);
    web.transact(() => {
      ((fragment.get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(3, "Beta");
      fragment.delete(2, 1);
    });
    send(web, server);
    // The iPad's undo of its typing deletes the text node the typing made, as Yjs's undo manager does.
    device.doc.transact(() => (device.doc.getXmlFragment(field).get(1) as Y.XmlElement).delete(0, 1), DOCUMENT_EDIT_ORIGIN);
    expect(pull(device, server)).toBe(true);
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual(["Alpha", "Beta"]);
  });

  for (const order of ["read before sending", "sent before the read"] as const) {
    test(`Backspace on the web in a paragraph empty there while the iPad typed into it: ${order === "read before sending" ? "the paragraph comes back" : "the typing stays lost, as on main"}`, () => {
      const origin = base("Alpha", [], "Gamma");
      const server = replica(origin);
      const web = replica(origin);
      const device = ipad(origin);
      pull(device, server);
      web.getXmlFragment(field).delete(1, 1);
      send(web, server);
      apply(device.model, {
        type: "replaceText",
        range: { from: { block: ref(device, 1), offset: 0 }, to: { block: ref(device, 1), offset: 0 } },
        text: "typed",
      });
      // Typing into a paragraph that holds nothing the server holds asks for a read before it leaves.
      expect(device.tracker.unsettled(Y.snapshot(server))).toBe(true);
      // Sent first, the typing is inside the deleted paragraph on the server, which holds it: delete wins.
      if (order === "sent before the read") send(device.doc, server);
      expect(pull(device, server)).toBe(order === "read before sending");
      send(device.doc, server);
      send(server, web);
      expect(agree(server, web, device.doc)).toEqual(order === "read before sending" ? ["Alpha", "typed", "Gamma"] : ["Alpha", "Gamma"]);
      expect(pull(device, server)).toBe(false);
    });
  }

  test("the browser deleted a paragraph holding typing it had read: the deletion holds", () => {
    const origin = base("Alpha", [], "Gamma");
    const server = replica(origin);
    const web = replica(origin);
    const device = ipad(origin);
    apply(device.model, {
      type: "replaceText",
      range: { from: { block: ref(device, 1), offset: 0 }, to: { block: ref(device, 1), offset: 0 } },
      text: "typed",
    });
    send(device.doc, server);
    pull(device, server);
    send(server, web);
    web.getXmlFragment(field).delete(1, 1);
    send(web, server);
    expect(pull(device, server)).toBe(false);
    expect(agree(server, device.doc)).toEqual(["Alpha", "Gamma"]);
  });
});

test("Enter keeping the left half empties the text node after the caret: typing into it that arrives after the split stays", () => {
  const origin = base(["iqxlong", "wqy"]);
  const server = replica(origin);
  const web = replica(origin);
  const device = ipad(origin);
  expect(apply(device.model, { type: "splitBlock", block: ref(device, 0), offset: 6 })).toMatchObject({ ok: true });
  typeAt(web, 0, 3, "W", 1);
  // The split reaches the server first: no read lets a repair carry the browser's typing.
  send(device.doc, server);
  send(web, server);
  send(server, device.doc);
  send(server, web);
  expect(agree(server, web, device.doc)).toEqual(["iqxlonW", "gwqy"]);
});

for (const order of ["read before sending", "sent before the read"] as const) {
  test(`typing in a text node of its own beside the browser's, in a paragraph the browser joined away: ${order === "read before sending" ? "it follows the browser's copy" : "sent first, it stays lost, as on main"}`, () => {
    const origin = base("Alpha", ["wqy", ""]);
    const server = replica(origin);
    const web = replica(origin);
    const device = ipad(origin);
    // Own typing in the paragraph's second text node, the empty one.
    typeAt(device.doc, 1, 0, "iz", 1);
    expect(blocks(device.doc)).toEqual(["Alpha", "wqyiz"]);
    expect(device.tracker.unsettled(Y.snapshot(server))).toBe(true);
    const fragment = web.getXmlFragment(field);
    web.transact(() => {
      ((fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(5, "wqy");
      fragment.delete(1, 1);
    });
    send(web, server);
    if (order === "sent before the read") send(device.doc, server);
    expect(pull(device, server)).toBe(order === "read before sending");
    send(device.doc, server);
    send(server, web);
    expect(agree(server, web, device.doc)).toEqual([order === "read before sending" ? "Alphawqyiz" : "Alphawqy"]);
  });
}

test("a move of an edit the build refused and rolled back is forgotten with the document it was made in", () => {
  const origin = base("Alpha line", "Beta line");
  const server = replica(origin);
  const device = ipad(origin);
  expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
  expect(device.tracker.unsettled(Y.snapshot(server))).toBe(true);
  // Rebuilt from what was released before the join, with a client ID of its own, as the editing context does.
  const rebuilt = replica(origin, false);
  device.tracker.attach(rebuilt);
  expect(device.tracker.unsettled(Y.snapshot(server))).toBe(false);
  device.tracker.destroy();
});

test("a repair is an ordinary local update in its own origin", () => {
  const origin = base("Alpha line", "Beta line");
  const server = replica(origin);
  const web = replica(origin);
  const device = ipad(origin);
  const origins: unknown[] = [];
  device.doc.on("afterTransaction", (transaction: Y.Transaction) => {
    if (transaction.local) origins.push(transaction.origin);
  });
  apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) });
  typeAt(web, 1, endOf(web, 1), " w");
  send(web, server);
  pull(device, server);
  expect(origins.at(-1)).toBe(DOCUMENT_REPAIR_ORIGIN);
});
