import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { writtenBy, type DocumentBinding, type EditIntent, type Written } from "../src/index";
import { ipad, pull, send } from "./moves-fixture";
import { across, body, bullets, heading, item, lineOf, open, p, pageOf, quote, textBlocks, type Node } from "./ranges-fixture";

/**
 * An iPad deletes, or types over, a range across blocks while someone else types on the same page, unseen. Their typing
 * is kept wherever its place on the page is, before the range, where it begins and after it, and what moved up with the
 * rest of the last block keeps it as a join does. What they type in a block that goes is lost with it, as between two
 * browsers: the tests named `FAULT:` pin what ends wrong today (the iPad's editor README, "Not yet supported").
 */

const PAGES: Record<string, Node[]> = {
  paragraphs: [p("before"), p("alpha"), p("middle"), p("omega"), p("after")],
  "lists and a quote": [p("before"), bullets(item(p("alpha"))), quote(heading("middle")), bullets(item(p("omega")), item(p("next"))), p("after")],
};
const ORDERS = ["the iPad's edit reaches the server first", "the other person's typing does"] as const;
type Order = (typeof ORDERS)[number];
const TEXTS = { "a deletion": "", "typing over it": "Xy" };

/** The text nodes of a page by the line they show. */
function textIn(doc: Y.Doc, line: string): Y.XmlText {
  const visit = (node: Y.XmlFragment | Y.XmlElement): Y.XmlText[] =>
    node.toArray().flatMap((child) => (child instanceof Y.XmlText ? [child] : child instanceof Y.XmlElement ? visit(child) : []));
  return visit(body(doc)).find((text) => text.toString() === line)!;
}
const shown = (doc: Y.Doc) => {
  const visit = (node: Y.XmlFragment | Y.XmlElement): string[] =>
    node.toArray().flatMap((child) => {
      if (!(child instanceof Y.XmlElement)) return [];
      const text = child.toArray().filter((part) => part instanceof Y.XmlText);
      return child.nodeName === "paragraph" || child.nodeName === "heading"
        ? [text.map((part) => (part.toDelta() as { insert: string }[]).map(({ insert }) => insert).join("")).join("")]
        : visit(child);
    });
  return visit(body(doc));
};

type Edit = (device: ReturnType<typeof ipad>) => { ok: boolean };
type Row = { bytes: Uint8Array; written: Written | undefined };

/** Where someone else types `[P]`, or what else they do. */
type Other = readonly [line: string, offset: number] | ((fragment: Y.XmlFragment) => void);

/** Both edit, unseen; then everything is exchanged, and all have the same page, which this gives. */
function meet(nodes: Node[], order: Order, edit: Edit, other: Other, closed = false): string[] {
  const page = pageOf(...nodes);
  const [server, web] = [open(page, 5, true), open(page, 20, true)];
  let device = ipad(page);
  pull(device, server);
  const rows: Row[] = [];
  device.doc.on("afterTransaction", (transaction: Y.Transaction) => {
    if (transaction.local) rows.push({ bytes: new Uint8Array(), written: writtenBy(body(device.doc), transaction) });
  });
  device.doc.on("update", (bytes: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
    if (transaction.local) rows.at(-1)!.bytes = bytes;
  });
  if (typeof other === "function") other(body(web));
  else textIn(web, other[0]).insert(other[1], "[P]");
  expect(edit(device)).toMatchObject({ ok: true });
  expect(rows).toHaveLength(1);
  if (closed) {
    // The app was closed: the page is built again from what the server held and the row, by what the row says it wrote.
    const again = ipad(page, [device.doc.clientID]);
    const held = Y.snapshot(again.doc);
    again.tracker.serverHolds(held.sv, held.ds);
    const [{ bytes, written }] = rows as [Row];
    expect(written).toBeDefined();
    again.tracker.replay(bytes, () => Y.applyUpdate(again.doc, bytes), undefined, written);
    device = again;
  }
  if (order === ORDERS[0]) send(device.doc, server);
  send(web, server);
  for (let round = 0; round < 3; round++) {
    pull(device, server);
    send(device.doc, server);
  }
  send(server, web);
  const pages = [server, web, device.doc].map(shown);
  expect(pages[1]).toEqual(pages[0]);
  expect(pages[2]).toEqual(pages[0]);
  return pages[0]!;
}

const range =
  (start: number, end: number, text: string): Edit =>
  ({ model }) =>
    across(model, ["alpha", start], ["omega", end], text);

