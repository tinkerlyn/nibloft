import { expect, it } from "vitest";
import * as Y from "yjs";
import * as lib from "../src/index";
import { base, blocks, field, ipad, pull, replica, send } from "./moves-fixture";

/**
 * An Enter between two halves that start alike, when the browser moved the whole line on: the equal letters show once.
 * Also runs against a version whose tracker reads no records: every row is compared by text there.
 */

const writtenBy = (lib as any).writtenBy as undefined | ((fragment: Y.XmlFragment, transaction: Y.Transaction) => any);

/** "Buy milk Buy eggs", a line break and "today" in one line, "Next" under it; the iPad's edits; the browser's Enter at 0. */
function page(edits: any[]) {
  const doc = replica(base("Buy milk Buy eggs", "Next"), false);
  doc.clientID = 2;
  const end = new Y.XmlText();
  end.insert(0, "today");
  (doc.getXmlFragment(field).get(0) as Y.XmlElement).insert(1, [new Y.XmlElement("hardBreak"), end]);
  const body = Y.encodeStateAsUpdate(doc);
  const [web, server, device] = [replica(body), replica(body), ipad(body)];
  web.clientID = 4;
  device.doc.clientID = 9;
  device.tracker.addOwn(9);
  const fragment = device.doc.getXmlFragment(field);
  const rows: { bytes: Uint8Array; written: any }[] = [];
  let written: any;
  device.doc.on("afterTransaction", (t: Y.Transaction) => (written = t.local ? writtenBy?.(fragment, t) : written));
  device.doc.on("update", (bytes: Uint8Array, _o: unknown, _d: Y.Doc, t: Y.Transaction) => void (t.local && rows.push({ bytes, written })));
  for (const { block, ...edit } of edits) {
    const { blocks, revision } = device.model.project();
    expect(device.model.apply({ ...edit, block: blocks[block]!.ref }, revision)).toMatchObject({ ok: true });
  }
  web.transact(() => {
    const f = web.getXmlFragment(field);
    const text = (f.get(0) as Y.XmlElement).get(0) as Y.XmlText;
    const line = new Y.XmlElement("paragraph");
    const moved = text.toString();
    f.insert(1, [line]);
    line.insert(0, [new Y.XmlText(moved)]);
    text.delete(0, moved.length);
  });
  send(web, server);
  const one = {
    bytes: Y.mergeUpdates(rows.map((r) => r.bytes)),
    written: writtenBy && {
      typed: rows.flatMap((r) => r.written.typed),
      copies: rows.flatMap((r) => r.written.copies),
      gone: rows.flatMap((r) => r.written.gone),
      undone: false,
    },
  };
  return { body, server, rows, merged: [one] };
}
/** The page opened again on the body, read, sent. */
function ends(body: Uint8Array, rows: { bytes: Uint8Array; written: any }[], from: Y.Doc, told: boolean) {
  const [server, device] = [replica(Y.encodeStateAsUpdate(from)), ipad(body)];
  device.doc.clientID = 10;
  device.tracker.addOwn(10);
  const held = Y.snapshot(device.doc);
  device.tracker.serverHolds(held.sv, held.ds);
  for (const { bytes, written } of rows) device.tracker.replay(bytes, () => Y.applyUpdate(device.doc, bytes), undefined, told ? written : undefined);
  pull(device, server);
  send(device.doc, server);
  return blocks(server);
}
const right = ["", "today", "Buy milk Buy eggs", "Next"];
const enter = [{ type: "splitBlock", block: 0, offset: 9 }];
const three = [...enter, { type: "splitBlock", block: 0, offset: 5 }, { type: "backspaceAtBlockStart", block: 2 }];

for (const [how, told] of [
  ["records", true],
  ["text", false],
] as const) {
  it(`one Enter before "Buy eggs", by ${how}`, () => {
    const p = page(enter);
    expect(ends(p.body, p.rows, p.server, told)).toEqual(right);
  });
  it(`Enter, Enter, Backspace in one row, by ${how}`, () => {
    const p = page(three);
    expect(ends(p.body, p.merged, p.server, told)).toEqual(right);
  });
}
