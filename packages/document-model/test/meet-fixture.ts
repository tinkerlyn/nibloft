import { expect } from "vitest";
import * as Y from "yjs";
import { writtenBy, type Written } from "../src/index";
import { ipad, pull, send } from "./moves-fixture";
import { body, open, pageOf, type Node } from "./ranges-fixture";

/** An iPad edits a page while someone else does, unseen: then both edits meet on the server. */

export const ORDERS = ["the iPad's edit reaches the server first", "the other person's typing does"] as const;
export type Order = (typeof ORDERS)[number];

/** The text nodes of a page by the line they show. */
export function textIn(doc: Y.Doc, line: string): Y.XmlText {
  const visit = (node: Y.XmlFragment | Y.XmlElement): Y.XmlText[] =>
    node.toArray().flatMap((child) => (child instanceof Y.XmlText ? [child] : child instanceof Y.XmlElement ? visit(child) : []));
  return visit(body(doc)).find((text) => text.toString() === line)!;
}
export const shown = (doc: Y.Doc) => {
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

export type Edit = (device: ReturnType<typeof ipad>) => { ok: boolean };
type Row = { bytes: Uint8Array; written: Written | undefined };

/** Where someone else types `[P]`, or what else they do. */
export type Other = readonly [line: string, offset: number] | ((fragment: Y.XmlFragment) => void);

/** Both edit, unseen; then everything is exchanged, and all have the same page, which this gives. */
export function meet(nodes: Node[], order: Order, edit: Edit, other: Other, closed = false): string[] {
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
