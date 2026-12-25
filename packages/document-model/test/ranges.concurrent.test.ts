import { describe, expect, it } from "vitest";
import { type DocumentBinding, type EditIntent } from "../src/index";
import { meet, ORDERS, shown, type Edit } from "./meet-fixture";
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
const TEXTS = { "a deletion": "", "typing over it": "Xy" };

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
