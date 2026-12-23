import { expect, test } from "vitest";
import * as Y from "yjs";
import { everyUnitBut, field, ipad, pull, replica, send } from "./moves-fixture";

/** Text the iPad deleted before counts among the texts that leave too few characters, though no run holds it (`already`). */
test("another device's move of a line with an embed is not compared where text the iPad had deleted in it holds every character", () => {
  const every = everyUnitBut([]);
  const seed = new Y.Doc();
  seed.clientID = 1;
  const add = (doc: Y.Doc, at: number, ...parts: string[]) => {
    const [node, text] = [new Y.XmlElement("paragraph"), new Y.XmlText()];
    doc.getXmlFragment(field).insert(at, [node]);
    node.insert(0, [text]);
    for (const part of parts) part === "@" ? text.insertEmbed(text.length, { image: "x" }) : text.insert(text.length, part);
  };
  const textAt = (doc: Y.Doc, block: number) => (doc.getXmlFragment(field).get(block) as Y.XmlElement).get(0) as Y.XmlText;
  add(seed, 0, "Alpha");
  add(seed, 1, "Call the dentist", "@", every);
  const origin = Y.encodeStateAsUpdate(seed);
  const [server, web] = [replica(origin), replica(origin)];
  const device = ipad(origin);
  pull(device, server);
  textAt(device.doc, 1).delete(17, every.length);
  send(device.doc, server);
  pull(device, server);
  textAt(device.doc, 1).insert(16, " iPad");
  web.transact(() => {
    web.getXmlFragment(field).delete(1, 1);
    add(web, 1, "Call the dentist", "@");
  });
  send(web, server);
  pull(device, server);
  send(device.doc, server);
  const left = textAt(server, 1)
    .toDelta()
    .map(({ insert }: { insert: unknown }) => (typeof insert === "string" ? insert : "@"))
    .join("");
  expect(left).toBe("Call the dentist@");
}, 60_000);