describe.each(Object.entries(PAGES))("%s", (_, nodes) => {
  const rest = nodes.length === 5 && nodes[1]![0] === "bulletList" ? ["next", "after"] : ["after"];
  describe.each(ORDERS)("%s", (order) => {
    describe.each(Object.entries(TEXTS))("%s", (_, text) => {
      it.each([false, true])("typing before the range, at its start and after it is kept (app closed in between: %s)", (closed) => {
        const at = (place: readonly [string, number]) => meet(nodes, order, range(2, 2, text), place, closed);
        expect(at(["before", 3])).toEqual(["bef[P]ore", `al${text}ega`, ...rest]);
        expect(at(["alpha", 1])).toEqual(["before", `a[P]l${text}ega`, ...rest]);
        expect(at(["alpha", 4])).toEqual(["before", `al[P]${text}ega`, ...rest]);
        expect(at(["after", 2])).toEqual(["before", `al${text}ega`, ...rest.slice(0, -1), "af[P]ter"]);
      });

      it.each([false, true])("typing in the last block follows its rest up, if it was there to be read (app closed in between: %s)", (closed) => {
        const read = order === ORDERS[1];
        const at = (place: readonly [string, number]) => meet(nodes, order, range(2, 2, text), place, closed);
        expect(at(["omega", 4])).toEqual(["before", read ? `al${text}eg[P]a` : `al${text}ega`, ...rest]);
        expect(at(["omega", 1])).toEqual(["before", read ? `al${text}[P]ega` : `al${text}ega`, ...rest]);
      });

      it("FAULT: what someone types in a block between the two ends goes with it, read or not", () => {
        for (const closed of [false, true]) {
          // As it should end, the words are on the page.
          expect(meet(nodes, order, range(2, 2, text), ["middle", 3], closed)).toEqual(["before", `al${text}ega`, ...rest]);
          expect(meet(nodes, order, range(0, 5, text), ["middle", 3], closed)).toEqual(["before", text, ...rest]);
        }
      });
    });
  });
});

describe("beside the edits of one block there were before", () => {
  const nodes = [p("before"), p("alpha"), p("omega"), p("after")];
  const at = (model: DocumentBinding, line: string) => textBlocks(model).find((block) => lineOf(block) === line)!.ref;
  const run = (model: DocumentBinding, intent: EditIntent) => model.apply(intent, model.project().revision);
  const joins: Edit = ({ model }) => run(model, { type: "joinBlocks", block: at(model, "alpha"), next: at(model, "omega") });

  it.each(ORDERS)("FAULT: typing in the last block goes when it arrives after the edit, as with a plain join: %s", (order) => {
    const [plain, over] = [joins, range(5, 0, "")].map((edit) => meet(nodes, order, edit, ["omega", 4]));
    expect(plain).toEqual(["before", order === ORDERS[0] ? "alphaomega" : "alphaomeg[P]a", "after"]);
    expect(over).toEqual(plain);
  });

  it.each(ORDERS)("a last block taken up whole is put back when someone deleted the first one, as after a plain join: %s", (order) => {
    const [plain, over] = [joins, range(2, 0, "")].map((edit) => meet(nodes, order, edit, (fragment) => fragment.delete(1, 1)));
    expect(plain).toEqual(["before", ...(order === ORDERS[0] ? [] : ["omega"]), "after"]);
    expect(over).toEqual(plain);
  });

  it.each(ORDERS)("FAULT: what is left of the last block goes with the first one, if someone deletes that: %s", (order) => {
    // As it should end, "ega" is on the page. The same as when its start is deleted and the rest joined, one after the other.
    expect(meet(nodes, order, range(2, 2, ""), (fragment) => fragment.delete(1, 1))).toEqual(["before", "after"]);
    const [server, web, device] = [open(pageOf(...nodes), 5, true), open(pageOf(...nodes), 20, true), ipad(pageOf(...nodes))];
    pull(device, server);
    const start = { block: at(device.model, "omega"), offset: 0 };
    expect(run(device.model, { type: "replaceText", range: { from: start, to: { ...start, offset: 2 } }, text: "" })).toMatchObject({ ok: true });
    expect(run(device.model, { type: "joinBlocks", block: at(device.model, "alpha"), next: at(device.model, "ega") })).toMatchObject({ ok: true });
    body(web).delete(1, 1);
    if (order === ORDERS[0]) send(device.doc, server);
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    expect(shown(server)).toEqual(["before", "after"]);
  });
});

describe("other edits at the same moment", () => {
  it.each(ORDERS)("a deletion from the start of the first block keeps typing in the rest of the last one, which stays in place: %s", (order) => {
    for (const [nodes, rest] of [
      [PAGES.paragraphs!, ["after"]],
      [PAGES["lists and a quote"]!, ["next", "after"]],
    ] as const) {
      expect(meet(nodes, order, range(0, 2, ""), ["omega", 4])).toEqual(["before", "eg[P]a", ...rest]);
      expect(meet(nodes, order, range(0, 0, ""), ["omega", 4])).toEqual(["before", "omeg[P]a", ...rest]);
    }
  });

  it("two iPads delete ranges that overlap, and both show the same", () => {
    const page = pageOf(p("one"), p("two"), p("three"), p("four"), p("five"));
    for (const reversed of [false, true]) {
      const server = open(page, 5, true);
      const devices = [ipad(page), ipad(page)];
      for (const device of devices) pull(device, server);
      expect(across(devices[0]!.model, ["one", 1], ["three", 5])).toMatchObject({ ok: true });
      expect(across(devices[1]!.model, ["two", 3], ["five", 2])).toMatchObject({ ok: true });
      if (reversed) devices.reverse();
      for (let round = 0; round < 3; round++) {
        for (const device of devices) {
          pull(device, server);
          send(device.doc, server);
        }
      }
      for (const { doc } of devices) send(server, doc);
      // "ve" went into "two", which the other one deleted: the fault above.
      for (const doc of [server, ...devices.map((device) => device.doc)]) expect(shown(doc)).toEqual(["o"]);
    }
  });
});
