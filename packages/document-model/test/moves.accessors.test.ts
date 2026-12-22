import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { apply, base, field, ipad, ref, replica, send } from "./moves-fixture";

/**
 * The tracker's two read-only questions for the iPad's strict sends: which own moves took text the server holds
 * (`heldMoveUnsettled`, the read before a strict send) and which unit an own copy came from (`copiedFrom`, the naming
 * of own copies that arrive deleted).
 */

const replace = (device: ReturnType<typeof ipad>, block: number, offset: number, text: string) =>
  apply(device.model, { type: "replaceText", range: { from: { block: ref(device, block), offset }, to: { block: ref(device, block), offset } }, text });
const split = (device: ReturnType<typeof ipad>, block: number, offset: number) => apply(device.model, { type: "splitBlock", block: ref(device, block), offset });
/** The text units of a top-level paragraph's first text node, in order. */
function unitsOf(doc: Y.Doc, block: number): Y.ID[] {
  const text = (doc.getXmlFragment(field).get(block) as Y.XmlElement).get(0) as Y.XmlText;
  const ids: Y.ID[] = [];
  for (let item = text._start; item; item = item.right) {
    if (item.deleted || !item.countable) continue;
    for (let offset = 0; offset < item.length; offset++) ids.push(Y.createID(item.id.client, item.id.clock + offset));
  }
  return ids;
}

describe("heldMoveUnsettled", () => {
  test("Enter after own typing moves nothing the server holds: no read, though the move is unsettled", () => {
    const origin = base("Alpha");
    const server = replica(origin);
    const device = ipad(origin);
    device.tracker.serverHolds(Y.snapshot(server).sv);
    replace(device, 0, 5, " typed tail");
    split(device, 0, 11);
    expect(device.tracker.unsettled(Y.snapshot(server))).toBe(true);
    expect(device.tracker.heldMoveUnsettled(Y.snapshot(server))).toBe(false);
  });

  test("Enter in the middle of a paragraph the server holds takes its text: a read, until the server holds the move", () => {
    const origin = base("Alpha line");
    const server = replica(origin);
    const device = ipad(origin);
    device.tracker.serverHolds(Y.snapshot(server).sv);
    split(device, 0, 5);
    expect(device.tracker.heldMoveUnsettled(Y.snapshot(server))).toBe(true);
    send(device.doc, server);
    expect(device.tracker.heldMoveUnsettled(Y.snapshot(server))).toBe(false);
  });

  test("a join of two paragraphs the server holds takes text it holds", () => {
    const origin = base("Alpha", "Beta");
    const server = replica(origin);
    const device = ipad(origin);
    device.tracker.serverHolds(Y.snapshot(server).sv);
    apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) });
    expect(device.tracker.heldMoveUnsettled(Y.snapshot(server))).toBe(true);
  });

  test("asking changes nothing the tracker decides", () => {
    const origin = base("Alpha line");
    const server = replica(origin);
    const device = ipad(origin);
    device.tracker.serverHolds(Y.snapshot(server).sv);
    split(device, 0, 5);
    const version = device.tracker.version;
    for (let i = 0; i < 3; i++) device.tracker.heldMoveUnsettled(Y.snapshot(server));
    expect(device.tracker.version).toBe(version);
    expect(device.tracker.unsettled(Y.snapshot(server))).toBe(true);
  });
});

describe("copiedFrom", () => {
  // A split moves the shorter side of the paragraph into a new one: here the tail.
  test("the copies of a split name the units they came from; typing came from nothing", () => {
    const origin = base("Alpha line");
    const device = ipad(origin);
    const server = unitsOf(device.doc, 0);
    replace(device, 0, 10, "!");
    const typed = unitsOf(device.doc, 0)[10]!;
    expect(typed.client).toBe(device.doc.clientID);
    split(device, 0, 7);
    const moved = unitsOf(device.doc, 1);
    expect(moved).toHaveLength(4);
    // "ine" came from the server's units, "!" from the iPad's own typing, which came from nothing.
    expect(moved.map((id) => device.tracker.copiedFrom(id))).toEqual([...server.slice(7, 10), typed]);
    expect(device.tracker.copiedFrom(typed)).toBeUndefined();
    expect(unitsOf(device.doc, 0).map((id) => device.tracker.copiedFrom(id))).toEqual(Array(7).fill(undefined));
  });

  test("a copy of a copy names the copy before it: the chain leads back to the server's unit", () => {
    const origin = base("Alpha line");
    const device = ipad(origin);
    const server = unitsOf(device.doc, 0)[9]!;
    split(device, 0, 7);
    const first = unitsOf(device.doc, 1)[2]!;
    expect(device.tracker.copiedFrom(first)).toEqual(server);
    split(device, 1, 2);
    const second = unitsOf(device.doc, 2)[0]!;
    expect(device.tracker.copiedFrom(second)).toEqual(first);
    expect(device.tracker.copiedFrom(server)).toBeUndefined();
  });

  test("the lookup follows moves made after an earlier question", () => {
    const origin = base("Alpha line", "Beta");
    const device = ipad(origin);
    split(device, 0, 7);
    expect(device.tracker.copiedFrom(unitsOf(device.doc, 1)[0]!)).toBeDefined();
    const before = [...unitsOf(device.doc, 1), ...unitsOf(device.doc, 2)];
    const roots = (ids: Y.ID[]) => ids.map((id) => device.tracker.copiedFrom(id) ?? id);
    const expected = roots(before);
    apply(device.model, { type: "joinBlocks", block: ref(device, 1), next: ref(device, 2) });
    const joined = unitsOf(device.doc, 1);
    expect(joined).toHaveLength(7);
    // Whichever side the join moved, every unit leads back to where it was before, through at most one more copy.
    expect(joined.map((id) => roots([device.tracker.copiedFrom(id) ?? id])[0])).toEqual(expected);
  });
});
