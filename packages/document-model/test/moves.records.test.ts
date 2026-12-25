import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DOCUMENT_EDIT_ORIGIN, standsFor, writtenBy, type EditIntent, type Written } from "../src/index";
import { base, blocks, field, ipad, pull, replica, send, typeAt } from "./moves-fixture";
import { flat, isText, range, units } from "./written-fixture";

vi.setConfig({ testTimeout: 60_000 }); // Every order of undo and redo takes a second or two, and longer on a busy machine.

/**
 * A page opened again with rows that tell what they wrote (`MoveTracker.replay`): their moves are read from that. Each
 * case also says what comparing text makes of the same rows, which is what happens to a row that tells nothing.
 */

type Row = { bytes: Uint8Array; written: Written | undefined };

/** An iPad whose rows keep what each edit wrote, as its journal does. */
function editing(update: Uint8Array, client = 9) {
  const device = ipad(update);
  device.doc.clientID = client;
  device.tracker.addOwn(client);
  const fragment = device.doc.getXmlFragment(field);
  const rows: Row[] = [];
  let written: Written | undefined;
  device.doc.on("afterTransaction", (transaction: Y.Transaction) => (written = transaction.local ? writtenBy(fragment, transaction) : written));
  device.doc.on("update", (bytes: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
    if (transaction.local) rows.push({ bytes, written });
  });
  const history = new Y.UndoManager(fragment, { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  const refAt = (index: number) => device.model.project().blocks[index]!.ref;
  return {
    ...device,
    rows,
    history,
    apply: (intent: EditIntent) => expect(device.model.apply(intent, device.model.project().revision)).toMatchObject({ ok: true }),
    type: (index: number, from: number, text: string, to = from) =>
      device.model.apply({ type: "replaceText", range: range(refAt(index), from, to), text }, device.model.project().revision),
    ref: refAt,
  };
}

/** One row of several, as the journal merges them. */
const merged = (rows: readonly Row[]): Row => ({
  bytes: Y.mergeUpdates(rows.map(({ bytes }) => bytes)),
  written: {
    typed: rows.flatMap((row) => row.written!.typed),
    copies: rows.flatMap((row) => row.written!.copies),
    gone: rows.flatMap((row) => row.written!.gone),
    undone: false,
  } as Written,
});

/** The page opened again on what the server held, with rows that tell what they wrote or do not. */
function reopened(body: Uint8Array, rows: readonly Row[], told: boolean) {
  const device = ipad(body);
  device.doc.clientID = 10;
  device.tracker.addOwn(10);
  const held = Y.snapshot(device.doc);
  device.tracker.serverHolds(held.sv, held.ds);
  for (const { bytes, written } of rows) device.tracker.replay(bytes, () => Y.applyUpdate(device.doc, bytes), undefined, told ? written! : undefined);
  return device;
}

/** What the page shows once the reopened iPad read the server and sent everything. */
function ends(body: Uint8Array, rows: readonly Row[], server: Y.Doc, told: boolean) {
  const [held, device] = [replica(Y.encodeStateAsUpdate(server)), reopened(body, rows, told)];
  pull(device, held);
  send(device.doc, held);
  expect([...units(device.doc).values()].join("")).toBe([...units(held).values()].join(""));
  return blocks(held);
}

/** The browser joins a line onto another: its text goes to the end of that one, and the line goes. */
function join(web: Y.Doc, from: number, to: number) {
  const fragment = web.getXmlFragment(field);
  const text = (index: number) => (fragment.get(index) as Y.XmlElement).get(0) as Y.XmlText;
  web.transact(() => {
    text(to).insert(text(to).length, text(from).toString());
    fragment.delete(from, 1);
  });
}

/** A page on the server, open in the browser and on an iPad. */
function start(...lines: string[]) {
  const body = base(...lines);
  const web = replica(body);
  web.clientID = 4;
  const device = editing(body);
  return {
    body,
    server: replica(body),
    web,
    device,
    joins: (index: number) => device.apply({ type: "joinBlocks", block: device.ref(index), next: device.ref(index + 1) }),
  };
}
const [told, byText] = [true, false];

/** "The place", a line break and "aaaa" in one line, with "Next" under it. */
function placePage() {
  const doc = replica(base("The place", "Next"), false);
  doc.clientID = 2;
  const end = new Y.XmlText();
  end.insert(0, "aaaa");
  (doc.getXmlFragment(field).get(0) as Y.XmlElement).insert(1, [new Y.XmlElement("hardBreak"), end]);
  return doc;
}

describe("typing in the browser goes with the words it was typed in", () => {
  it("not with equal ones the iPad typed beside them, in the row that then moved the line", () => {
    const { body, server, web, device, joins } = start("- ", "Buy milk");
    device.type(1, 4, "milk ");
    joins(0);
    typeAt(web, 1, 5, "...");
    send(web, server);
    expect(ends(body, [merged(device.rows)], server, told)).toEqual(["- Buy milk m...ilk"]);
    expect(ends(body, [merged(device.rows)], server, byText)).toEqual(["- Buy m...ilk milk"]);
    // Rows of their own say it by their order.
    for (const how of [told, byText]) expect(ends(body, device.rows, server, how)).toEqual(["- Buy milk m...ilk"]);
  });

  it("not with equal ones the iPad typed elsewhere, when it deleted the line: the deletion holds", () => {
    const { body, server, web, device } = start("milk", "Next");
    device.apply({ type: "deleteBlock", block: device.ref(0) });
    device.type(0, 4, " milk");
    typeAt(web, 0, 2, "...");
    send(web, server);
    expect(ends(body, [merged(device.rows)], server, told)).toEqual(["Next milk"]);
    expect(ends(body, device.rows, server, byText)).toEqual(["Next milk"]);
    expect(ends(body, [merged(device.rows)], server, byText)).toEqual(["Next mi...lk"]);
  });

  it("after the iPad joined the line, undid that and joined it again, whatever rows hold the steps", () => {
    const { body, server, web, device, joins } = start("the plan ", "the place", "Next");
    joins(0);
    device.history.undo();
    device.history.redo();
    typeAt(web, 1, 4, "best ");
    send(web, server);
    const [first, second, third] = device.rows as [Row, Row, Row];
    for (const rows of [[first, second, third], [first, merged([second, third])], [merged([first, second]), third], [merged([first, second, third])]])
      expect(ends(body, rows, server, told)).toEqual(["the plan the best place", "Next"]);
    expect(ends(body, [first, second], server, told)).toEqual(["the plan ", "the best place", "Next"]);
    expect(ends(body, [first, merged([second, third])], server, byText)).toEqual(["the plan the place", "Next"]);
  });

  it("not with a line the iPad cut and pasted, also in one row: pasted text is typed, and the deletion holds", () => {
    const { body, server, web, device } = start("Alpha ", "Beta by the window", "Next");
    device.apply({ type: "deleteBlock", block: device.ref(1) });
    device.type(0, 6, "Beta by the window");
    typeAt(web, 1, 4, "...");
    send(web, server);
    for (const rows of [device.rows, [merged(device.rows)]]) expect(ends(body, rows, server, told)).toEqual(["Alpha Beta by the window", "Next"]);
    expect(ends(body, device.rows, server, byText)).toEqual(["Alpha Beta by the window", "Next"]);
    // Worse than by text: there the pasted text of a merged row is the cut one's copy, and what was typed in it follows.
    expect(ends(body, [merged(device.rows)], server, byText)).toEqual(["Alpha Beta... by the window", "Next"]);
  });
});

describe("text is shown once", () => {
  it("that the iPad deleted and brought back, in a line the browser moved with it", () => {
    const { body, server, web, device } = start("Alpha ", "Beta line", "Next");
    device.type(1, 5, "", 9);
    device.history.undo();
    join(web, 1, 0);
    send(web, server);
    for (const rows of [device.rows, [merged(device.rows)]]) {
      expect(ends(body, rows, server, told)).toEqual(["Alpha Beta line", "Next"]);
      expect(ends(body, rows, server, byText)).toEqual(["Alpha Beta lineline", "Next"]);
    }
  });

  it("that the iPad brought back after the browser had deleted it too: the server shows it nowhere, so it follows", () => {
    const { server, web, device } = start("Alpha ", "Beta line", "Next");
    ((web.getXmlFragment(field).get(1) as Y.XmlElement).get(0) as Y.XmlText).delete(5, 4);
    send(web, server);
    device.type(1, 5, "", 9);
    device.history.undo();
    const body = Y.encodeStateAsUpdate(server);
    join(web, 1, 0);
    send(web, server);
    for (const how of [told, byText]) expect(ends(body, device.rows, server, how)).toEqual(["Alpha Beta line", "Next"]);
  });

  it.each([
    ["had not read it: it is kept", false, "Alpha Beta new line"],
    ["had read it: its copy is that typing, which comparing text shows twice", true, "Alpha Beta new new line"],
  ])("typing the server has, undone and redone, when the browser that moved the line %s", (_, read, line) => {
    const { server, web, device } = start("Alpha ", "Beta line", "Next");
    device.type(1, 5, "new ");
    send(device.doc, server);
    if (read) send(server, web);
    const body = Y.encodeStateAsUpdate(server);
    const sent = device.rows.length;
    device.history.undo();
    device.history.redo();
    join(web, 1, 0);
    send(web, server);
    const rows = device.rows.slice(sent);
    for (const as of [rows, [merged(rows)]]) {
      expect(ends(body, as, server, told)).toEqual(["Alpha Beta new line", "Next"]);
      expect(ends(body, as, server, byText)).toEqual([line, "Next"]);
    }
  });

  it("typing the server has, once Enter moved it and the browser moved it too", () => {
    const { server, web, device } = start("Alpha ", "Beta line", "Next");
    device.type(1, 9, " and more text");
    send(device.doc, server);
    send(server, web);
    const body = Y.encodeStateAsUpdate(server);
    const sent = device.rows.length;
    device.apply({ type: "splitBlock", block: device.ref(1), offset: 13 });
    join(web, 1, 0);
    send(web, server);
    for (const how of [told, byText]) expect(ends(body, device.rows.slice(sent), server, how)).toEqual(["Alpha Beta line and more text", "", "Next"]);
  });

  it("text a join moved, undone and redone in one row, while the join's own row is still here", () => {
    const { body, server, web, device, joins } = start("Alpha ", "Beta line", "Next");
    joins(0);
    send(device.doc, server);
    send(server, web);
    device.history.undo();
    device.history.redo();
    const fragment = web.getXmlFragment(field);
    web.transact(() => {
      typeAt(web, 1, 0, blocks(web)[0]!);
      fragment.delete(0, 1);
    });
    send(web, server);
    const [first, ...rest] = device.rows as [Row, ...Row[]];
    for (const how of [told, byText]) expect(ends(body, device.rows, server, how)).toEqual(["Alpha Beta lineNext"]);
    expect(ends(body, [first, merged(rest)], server, told)).toEqual(["Alpha Beta lineNext"]);
    expect(ends(body, [first, merged(rest)], server, byText)).toEqual(["Alpha Beta lineBeta lineNext"]);
  });

  it("after a line break the server has is undone and the browser joins the line: no row left says it moved, so text is compared", () => {
    const { server, web, device } = start("Alpha ", "Beta line", "Next");
    device.apply({ type: "insertHardBreak", block: device.ref(1), offset: 5 });
    send(device.doc, server);
    const body = Y.encodeStateAsUpdate(server);
    const sent = device.rows.length;
    device.history.undo();
    expect(blocks(device.doc)).toEqual(["Alpha ", "Beta line", "Next"]);
    join(web, 1, 0);
    send(web, server);
    for (const how of [told, byText]) expect(ends(body, device.rows.slice(sent), server, how)).toEqual(["Alpha Beta line", "Next"]);
  });

  it("after a join the server has is undone and the browser moves the joined line: the same, with the first text collected", () => {
    const { server, web, device, joins } = start("Alpha ", "Beta line", "Next");
    joins(0);
    send(device.doc, server);
    send(server, web);
    const body = Y.encodeStateAsUpdate(server);
    const sent = device.rows.length;
    device.history.undo();
    expect(blocks(device.doc)).toEqual(["Alpha ", "Beta line", "Next"]);
    join(web, 0, 1);
    send(web, server);
    for (const how of [told, byText]) expect(ends(body, device.rows.slice(sent), server, how)).toEqual(["", "NextAlpha Beta line"]);
  });

  it("that the browser typed and the iPad moved, on a page body older than either", () => {
    const { body, server, web, device, joins } = start("Alpha ", "Beta line", "Next");
    typeAt(web, 1, 4, " brand new");
    send(web, server);
    pull(device, server);
    joins(0);
    expect(ends(body, device.rows, server, told)).toEqual(["Alpha Beta brand new line", "Next"]);
    expect(ends(body, device.rows, server, byText)).toEqual(["Alpha Beta brand new brand new line", "Next"]);
  });

  it("the same, once the browser moves it on", () => {
    const { body, server, web, device, joins } = start("Alpha ", "Buy flour. ", "Buy milk and butter");
    join(web, 2, 1);
    send(web, server);
    pull(device, server);
    joins(0);
    const rebuilt = reopened(body, device.rows, told);
    pull(rebuilt, server);
    expect(blocks(rebuilt.doc)).toEqual(["Alpha Buy flour. Buy milk and butter"]);
    join(web, 1, 0);
    send(web, server);
    pull(rebuilt, server);
    send(rebuilt.doc, server);
    expect(blocks(server)).toEqual(["Alpha Buy flour. Buy milk and butter"]);
  });

  it("that a repair moved: its row tells that, and it is not done again", () => {
    const { server, web, device, joins } = start("Alpha line", "Beta line");
    joins(0);
    typeAt(web, 1, 9, " by the window");
    send(web, server);
    const body = Y.encodeStateAsUpdate(server);
    pull(device, server);
    expect(device.rows).toHaveLength(2);
    for (const rows of [device.rows, [merged(device.rows)]])
      for (const how of [told, byText]) expect(ends(body, rows, server, how)).toEqual(["Alpha lineBeta line by the window"]);
  });
});

/**
 * The server took rows whose reply was lost, or the page's body does not hold them yet, and the browser read them: what
 * a later undo wrote again is then deleted on the server, so only its place can say where it went.
 */
describe("what an undo wrote again goes with its line, when the browser had read the rows before it", () => {
  it("someone else's word, deleted and brought back", () => {
    const { body, server, web, device } = start("Alpha ", "Beta line", "Next");
    device.type(1, 5, "", 9);
    send(device.doc, server);
    send(server, web);
    device.history.undo();
    join(web, 1, 0);
    send(web, server);
    for (const how of [told, byText]) expect(ends(body, device.rows, server, how)).toEqual(["Alpha Beta line", "Next"]);
  });

  it("typing in a line whose text was deleted and brought back, once the Enter that made the line is undone", () => {
    const { body, server, web, device } = start("Alpha ", "Beta line", "Next");
    device.apply({ type: "splitBlock", block: device.ref(1), offset: 4 });
    device.type(1, 0, "", 4);
    device.history.undo();
    send(device.doc, server);
    send(server, web);
    device.history.undo();
    expect(blocks(device.doc)).toEqual(["Alpha ", "Beta line", "Next"]);
    typeAt(web, 1, 2, "...");
    send(web, server);
    for (const how of [told, byText]) expect(ends(body, device.rows, server, how)).toEqual(["Alpha ", "Be...ta line", "Next"]);
  });

  it("typing in a line that one row wrote and split, once the Enter is undone", () => {
    const { body, server, web, device } = start("Alpha ", "Next");
    device.type(0, 6, "Beta line");
    device.apply({ type: "splitBlock", block: device.ref(0), offset: 11 });
    send(device.doc, server);
    send(server, web);
    device.history.undo();
    expect(blocks(device.doc)).toEqual(["Alpha Beta line", "Next"]);
    typeAt(web, 1, 3, "...");
    send(web, server);
    const [typing, enter, undo] = device.rows as [Row, Row, Row];
    for (const rows of [device.rows, [merged([typing, enter]), undo]])
      for (const how of [told, byText]) expect(ends(body, rows, server, how)).toEqual(["Alpha Beta lin...e", "Next"]);
  });

  it("a line that a join moved, deleted and brought back in one row, when the browser had not read the join", () => {
    const { body, server, web, device, joins } = start("Alpha ", "Beta ", "Next line");
    joins(1);
    send(device.doc, server);
    device.type(1, 5, "", 14);
    device.history.undo();
    join(web, 1, 0);
    send(web, server);
    const [first, ...rest] = device.rows as [Row, ...Row[]];
    for (const rows of [device.rows, [first, merged(rest)]])
      for (const how of [told, byText]) expect(ends(body, rows, server, how)).toEqual(["Alpha Beta Next line"]);
  });
});

/**
 * What an undo or redo wrote again can be a copy of a copy whose own row the page's body covers, or that was both written
 * and deleted in one row. Rows that left keep to themselves; those still waiting may be merged.
 */
describe("text undone and redone goes with its line, however many times", () => {
  /** "Beta line" on the server in two lines, as an Enter left it, which the browser has read. */
  function splitPage() {
    const page = start("Alpha ", "Beta line", "Next");
    page.device.apply({ type: "splitBlock", block: page.device.ref(1), offset: 5 });
    return page;
  }

  it.each([
    ["undo, redo, undo", 3, [[1, 1, 1], [2, 1], [1, 2], [3]]],
    ["undo, redo, undo, redo, undo", 5, [[1, 1, 1, 1, 1], [1, 2, 1, 1], [2, 2, 1], [1, 3, 1], [5]]],
  ])("an Enter the page's body has: %s", (_, steps, splits) => {
    const { server, web, device } = splitPage();
    send(device.doc, server);
    send(server, web);
    const body = Y.encodeStateAsUpdate(server);
    for (let step = 0; step < steps; step++) step % 2 ? device.history.redo() : device.history.undo();
    typeAt(web, 2, 2, "...");
    send(web, server);
    const waiting = device.rows.slice(1);
    for (const sizes of splits) {
      let from = 0;
      const rows = sizes.map((size) => merged(waiting.slice(from, (from += size))));
      expect(ends(body, rows, server, told), `rows of ${sizes}`).toEqual(["Alpha ", "Beta li...ne", "Next"]);
    }
  });

  it("an Enter undone and redone, each sent, on the page the server has then: no row left tells the first copy, so text is compared", () => {
    const { server, web, device } = splitPage();
    device.history.undo();
    send(device.doc, server);
    device.history.redo();
    send(device.doc, server);
    send(server, web);
    const body = Y.encodeStateAsUpdate(server);
    device.history.undo();
    typeAt(web, 2, 2, "...");
    send(web, server);
    for (const how of [told, byText]) expect(ends(body, device.rows.slice(2), server, how)).toEqual(["Alpha ", "Beta li...ne", "Next"]);
  });

  it("an Enter and the deletion of the line it made, in one row, once both are undone", () => {
    const { body, server, web, device } = splitPage();
    device.apply({ type: "deleteBlock", block: device.ref(2) });
    device.history.undo();
    send(device.doc, server);
    send(server, web);
    device.history.undo();
    typeAt(web, 2, 2, "...");
    send(web, server);
    const [enter, deletion, ...undos] = device.rows as [Row, Row, ...Row[]];
    for (const rows of [device.rows, [merged([enter, deletion]), ...undos]])
      for (const how of [told, byText]) expect(ends(body, rows, server, how)).toEqual(["Alpha ", "Beta li...ne", "Next"]);
  });

  it("the same, when the browser had read none of it and joins the line", () => {
    const { body, server, web, device } = splitPage();
    device.apply({ type: "deleteBlock", block: device.ref(2) });
    device.history.undo();
    device.history.undo();
    join(web, 1, 0);
    send(web, server);
    const [enter, deletion, ...undos] = device.rows as [Row, Row, ...Row[]];
    for (const rows of [device.rows, [merged([enter, deletion]), ...undos], [merged(device.rows)]])
      expect(ends(body, rows, server, told)).toEqual(["Alpha Beta line", "Next"]);
    expect(ends(body, device.rows, server, byText)).toEqual(["Alpha Beta lineline", "Next"]);
  });

  // On the open page already, by records or not: the line is put back for the browser's deletion, and the undo writes it again.
  // The editor's README, "Not yet supported".
  it.fails("FAULT: a join undone in the row that made it, when the browser had removed the line it went to: the line shows twice", () => {
    const { body, server, web, device, joins } = start("Alpha ", "Beta line", "Next");
    joins(1);
    web.getXmlFragment(field).delete(1, 1);
    send(web, server);
    pull(device, server);
    device.history.undo();
    expect(blocks(device.doc)).toEqual(["Alpha ", "Next"]);
    typeAt(web, 1, 2, "...");
    send(web, server);
    expect(ends(body, [merged(device.rows)], server, told)).toEqual(["Alpha ", "Ne...xt"]);
    expect(ends(body, [merged(device.rows)], server, byText)).toEqual(["Alpha ", "Next"]);
  });

  it("typing and the Enter in it as one step, undone and redone twice, when the browser had read the first round and joins the line", () => {
    const { server, web, device } = start("Alpha ", "Beta line", "Next");
    device.history.captureTimeout = Infinity;
    device.type(1, 5, "12345678");
    device.apply({ type: "splitBlock", block: device.ref(1), offset: 9 });
    device.history.stopCapturing();
    device.history.captureTimeout = 0;
    send(device.doc, server);
    const [body, from] = [Y.encodeStateAsUpdate(server), device.rows.length];
    device.history.undo();
    device.history.redo();
    send(device.doc, server);
    send(server, web);
    device.history.undo();
    device.history.redo();
    join(web, 1, 0);
    send(web, server);
    expect(ends(body, device.rows.slice(from), server, told)).toEqual(["Alpha Beta 1234", "5678line", "Next"]);
    expect(ends(body, device.rows.slice(from), server, byText)).toEqual(["Alpha Beta 12341234", "5678line", "Next"]);
  });
});

/**
 * One edit, undone and redone up to five times. The page's body holds the first steps, the browser has read as many or
 * more, and then types or joins two lines. Every step order leaves every letter on the page, so each has to end there
 * once: with records never more missing or shown twice than by comparing text, however the waiting rows are merged.
 */
describe("every order of undo and redo, wherever the page's body and the browser stand", () => {
  type Page = ReturnType<typeof start>;
  /** The rows in every way that merges neighbours: those that left (`left`) never with those that did not. */
  const merges = (rows: Row[], left: number): Row[][] =>
    Array.from({ length: 1 << (rows.length - 1) }, (_, cuts) => cuts)
      .filter((cuts) => left < 1 || left >= rows.length || cuts & (1 << (left - 1)))
      .map((cuts) => {
        const groups: Row[][] = [[]];
        for (const [k, row] of rows.entries()) {
          groups.at(-1)!.push(row);
          if (cuts & (1 << k) && k < rows.length - 1) groups.push([]);
        }
        return groups.map((group) => (group.length > 1 ? merged(group) : group[0]!));
      });
  const tally = (lines: readonly string[]) => {
    const counts = new Map<string, number>();
    for (const letter of lines.join("")) counts.set(letter, (counts.get(letter) ?? 0) + 1);
    return counts;
  };
  const wrong = (lines: readonly string[], want: ReadonlyMap<string, number>) => {
    const got = tally(lines);
    let [missing, extra] = [0, 0];
    for (const letter of new Set([...want.keys(), ...got.keys()])) {
      const more = (got.get(letter) ?? 0) - (want.get(letter) ?? 0);
      if (more > 0) extra += more;
      else missing -= more;
    }
    return { missing, extra };
  };
  const BROWSER: [string, (web: Y.Doc) => void][] = [
    ...[0, 1, 2].map((line): [string, (web: Y.Doc) => void] => [`types in line ${line}`, (web) => typeAt(web, line, 1, "...")]),
    ...[1, 2].map((line): [string, (web: Y.Doc) => void] => [`joins line ${line}`, (web) => join(web, line, line - 1)]),
  ];

  it.each<[string, (page: Page) => void, { orders?: string[]; typed?: string }]>([
    ["an Enter", ({ device }) => device.apply({ type: "splitBlock", block: device.ref(1), offset: 5 }), { orders: ["u", "ur", "uru", "urur", "ururu"] }],
    ["a join", ({ joins }) => joins(0), { orders: ["u", "ur", "uru", "urur", "ururu"] }],
    ["a word deleted", ({ device }) => device.type(1, 2, "", 7), {}],
    ["a line deleted", ({ device }) => device.apply({ type: "deleteBlock", block: device.ref(1) }), {}],
    [
      "an Enter, and the line it made deleted",
      ({ device }) => {
        device.apply({ type: "splitBlock", block: device.ref(1), offset: 5 });
        device.apply({ type: "deleteBlock", block: device.ref(2) });
      },
      {},
    ],
    [
      "typing, and an Enter in it",
      ({ device }) => {
        device.type(1, 5, "12345678");
        device.apply({ type: "splitBlock", block: device.ref(1), offset: 9 });
      },
      { typed: "12345678" },
    ],
  ])("%s", (_, edit, { orders = ["u", "uru", "ururu"], typed = "" }) => {
    const worse: string[] = [];
    for (const line of ["Beta line", "Beta by the window"]) {
      for (const order of orders) {
        // Step 0 is the edit itself: before it, at -1, the page's body lacks the edit, or the browser never read it.
        for (let read = -1; read <= order.length; read++) {
          for (let held = -1; held <= read; held++) {
            for (const [does, browser] of BROWSER) {
              const page = start("Alpha ", line, "Next line");
              const { server, web, device } = page;
              edit(page);
              const edits = device.rows.length;
              let [body, from, left] = [page.body, 0, 0];
              const after = (step: number) => {
                if (step === held || step === read) send(device.doc, server);
                if (step === held) [body, from] = [Y.encodeStateAsUpdate(server), device.rows.length];
                if (step !== read) return;
                send(server, web);
                left = device.rows.length - from;
              };
              after(0);
              for (const [k, step] of [...order].entries()) {
                device.history[step === "u" ? "undo" : "redo"]();
                after(k + 1);
              }
              // The steps are of the edit's last row. Of a deleted line the Enter before it is undone too; typing stays.
              for (let k = 1; k < edits && !typed; k++) device.history.undo();
              const rows = device.rows.slice(from);
              if (!rows.length || web.getXmlFragment(field).length < 3) continue;
              browser(web);
              send(web, server);
              const want = tally(["Alpha ", line, "Next line", typed, does.startsWith("types") ? "..." : ""]);
              for (const as of merges(rows, left)) {
                const [records, text] = [told, byText].map((how) => wrong(ends(body, as, server, how), want));
                if (records!.missing > text!.missing || records!.missing + records!.extra > text!.missing + text!.extra)
                  worse.push(`${line}, ${order}, held ${held}, read ${read}, ${as.length} rows, the browser ${does}`);
              }
            }
          }
        }
      }
    }
    expect(worse).toEqual([]);
  });
});

describe("where equal letters change places, so that an edit's copies follow no order of the page", () => {
  it.each(["the iPad", "the iPad, in the same row", "the browser"])("the browser moves away the line an Enter put below (%s typed the one above)", (by) => {
    const origin = placePage();
    if (by === "the browser") {
      origin.clientID = 3;
      typeAt(origin, 0, 0, "The plan");
    }
    const body = Y.encodeStateAsUpdate(origin);
    const [server, web, device] = [replica(body), replica(body), editing(body)];
    web.clientID = 4;
    if (by !== "the browser") device.type(0, 0, "The plan");
    device.apply({ type: "splitBlock", block: device.ref(0), offset: 8 });
    expect(blocks(device.doc)).toEqual(["The plan", "The placeaaaa", "Next"]);
    // Told: the line above for "The plan"; then the "The pla" that stayed below, for the other one, which went.
    const { copies } = device.rows.at(-1)!.written!;
    expect(copies.map(({ len }) => len)).toEqual([8, 7]);
    expect(copies[1]).toMatchObject({ client: copies[0]!.source.client, clock: copies[0]!.source.clock });
    const rows = by === "the iPad, in the same row" ? [merged(device.rows)] : device.rows;
    ((web.getXmlFragment(field).get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(by === "the browser" ? 8 : 0, 9);
    typeAt(web, 1, 4, " The place");
    send(web, server);
    expect(ends(body, rows, server, told)).toEqual(["The plan", "aaaa", "Next The place"]);
    // By text the line above is taken for the one that went.
    expect(ends(body, rows, server, byText)).toEqual(["n", "The plaaaaa", "Next The place"]);
  });

  it("Backspace after a nested list moves a line up past an equal one: typing in either stays with it", () => {
    const line = (text: string) => {
      const node = new Y.XmlElement("paragraph");
      node.insert(0, [new Y.XmlText(text)]);
      return node;
    };
    const block = (name: string, ...children: Y.XmlElement[]) => {
      const node = new Y.XmlElement(name);
      node.insert(0, children);
      return node;
    };
    const origin = new Y.Doc();
    origin.clientID = 1;
    origin
      .getXmlFragment(field)
      .insert(0, [block("bulletList", block("listItem", line("x"), block("bulletList", block("listItem", line("y"))), line("milk"))), line("milk")]);
    const body = Y.encodeStateAsUpdate(origin);
    const device = editing(body);
    device.apply({ type: "backspaceAtBlockStart", block: device.ref(1) });
    const shows = (doc: Y.Doc) => [...units(doc).values()].join("");
    expect(shows(device.doc)).toBe("xymilkmilk");
    for (const [place, page] of [
      ["the line that moved", "xymi...lkmilk"],
      ["the one it went past", "xymilkmi...lk"],
    ] as const) {
      const web = replica(body);
      web.clientID = 4;
      const [list, last] = web.getXmlFragment(field).toArray() as [Y.XmlElement, Y.XmlElement];
      const typedIn = place === "the line that moved" ? last : ((list.get(0) as Y.XmlElement).get(2) as Y.XmlElement);
      (typedIn.get(0) as Y.XmlText).insert(2, "...");
      for (const how of [told, byText]) {
        const [server, rebuilt] = [replica(body), reopened(body, device.rows, how)];
        send(web, server);
        pull(rebuilt, server);
        send(rebuilt.doc, server);
        expect([place, shows(server)]).toEqual([place, page]);
      }
    }
  });

  /** "Buy milk Buy eggs", a line break and "today" in one line, with "Next" under it, and a line above it if asked. */
  function shoppingPage(line = "Buy milk Buy eggs", above?: string) {
    const lines = above === undefined ? [line] : [above, line];
    const doc = replica(base(...lines, "Next"), false);
    doc.clientID = 2;
    const end = new Y.XmlText();
    end.insert(0, "today");
    (doc.getXmlFragment(field).get(lines.length - 1) as Y.XmlElement).insert(1, [new Y.XmlElement("hardBreak"), end]);
    const body = Y.encodeStateAsUpdate(doc);
    const web = replica(body);
    web.clientID = 4;
    return { body, server: replica(body), web, device: editing(body) };
  }
  /** The browser moves the first line's text from an offset on into a line of its own under it, as Enter does. */
  const enter = (web: Y.Doc, offset: number, to?: number) =>
    web.transact(() => {
      const fragment = web.getXmlFragment(field);
      const text = (fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText;
      const moved = text.toString().slice(offset, to);
      const line = new Y.XmlElement("paragraph");
      fragment.insert(1, [line]);
      line.insert(0, [new Y.XmlText(moved)]);
      text.delete(offset, moved.length);
    });

  /** The browser puts a line's first text into the line under it, before that one's, or at the end of the one above it. */
  const moveText = (web: Y.Doc, from: number, to: number) =>
    web.transact(() => {
      const text = (line: number) => (web.getXmlFragment(field).get(line) as Y.XmlElement).get(0) as Y.XmlText;
      const moved = text(from).toString();
      text(to).insert(to > from ? 0 : text(to).length, moved);
      text(from).delete(0, moved.length);
    });

  it("Enter between two halves that start the same, when the browser moved both on: the start is shown once", () => {
    const { body, server, web, device } = shoppingPage();
    device.apply({ type: "splitBlock", block: device.ref(0), offset: 9 });
    expect(blocks(device.doc)).toEqual(["Buy milk ", "Buy eggstoday", "Next"]);
    enter(web, 0);
    send(web, server);
    for (const how of [told, byText]) expect(ends(body, device.rows, server, how)).toEqual(["", "today", "Buy milk Buy eggs", "Next"]);
  });

  it("the same in a row that then split the first half and joined the second onto the rest", () => {
    const { body, server, web, device } = shoppingPage();
    device.apply({ type: "splitBlock", block: device.ref(0), offset: 9 });
    device.apply({ type: "splitBlock", block: device.ref(0), offset: 5 });
    device.apply({ type: "backspaceAtBlockStart", block: device.ref(2) });
    expect(blocks(device.doc)).toEqual(["Buy m", "ilk Buy eggstoday", "Next"]);
    enter(web, 0);
    send(web, server);
    for (const how of [told, byText]) expect(ends(body, [merged(device.rows)], server, how)).toEqual(["", "today", "Buy milk Buy eggs", "Next"]);
  });

  it.each([
    ["first", 0, 9],
    ["second", 9, undefined],
  ])("and nothing is lost when the browser moved only the %s half", (_, from, to) => {
    const { body, server, web, device } = shoppingPage();
    device.apply({ type: "splitBlock", block: device.ref(0), offset: 9 });
    enter(web, from, to);
    send(web, server);
    const all = ends(body, device.rows, server, told).join("");
    for (const word of ["milk", "eggs", "today", "Next"]) expect(all.split(word)).toHaveLength(2);
    expect(all.split("Buy ")).toHaveLength(3);
  });

  /** The iPad's edits: Enter at an offset of a line, or Backspace at the start of one. */
  const edit = (device: ReturnType<typeof editing>, ...edits: ([line: number, offset: number] | [line: number])[]) => {
    for (const [line, offset] of edits) {
      const block = device.ref(line);
      device.apply(offset === undefined ? { type: "backspaceAtBlockStart", block } : { type: "splitBlock", block, offset });
    }
  };
  /** The browser cuts stretches out of the first line and pastes them, in their order, at the end of the one under it. */
  const cutOut = (web: Y.Doc, ...stretches: [from: number, to: number][]) =>
    web.transact(() => {
      const text = (line: number) => (web.getXmlFragment(field).get(line) as Y.XmlElement).get(0) as Y.XmlText;
      text(1).insert(text(1).length, stretches.map(([from, to]) => text(0).toString().slice(from, to)).join(""));
      for (const [from, to] of [...stretches].reverse()) text(0).delete(from, to - from);
    });
  /** A page's letters in alphabetical order: where equal ones may change places, each has to be there as often as before. */
  const letters = (lines: readonly string[]) => [...lines.join("")].sort().join("");

  it.each<[string, { above?: string; line: string; edits: Parameters<typeof edit>[1][]; browser: (web: Y.Doc) => void }, string[]]>([
    [
      "split, joined and split at the same place, and the browser moved the line into the next one",
      { line: "the plan the place", edits: [[0, 9], [1], [0, 9]], browser: (web) => moveText(web, 0, 1) },
      ["", "today", "the plan the placeNext"],
    ],
    [
      "split, the next line joined to the second half, that split, and the browser moved the line up",
      { above: "Alpha ", line: "the plan the placethe plan ", edits: [[1, 9], [3], [2, 9]], browser: (web) => moveText(web, 1, 0) },
      ["Alpha the plan the placethe plan ", "", "", "todayNext"],
    ],
    [
      "the same with short lines, and the browser moved all but the first letters on",
      { line: "- a - b - a ", edits: [[0, 4], [2], [1, 4]], browser: (web) => enter(web, 4) },
      ["- a ", "", "todayNext", "- b - a "],
    ],
  ])("equal letters that took a place twice, in rows of their own, are shown once: %s", (_, { above, line, edits, browser }, page) => {
    const { body, server, web, device } = shoppingPage(line, above);
    edit(device, ...edits);
    browser(web);
    send(web, server);
    expect(ends(body, device.rows, server, told)).toEqual(page);
    expect(letters(ends(body, device.rows, server, byText))).toBe(letters(page));
  });

  it.each<[string, { line?: string; edits: Parameters<typeof edit>[1][]; moved: [number, number][] }]>([
    ["the first two of three parts, joined between two Enters", { edits: [[0, 18], [1], [0, 9]], moved: [[0, 18]] }],
    [
      "the first and the last part, joined between two Enters",
      {
        edits: [[0, 9], [1], [0, 18]],
        moved: [
          [0, 9],
          [18, 26],
        ],
      },
    ],
    [
      "the first and the last part, the next line joined between two Enters",
      {
        edits: [[0, 9], [2], [1, 9]],
        moved: [
          [0, 9],
          [18, 26],
        ],
      },
    ],
    ["all three parts", { edits: [[0, 18], [1], [0, 9]], moved: [[0, 26]] }],
    ["two of three equal words, after one Enter", { line: "the the the place", edits: [[0, 4]], moved: [[0, 8]] }],
    [
      "one of three equal words, after two Enters",
      {
        line: "the the the place",
        edits: [
          [0, 4],
          [1, 4],
        ],
        moved: [[4, 8]],
      },
    ],
    ["all of three equal words, after one Enter", { line: "the the the plan", edits: [[0, 4]], moved: [[0, 16]] }],
    ["the dashes of a line", { line: "-".repeat(40), edits: [[0, 1]], moved: [[0, 39]] }],
  ])("of three equal starts as many copies settle as the browser moved: %s", (_, { line = "Buy milk Buy eggs Buy tea ", edits, moved }) => {
    const { body, server, web, device } = shoppingPage(line);
    edit(device, ...edits);
    cutOut(web, ...moved);
    send(web, server);
    for (const rows of [device.rows, [merged(device.rows)]]) expect(letters(ends(body, rows, server, told))).toBe(letters([line, "today", "Next"]));
  });

  /** The browser deletes a part of the first line as its editor binding does: from where the line before and after differ. */
  const takeOut = (web: Y.Doc, from: number, to: number) => {
    const text = (web.getXmlFragment(field).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    const [was, is] = [text.toString(), text.toString().slice(0, from) + text.toString().slice(to)];
    let same = 0;
    while (same < is.length && was[same] === is[same]) same++;
    text.delete(same, to - from);
    expect(text.toString()).toBe(is);
  };

  it.each([
    ["Buy milk Buy eggs", 9],
    ["10:00 bank 10:30 call", 11],
    ["the cat the dog", 8],
    ["the the the place", 4],
  ])("a deletion that a repair let a copy go for takes no second letter when the page is opened again: %s", (line, half) => {
    const { body, server, web, device } = shoppingPage(line);
    edit(device, [0, half]);
    takeOut(web, 0, half);
    send(web, server);
    // The open page reads it and lets the first half go. Its rows are not sent yet.
    pull(device, server);
    const right = ["", `${line.slice(half)}today`, "Next"];
    expect(blocks(device.doc)).toEqual(right);
    expect(device.rows).toHaveLength(2);
    expect(device.rows[1]!.written!.gone.length).toBeGreaterThan(0);
    for (const rows of [device.rows, [merged(device.rows)]]) for (const how of [told, byText]) expect(ends(body, rows, server, how)).toEqual(right);
  });

  /**
   * A known fault of records, to cure before the editor is switched on. The open page compares its own edits by text, and lets
   * the first "the " of the first line go for the browser's first deletion. By its record that one is the copy of the word the
   * browser deletes next. Opened again, the first deletion has taken its letter (`answered`) and the second finds its copy gone,
   * so the two take one word together.
   */
  it("FAULT: of two equal words that a browser deletes in two goes, with a read in between, one is shown when the page is opened again", () => {
    const { body, server, web, device } = shoppingPage("the the the cat ");
    edit(device, [0, 8]);
    takeOut(web, 0, 4);
    send(web, server);
    pull(device, server);
    expect(blocks(device.doc)).toEqual(["the ", "the cat today", "Next"]);
    takeOut(web, 0, 4);
    send(web, server);
    for (const rows of [device.rows, [merged(device.rows)]]) {
      expect(ends(body, rows, server, told)).toEqual(["the ", "the cat today", "Next"]);
      expect(ends(body, rows, server, byText)).toEqual(["", "the cat today", "Next"]);
    }
    // The page that stays open is right.
    pull(device, server);
    expect(blocks(device.doc)).toEqual(["", "the cat today", "Next"]);
  });

  it("a deletion a repair counted is not taken for one of the place a letter that stayed took", () => {
    const { body, server, web, device } = shoppingPage("Buy milk Buy eggs Buy tea ");
    edit(device, [0, 9], [1, 9]);
    takeOut(web, 0, 9);
    send(web, server);
    pull(device, server);
    const right = ["", "Buy eggs ", "Buy tea today", "Next"];
    expect(blocks(device.doc)).toEqual(right);
    for (const rows of [device.rows, [merged(device.rows)]]) expect(letters(ends(body, rows, server, told))).toBe(letters(right));
  });

  /**
   * A stated difference from comparing text, not a fault to cure here: no letter is lost or doubled, but the words end split
   * over two lines. The editor binding deletes from where the line before and after differ, so of the two "Buy " the first is
   * left, which by its record stands in the first line and by its text goes to the second.
   */
  it.each(["deletes", "moves"])(
    "DIFFERENT FROM TEXT: a browser that %s the first half leaves the next words split over the two lines of a waiting Enter",
    (how) => {
      const { body, server, web, device } = shoppingPage();
      edit(device, [0, 9]);
      takeOut(web, 0, 9);
      const moved = how === "moves" ? ["Buy milk "] : [];
      if (moved.length) {
        const paragraph = new Y.XmlElement("paragraph");
        paragraph.insert(0, [new Y.XmlText(moved[0]!)]);
        web.getXmlFragment(field).push([paragraph]);
      }
      send(web, server);
      expect(ends(body, device.rows, server, told)).toEqual(["Buy ", "eggstoday", "Next", ...moved]);
      expect(ends(body, device.rows, server, byText)).toEqual(["", "Buy eggstoday", "Next", ...moved]);
    },
  );

  it("a copy leads back to the letters it came from, also where one of them had taken an equal one's place in a row before", () => {
    const { body, device } = shoppingPage("Buy milk Buy eggs Buy tea ");
    const page = [...units(replica(body)).keys()];
    edit(device, [0, 9], [2], [1, 9]);
    const { doc, tracker } = reopened(body, device.rows, told);
    expect(blocks(doc)).toEqual(["Buy milk ", "Buy eggs ", "Buy tea todayNext"]);
    const first = (unit: string) => {
      const [client, clock] = unit.split(":").map(Number);
      let id = Y.createID(client!, clock!);
      for (let from = tracker.copiedFrom(id); from; from = tracker.copiedFrom(id)) id = from;
      return `${id.client}:${id.clock}`;
    };
    expect([...units(doc).keys()].slice(9, 18).map(first)).toEqual(page.slice(9, 18));
  });

  it("what an own row deleted that the server has is not taken for the browser's deletion", () => {
    const { body, server, web, device } = shoppingPage();
    edit(device, [0, 9], [1], [0, 9]);
    // The first Enter is on the server, and its reply was lost.
    Y.applyUpdate(server, device.rows[0]!.bytes);
    send(server, web);
    expect(blocks(web)).toEqual(["Buy milk ", "Buy eggstoday", "Next"]);
    moveText(web, 1, 2);
    send(web, server);
    expect(letters(ends(body, device.rows, server, told))).toBe(letters(["Buy milk Buy eggs", "today", "Next"]));
  });

  describe("the iPad and the browser take the same words out", () => {
    /** The browser deletes a part of the first line as its editor binding does: from where the line before and after differ. */
    const same = (web: Y.Doc, from: number, to: number) => {
      const text = (web.getXmlFragment(field).get(0) as Y.XmlElement).get(0) as Y.XmlText;
      const [was, is] = [text.toString(), text.toString().slice(0, from) + text.toString().slice(to)];
      let at = 0;
      while (at < is.length && was[at] === is[at]) at++;
      text.delete(at, to - from);
    };
    /** Opened again with a row for each edit, and with all of them in one. */
    const both = ({ body, server, device }: ReturnType<typeof shoppingPage>, how: boolean) =>
      [device.rows, [merged(device.rows)]].map((rows) => ends(body, rows, server, how));

    it("in the row that types too: the start of the next words stays", () => {
      const page = shoppingPage();
      page.device.type(0, 0, "", 9);
      page.device.type(1, 4, "!");
      same(page.web, 0, 9);
      send(page.web, page.server);
      for (const how of [told, byText])
        expect(both(page, how)).toEqual([
          ["Buy eggstoday", "Next!"],
          ["Buy eggstoday", "Next!"],
        ]);
    });

    it("after an Enter between them: the start of the next line stays", () => {
      const page = shoppingPage();
      edit(page.device, [0, 9]);
      page.device.type(0, 0, "", 9);
      same(page.web, 0, 9);
      send(page.web, page.server);
      for (const how of [told, byText])
        expect(both(page, how)).toEqual([
          ["", "Buy eggstoday", "Next"],
          ["", "Buy eggstoday", "Next"],
        ]);
    });

    it("one of a doubled word: the other stays", () => {
      const page = shoppingPage("the the cat ");
      page.device.type(0, 0, "", 4);
      page.device.type(1, 4, "!");
      same(page.web, 0, 4);
      send(page.web, page.server);
      for (const how of [told, byText])
        expect(both(page, how)).toEqual([
          ["the cat today", "Next!"],
          ["the cat today", "Next!"],
        ]);
    });

    it("but a word that a repair let go is not one the person took out: a browser that moves two in two goes takes both", () => {
      const { body, server, web, device } = shoppingPage("the the the place");
      edit(device, [0, 4], [1], [0, 8]);
      const opened = reopened(body, device.rows, true);
      for (const _ of [1, 2]) {
        // The second word, then the third.
        web.transact(() => {
          const lines = web.getXmlFragment(field);
          ((lines.get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(4, 4);
          const line = new Y.XmlElement("paragraph");
          lines.push([line]);
          line.insert(0, [new Y.XmlText("the ")]);
        });
        send(web, server);
        pull(opened, server);
      }
      expect(blocks(opened.doc)).toEqual(["the ", "placetoday", "Next", "the ", "the "]);
    });

    it("but where the words are there on the iPad, the browser's deletion takes one", () => {
      const page = shoppingPage("the the the place");
      edit(page.device, [0, 4], [1, 4]);
      same(page.web, 0, 4);
      send(page.web, page.server);
      for (const lines of both(page, told)) expect(letters(lines)).toBe(letters(["the the place", "today", "Next"]));
    });

    /**
     * A known fault, to cure before the editor is switched on. The undo wrote "Buy milk " again, and `goneHere` does not see
     * that: the browser's deletion of "Buy eggs" is taken for the word the person had taken out for a moment, and its "Buy "
     * stays. Comparing text leaves it as well. With the rows merged into one, records give the wanted page: the word that was
     * taken out and written again is not in that row any more.
     */
    it("FAULT: a word the person took out and brought back counts as taken out, and the browser's other word leaves its start", () => {
      const page = shoppingPage();
      edit(page.device, [0, 9]);
      page.device.type(0, 0, "", 9);
      page.device.history.undo();
      expect(blocks(page.device.doc)).toEqual(["Buy milk ", "Buy eggstoday", "Next"]);
      same(page.web, 9, 17);
      send(page.web, page.server);
      const left = ["Buy milk ", "Buy today", "Next"];
      expect(both(page, told)).toEqual([left, ["Buy milk ", "today", "Next"]]);
      expect(both(page, byText)).toEqual([left, ["milk ", "Buy today", "Next"]]);
    });

    /**
     * A known fault of records, to cure before the editor is switched on. The Enter leaves the first "the " in the third one's
     * place. A browser that takes out any of the three deletes the third, and `answeredIn` takes that for the person's word only
     * where they took out the first. They took out the second, so one more goes. The wanted page is what comparing text gives.
     */
    it.each([
      ["the the the cat ", 4, "opened again"],
      ["the the the cat ", 4, "opened again after a send that failed"],
      ["the the the cat ", 4, "read before it is opened again"],
      ["a a a ", 2, "opened again"],
    ])("FAULT: Enter after the second of three equal words, both take that one out, and another goes with it: %j, %i, %s", (line, word, how) => {
      const { body, server, web, device } = shoppingPage(line);
      edit(device, [0, 2 * word]);
      device.type(0, word, "", 2 * word);
      same(web, word, 2 * word);
      send(web, server);
      if (how.startsWith("read")) pull(device, server);
      const rows = how.endsWith("failed") ? [merged(device.rows)] : device.rows;
      const [first, rest] = [line.slice(0, word), line.slice(3 * word)];
      expect(ends(body, rows, server, told)).toEqual([first, `${rest}today`, "Next"]);
      expect(ends(body, rows, server, byText)).toEqual([first, `${first}${rest}today`, "Next"]);
    });

    /**
     * A known fault, to cure before the editor is switched on. Once the Enter is taken back and the first words are deleted,
     * the "Buy " that is left stands for the second one, and that is the one a browser deletes for the same words. In the
     * first line `goneHere` takes it for the first "Buy " still, whose copy it was, so the person seems to have taken nothing
     * out. In the others the equal letters stay only at the deletion, and `settledCopies` asks `answeredIn` about the Enter.
     * Comparing text keeps the word, but in the first line only with the rows merged into one, as after a send that failed.
     */
    it.each([
      ["Buy milk Buy eggs", "Enter, Backspace", [0, 9], true, ["eggstoday", "Next"], ["Buy eggstoday", "Next"]],
      ["the the cat", "Enter, Backspace", [0, 4], false, ["cattoday", "Next"], ["the cattoday", "Next"]],
      ["the the cat", "Enter, undo", [0, 4], false, ["cattoday", "Next"], ["the cattoday", "Next"]],
    ] as const)(
      "FAULT: an Enter that was taken back, then both take the same words out, and the start of the next goes with them: %j, %s",
      (line, how, [from, to], one, records, text) => {
        const { body, server, web, device } = shoppingPage(line);
        edit(device, [0, line === "the the cat" ? 8 : 9]);
        if (how.endsWith("undo")) device.history.undo();
        else edit(device, [1]);
        expect(blocks(device.doc)).toEqual([`${line}today`, "Next"]);
        device.type(0, from, "", to);
        same(web, from, to);
        send(web, server);
        const rows = one ? [merged(device.rows)] : device.rows;
        expect(ends(body, rows, server, told)).toEqual(records);
        expect(ends(body, rows, server, byText)).toEqual(text);
        if (one) expect(ends(body, device.rows, server, byText)).toEqual(records);
      },
    );

    /**
     * The same where both take out the second of three that start alike. With a row for each edit it ends right. Merged into one,
     * the rows tell only that the first "the " ended in the third one's place, and that one is still shown.
     */
    it("FAULT: a line split off, emptied and joined back, and a browser takes the same words out: the start of the next goes", () => {
      const { body, server, web, device } = shoppingPage("the cat the dog the cow");
      edit(device, [0, 8]);
      device.type(1, 0, "", 8);
      edit(device, [1]);
      expect(blocks(device.doc)).toEqual(["the cat the cowtoday", "Next"]);
      same(web, 8, 16);
      send(web, server);
      const rows = [merged(device.rows)];
      expect(ends(body, device.rows, server, told)).toEqual(["the cat the cowtoday", "Next"]);
      expect(ends(body, rows, server, told)).toEqual(["the cat cowtoday", "Next"]);
      expect(ends(body, rows, server, byText)).toEqual(["the cat the cowtoday", "Next"]);
    });
  });

  it("nobody loses a letter by working alone: the server has the first rows, and no one else wrote anything", () => {
    const { body, server, device } = shoppingPage();
    edit(device, [0, 9], [1, 9], [1], [1], [0, 9]);
    for (const { bytes } of device.rows.slice(0, 3)) Y.applyUpdate(server, bytes);
    expect(ends(body, device.rows, server, told)).toEqual(["Buy milk ", "Buy eggstoday", "Next"]);
  });

  it.each<[string, { edits: Parameters<typeof edit>[1][]; hidden: "Buy milk " | "Buy eggs"; before?: boolean }]>([
    ["the second half", { edits: [[0, 9]], hidden: "Buy eggs" }],
    ["the second half, before the page was opened", { edits: [[0, 9]], hidden: "Buy eggs", before: true }],
    ["the first half, before the page was opened, and the iPad joined and split again", { edits: [[0, 9], [1], [0, 9]], hidden: "Buy milk ", before: true }],
    ["the second half, before the page was opened, and the iPad joined and split again", { edits: [[0, 9], [1], [0, 9]], hidden: "Buy eggs", before: true }],
  ])("equal letters stay on the page where the browser pasted one of them into a line someone else had removed: %s", (_, { edits, hidden, before }) => {
    const { body, server, web, device } = shoppingPage();
    edit(device, ...edits);
    const other = replica(body);
    other.clientID = 5;
    other.getXmlFragment(field).delete(1, 1);
    send(other, server);
    const lines = web.getXmlFragment(field);
    const cut = (part: string) => {
      const text = (lines.get(0) as Y.XmlElement).get(0) as Y.XmlText;
      text.delete(text.toString().indexOf(part), part.length);
      return part;
    };
    web.transact(() => ((lines.get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(0, cut(hidden)));
    if (before) send(web, server);
    const opened = before ? Y.encodeStateAsUpdate(server) : body;
    const seen = hidden === "Buy milk " ? "Buy eggs" : "Buy milk ";
    web.transact(() => {
      const paragraph = new Y.XmlElement("paragraph");
      lines.insert(2, [paragraph]);
      paragraph.insert(0, [new Y.XmlText(cut(seen))]);
    });
    send(web, server);
    expect(blocks(server)).toEqual(["today", seen]);
    // The other word of the hidden half went with the line, as the iPad did not write it. "Buy " was there twice, and is.
    for (const how of [told, byText]) expect(ends(opened, device.rows, server, how).join("|").split("Buy ")).toHaveLength(3);
  });

  it("a copy kept because its letters are hidden counts as gone for no other copy, once a later read shows the rest moved", () => {
    const { body, server, web, device } = shoppingPage("the the the place");
    edit(device, [0, 4], [1], [0, 4]);
    const other = replica(body);
    other.clientID = 5;
    other.getXmlFragment(field).delete(1, 1);
    send(other, server);
    const lines = web.getXmlFragment(field);
    const text = (line: number) => (lines.get(line) as Y.XmlElement).get(0) as Y.XmlText;
    const { doc, tracker, ...rest } = reopened(body, device.rows, told);
    const read = () => (send(web, server), pull({ doc, tracker, ...rest }, server), blocks(doc));
    // The second "the " goes into the line someone else removed: nobody sees it there.
    web.transact(() => (text(0).delete(4, 4), text(1).insert(0, "the ")));
    expect(read()).toEqual(["the ", "the the placetoday"]);
    web.transact(() => {
      text(0).delete(0, 8);
      const paragraph = new Y.XmlElement("paragraph");
      paragraph.insert(0, [new Y.XmlText("the the ")]);
      lines.push([paragraph]);
    });
    // Two are shown where the browser put them, and the hidden one on the iPad's line.
    expect(read()).toEqual(["the ", "placetoday", "the the "]);
  });

  it("nor one kept because the browser put its letters into a line the iPad deleted", () => {
    const { body, server, web, device } = shoppingPage("the the the place");
    edit(device, [0, 4], [1], [0, 4]);
    device.apply({ type: "deleteBlock", block: device.ref(2) });
    const { doc, tracker, ...rest } = reopened(body, device.rows, told);
    const read = () => (send(web, server), pull({ doc, tracker, ...rest }, server), blocks(doc));
    const lines = web.getXmlFragment(field);
    const text = (line: number) => (lines.get(line) as Y.XmlElement).get(0) as Y.XmlText;
    // The second "the " goes into "Next", which the iPad deleted: it does not show there.
    web.transact(() => (text(0).delete(4, 4), text(1).insert(0, "the ")));
    expect(read()).toEqual(["the ", "the the placetoday"]);
    web.transact(() => {
      text(0).delete(0, 8);
      const paragraph = new Y.XmlElement("paragraph");
      paragraph.insert(0, [new Y.XmlText("the the ")]);
      lines.push([paragraph]);
    });
    expect(read()).toEqual(["the ", "placetoday", "the the "]);
  });

  it("a letter whose place leads on to more places than are followed stays where one of them may be hidden", () => {
    const { body, server, web, device } = shoppingPage("-".repeat(40));
    // Each dash of the second line stands in the place of the next: the first line's leads through all of them.
    edit(device, [0, 1]);
    const other = replica(body);
    other.clientID = 5;
    other.getXmlFragment(field).delete(1, 1);
    send(other, server);
    // The browser takes the whole line apart: one dash into the line someone else removed, where nobody sees it.
    web.transact(() => {
      const lines = web.getXmlFragment(field);
      const text = (line: number) => (lines.get(line) as Y.XmlElement).get(0) as Y.XmlText;
      text(0).delete(0, 40);
      text(1).insert(0, "-");
      const paragraph = new Y.XmlElement("paragraph");
      paragraph.insert(0, [new Y.XmlText("-".repeat(39))]);
      lines.push([paragraph]);
    });
    send(web, server);
    for (const how of [told, byText]) expect(ends(body, device.rows, server, how)).toEqual(["-", "today", "-".repeat(39)]);
  });

  /**
   * The browser moved one of three equal words before the page was opened, so its deletion is in the page's body, and others
   * after that. Where the word that stayed in another's place is the one in the body, its copy is no longer known as such
   * (`recordedMoves`) and is matched by text: with the deleted word that a letter shown in its place already stood for. That
   * letter is gone, which answers the deletion (`answeredIn`). Where the letter is still there, it is lost, and where the
   * place is the one in the body, its deletion never counts: known faults, to cure before the editor is switched on. The
   * wanted page is what comparing text gives.
   */
  it.each<[string, { enter?: number; before: number; after: number[] }, string[], string[]]>([
    [
      "is kept: the first before, the third after",
      { before: 0, after: [2] },
      ["", "the placetoday", "Next", "the ", "the "],
      ["", "the placetoday", "Next", "the ", "the "],
    ],
    [
      "is lost (FAULT): Enter after the second word, the first before, the second after",
      { enter: 8, before: 0, after: [1] },
      ["", "placetoday", "Next", "the ", "the "],
      ["the ", "placetoday", "Next", "the ", "the "],
    ],
    [
      "is shown twice (FAULT): the second before, the others after",
      { before: 1, after: [0, 2] },
      ["the ", "placetoday", "Next", "the ", "the the "],
      ["", "placetoday", "Next", "the ", "the the "],
    ],
  ])("after one Enter in a line of equal words that a browser moved in two goes, a word %s", (_, { enter = 4, before, after }, shown, wanted) => {
    const { server, web, device } = shoppingPage("the the the place");
    edit(device, [0, enter]);
    const there = [true, true, true];
    const move = (...words: number[]) => {
      web.transact(() => {
        const lines = web.getXmlFragment(field);
        const text = (lines.get(0) as Y.XmlElement).get(0) as Y.XmlText;
        for (const word of words) {
          text.delete(there.slice(0, word).filter(Boolean).length * 4, 4);
          there[word] = false;
        }
        const paragraph = new Y.XmlElement("paragraph");
        paragraph.insert(0, [new Y.XmlText("the ".repeat(words.length))]);
        lines.push([paragraph]);
      });
      send(web, server);
    };
    move(before);
    const early = Y.encodeStateAsUpdate(server);
    move(...after);
    for (const [how, page] of [
      [told, shown],
      [byText, wanted],
    ] as const) {
      const [held, opened] = [replica(early), reopened(early, device.rows, how)];
      pull(opened, held);
      expect(letters(blocks(opened.doc))).toBe(letters(["the ", "the placetoday", "Next", "the "]));
      send(server, held);
      pull(opened, held);
      expect(blocks(opened.doc)).toEqual(page);
    }
  });

  it("FAULT: a letter the person typed inside a word that stayed in an equal one's place is lost when a browser removes that line", () => {
    const { body, server, web, device } = shoppingPage("the the the plan");
    edit(device, [0, 4]);
    // The Enter is on the server, and its reply was lost.
    Y.applyUpdate(server, device.rows[0]!.bytes);
    send(server, web);
    device.type(1, 5, "z");
    expect(blocks(device.doc)).toEqual(["the ", "the tzhe plantoday", "Next"]);
    web.getXmlFragment(field).delete(1, 1);
    send(web, server);
    expect(ends(body, device.rows, server, told)).toEqual(["the ", "Next"]);
    // Comparing text puts what the person typed on the line that is left.
    expect(ends(body, device.rows, server, byText)).toEqual(["zthe ", "Next"]);
  });

  /**
   * A known fault of records, to cure before the editor is switched on: in a line this iPad wrote itself before, that the
   * server has, an equal letter that stays in another's place is kept though the browser moved that one (`back` in
   * `recordedMoves` takes the line for typing that was not sent). The wanted page is what comparing text gives.
   */
  it.each<
    [
      string,
      { above?: string; below?: string; line: string; edits: Parameters<typeof edit>[1][]; moved: [line: number, from: number, to: number][] },
      string[],
      string[],
    ]
  >([
    [
      "after one Enter",
      { line: "the the the place", below: "Next", edits: [[0, 4]], moved: [[0, 8, 12]] },
      ["the ", "the the placetoday", "Next", "the "],
      ["", "the the placetoday", "Next", "the "],
    ],
    [
      "after a join and two Enters: the deletion the letter passed on in one row is not passed on again in the next",
      {
        above: "the the ",
        line: "the place",
        edits: [[1], [0, 4], [1, 4]],
        moved: [
          [0, 4, 8],
          [1, 0, 4],
        ],
      },
      ["the ", "the ", "placetoday", "the the "],
      ["", "", "the placetoday", "the the "],
    ],
  ])("FAULT: a word is shown twice in a line this iPad wrote before: %s", (_, { above, below, line, edits, moved }, shown, wanted) => {
    const doc = replica(base(...[above, "", below].filter((text) => text !== undefined)), false);
    const own = doc.getXmlFragment(field).get(above === undefined ? 0 : 1) as Y.XmlElement;
    doc.clientID = 9;
    (own.get(0) as Y.XmlText).insert(0, line);
    const end = new Y.XmlText();
    end.insert(0, "today");
    own.insert(1, [new Y.XmlElement("hardBreak"), end]);
    const body = Y.encodeStateAsUpdate(doc);
    const [server, web, device] = [replica(body), replica(body), editing(body)];
    web.clientID = 4;
    edit(device, ...edits);
    web.transact(() => {
      const lines = web.getXmlFragment(field);
      const paragraph = new Y.XmlElement("paragraph");
      let words = "";
      for (const [at, from, to] of moved) {
        const text = (lines.get(at) as Y.XmlElement).get(0) as Y.XmlText;
        words += text.toString().slice(from, to);
        text.delete(from, to - from);
      }
      paragraph.insert(0, [new Y.XmlText(words)]);
      lines.push([paragraph]);
    });
    send(web, server);
    expect(ends(body, device.rows, server, told)).toEqual(shown);
    expect(ends(body, device.rows, server, byText)).toEqual(wanted);
  });

  /**
   * Four more known faults of records, to cure before the editor is switched on: each was found in one random page of some
   * 25,000 to 100,000, and loses letters that comparing text keeps.
   */
  it("FAULT: the end of a line is lost: two Enters whose reply was lost are taken back and one is pressed again, and a browser joined the line between them", () => {
    const { body, server, web, device } = shoppingPage("the the ");
    edit(device, [0, 4], [1, 4], [2], [1], [0, 4]);
    for (const { bytes } of device.rows.slice(0, 2)) Y.applyUpdate(server, bytes);
    send(server, web);
    expect(blocks(web)).toEqual(["the ", "the ", "today", "Next"]);
    join(web, 1, 0);
    send(web, server);
    expect(blocks(device.doc)).toEqual(["the ", "the today", "Next"]);
    expect(ends(body, device.rows, server, told)).toEqual(["the ", "the the ", "Next"]);
    expect(ends(body, device.rows, server, byText)).toEqual(["the the today", "Next"]);
  });

  /** A page with a list in front: one item for each line. */
  const listPage = (...items: string[]) => {
    const doc = replica(base("Next"), false);
    doc.clientID = 2;
    const list = new Y.XmlElement("bulletList");
    doc.getXmlFragment(field).insert(0, [list]);
    list.insert(
      0,
      items.map((text) => {
        const [item, paragraph] = [new Y.XmlElement("listItem"), new Y.XmlElement("paragraph")];
        paragraph.insert(0, [new Y.XmlText(text)]);
        item.insert(0, [paragraph]);
        return item;
      }),
    );
    const body = Y.encodeStateAsUpdate(doc);
    const [web, device] = [replica(body), editing(body)];
    web.clientID = 4;
    const itemText = (index: number) =>
      (((web.getXmlFragment(field).get(0) as Y.XmlElement).get(index) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    return { body, server: replica(body), web, device, itemText };
  };
  const texts = (device: ReturnType<typeof editing>) =>
    flat(device.model.project().blocks)
      .filter(isText)
      .map(({ ref }) => ref);
  const whole = (doc: Y.Doc) => [...units(doc).values()].join("");
  /** Everything the page shows once the reopened iPad read the server and sent, as one text: these pages have lists. */
  const shows = (body: Uint8Array, rows: readonly Row[], server: Y.Doc, how: boolean) => {
    const [held, device] = [replica(Y.encodeStateAsUpdate(server)), reopened(body, rows, how)];
    pull(device, held);
    send(device.doc, held);
    return whole(held);
  };

  it("FAULT: a word that an undo brought back in a line a browser removed is taken for an equal one the browser moved, and is lost", () => {
    const { body, server, web, device, itemText } = listPage("2 milk ", "2 milk and eggs");
    device.apply({ type: "splitBlock", block: texts(device)[1]!, offset: 2 });
    // The Enter is on the server, and its reply was lost.
    Y.applyUpdate(server, device.rows[0]!.bytes);
    device.history.undo();
    expect(whole(device.doc)).toBe("2 milk 2 milk and eggsNext");
    send(server, web);
    web.transact(() => (web.getXmlFragment(field).get(0) as Y.XmlElement).delete(1, 1));
    web.transact(() => {
      itemText(0).delete(0, 7);
      ((web.getXmlFragment(field).get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(4, "2 milk ");
    });
    send(web, server);
    expect(whole(server)).toBe("milk and eggsNext2 milk ");
    expect(shows(body, device.rows, server, told)).toBe("Next2 milk and eggs");
    expect(shows(body, device.rows, server, byText)).toBe("Next2 milk and eggsmilk ");
  });

  it("FAULT: what a browser typed beside a word that the iPad deleted and brought back is lost, in one more way of merging the rows", () => {
    const { body, server, web, device, itemText } = listPage("one two ");
    device.apply({ type: "backspaceAtBlockStart", block: texts(device)[0]! });
    device.type(0, 4, "", 8);
    device.history.undo();
    expect(blocks(device.doc)).toEqual(["one two ", "Next"]);
    const other = replica(body);
    other.clientID = 5;
    other.transact(() => {
      const lines = other.getXmlFragment(field);
      ((((lines.get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(0, 4);
      const paragraph = new Y.XmlElement("paragraph");
      paragraph.insert(0, [new Y.XmlText("one ")]);
      lines.push([paragraph]);
    });
    send(other, server);
    const opened = Y.encodeStateAsUpdate(server);
    itemText(0).insert(4, "?");
    send(web, server);
    const [back, deleted, undone] = device.rows as [Row, Row, Row];
    const typed = (rows: readonly Row[], how: boolean) => shows(opened, rows, server, how).includes("?");
    expect([typed([merged([back, deleted]), undone], told), typed([merged([back, deleted]), undone], byText)]).toEqual([false, true]);
    // By text it depends on the rows too: a row for each edit loses it both ways, and here only records keep it.
    expect([typed([back, deleted, undone], told), typed([back, deleted, undone], byText)]).toEqual([false, false]);
    expect([typed([back, merged([deleted, undone])], told), typed([back, merged([deleted, undone])], byText)]).toEqual([true, false]);
  });

  it("FAULT: a word is lost on a page the server took back to before a browser's change, on which the iPad had joined lines", () => {
    const body = base("the ", "the the ", "the ", "Next");
    const text = (page: Y.Doc, line: number) => (page.getXmlFragment(field).get(line) as Y.XmlElement).get(0) as Y.XmlText;
    const early = replica(body);
    early.clientID = 6;
    early.transact(() => {
      text(early, 1).delete(0, 8);
      text(early, 2).insert(0, "the ");
      const paragraph = new Y.XmlElement("paragraph");
      paragraph.insert(0, [new Y.XmlText("the ")]);
      early.getXmlFragment(field).push([paragraph]);
    });
    const changed = Y.encodeStateAsUpdate(early);
    const device = editing(changed);
    edit(device, [2], [1]);
    expect(blocks(device.doc)).toEqual(["the the the ", "Next", "the "]);
    // Another browser moves the third line's word without having seen the change.
    const web = replica(body);
    web.clientID = 4;
    web.transact(() => (text(web, 2).delete(0, 4), text(web, 1).insert(0, "the ")));
    /** Opened on `from`, which the server has then; the rest arrives after the first read. */
    const page = (from: Uint8Array, how: boolean) => {
      const [server, opened] = [replica(from), reopened(from, [merged(device.rows)], how)];
      pull(opened, server);
      Y.applyUpdate(server, changed);
      send(web, server);
      pull(opened, server);
      send(opened.doc, server);
      return blocks(server);
    };
    expect(page(body, told)).toEqual(["the the ", "Next", "the "]);
    expect(page(body, byText)).toEqual(["the the the ", "Next", "the "]);
    // Every other page is opened on what its edits were made on.
    for (const how of [told, byText]) expect(page(changed, how)).toEqual(["the the the ", "Next", "the "]);
  });

  it("letters that stay where equal ones are deleted: the row writes nothing, so no send waits for it, also in a rebuilt document", () => {
    const origin = placePage();
    origin.clientID = 3;
    typeAt(origin, 0, 9, " The plan");
    const body = Y.encodeStateAsUpdate(origin);
    const [server, device] = [replica(body), editing(body)];
    device.type(0, 0, "", 10);
    expect(blocks(device.doc)).toEqual(["The planaaaa", "Next"]);
    expect(device.rows[0]!.written!.copies).toHaveLength(1);
    const rebuilt = reopened(body, device.rows, told);
    expect(rebuilt.tracker.unsettled(Y.snapshot(server))).toBe(false);
    rebuilt.tracker.attach(replica(Y.encodeStateAsUpdate(rebuilt.doc), false));
    expect(rebuilt.tracker.unsettled(Y.snapshot(server))).toBe(false);
  });
});

it("counts the moves of a row with formatting once, though Yjs cleans the formatting up in a transaction of its own", () => {
  const { body, device } = start("Alpha Beta line", "Next");
  device.apply({ type: "toggleMark", range: range(device.ref(0), 8, 12), mark: "bold" });
  device.apply({ type: "splitBlock", block: device.ref(0), offset: 6 });
  device.apply({ type: "joinBlocks", block: device.ref(0), next: device.ref(1) });
  const { doc, tracker } = reopened(body, device.rows, told);
  expect(blocks(doc)).toEqual(["Alpha Beta line", "Next"]);
  const { moves } = tracker as unknown as { moves: { pairs: { source: Y.ID; copy: Y.ID }[] }[] };
  const pairs = moves.flatMap(({ pairs }) => pairs.map(({ source, copy }) => [source, copy].map(({ client, clock }) => `${client}:${clock}`).join(" to ")));
  // Enter writes the 6 characters before it again, and the join the 9 after it.
  expect(pairs).toHaveLength(15);
  expect(new Set(pairs).size).toBe(15);
});

it("a copy says nothing of the units before and after it", () => {
  const copy = { client: 9, clock: 10, len: 3, source: { client: 1, clock: 5 } };
  expect(standsFor([copy], { client: 9, clock: 9, len: 5 })).toEqual([
    { unit: { client: 9, clock: 9 }, source: { client: 9, clock: 9, len: 1 } },
    { unit: { client: 9, clock: 10 }, source: { client: 1, clock: 5, len: 3 } },
    { unit: { client: 9, clock: 13 }, source: { client: 9, clock: 13, len: 1 } },
  ]);
});
