import { expect, test } from "vitest";
import * as Y from "yjs";
import { DOCUMENT_EDIT_ORIGIN } from "../src/index";
import { field, ipad, pull, replica, send } from "./moves-fixture";

/**
 * From the review of pull request 85. The search for hidden text (`sharedStretches`) spends its work also on hashes that
 * are equal by accident, so which character stands for an embed decides, by a few units of 4,000,000, where it runs out.
 * In text that holds none of the characters that stood for nodes before, they still do, and it runs out where it did.
 *
 * The iPad joined a long line into the first one, unsent. The browser joined it into a line that was gone, and wrote its
 * text into a new line as well. The work runs out at the line's last sentence.
 */
const LAST = "Ask Ben whether the garden door is locked.";
const words = (length: number, salt: number) => {
  const list = ["milk ", "bread ", "Anna ", "at five ", "the dentist ", "Monday ", "or ", "and then ", "call ", "one more "];
  let [x, out] = [salt, ""];
  while (out.length < length) {
    x = (Math.imul(x, 48271) >>> 0) % 0x7fffffff;
    out += list[x % 10];
  }
  return out.slice(0, length);
};
type Part = string | { image: string };
const textAt = (doc: Y.Doc, block: number) => (doc.getXmlFragment(field).get(block) as Y.XmlElement).get(0) as Y.XmlText;
const write = (text: Y.XmlText, parts: readonly Part[]) => {
  for (const part of parts)
    if (typeof part === "string") text.insert(text.length, part);
    else text.insertEmbed(text.length, part);
};
const insertLine = (doc: Y.Doc, block: number, parts: readonly Part[]) => {
  const node = new Y.XmlElement("paragraph");
  doc.getXmlFragment(field).insert(block, [node]);
  node.insert(0, [new Y.XmlText()]);
  write(textAt(doc, block), parts);
};

test.each([
  [30, 10_329, 1],
  [36, 10_317, 1],
  [29, 10_333, 1],
  [15, 10_355, 2],
])(
  "the work runs out in the last sentence of a line with %i embeds, after %i characters more: it shows as often as before",
  (embeds, more, times) => {
    const rows = Array.from(
      { length: 244 },
      (_, k) => "| open | call the dentist about the invoice of last month, please |" + String.fromCharCode(0x4e00 + k),
    ).join("");
    const filler = String.fromCharCode(...Array.from({ length: more }, (_, k) => 0x5000 + k));
    const prose = words(3000, 11);
    const between = Array.from({ length: embeds }, (_, k): Part[] => [{ image: "x" }, [...prose.slice(k * 40, k * 40 + 40)].reverse().join("")]).flat();
    const line = [rows, filler, ...between, LAST];
    const again = rows.replace(/[\u4e00-\u9fff]/g, (row) => String.fromCharCode(row.charCodeAt(0) + 0x2000));
    const seed = new Y.Doc();
    seed.clientID = 1;
    [["Alpha"], ["ab"], line, ["Omega"]].forEach((parts, block) => insertLine(seed, block, parts));
    const origin = Y.encodeStateAsUpdate(seed);
    const [server, web] = [replica(origin), replica(origin)];
    web.clientID = 20;
    const device = ipad(origin);
    device.doc.clientID = 30;
    device.tracker.addOwn(30);
    const step = (act: () => void) => device.doc.transact(act, DOCUMENT_EDIT_ORIGIN);
    pull(device, server);
    step(() => device.doc.getXmlFragment(field).delete(1, 1));
    send(device.doc, server);
    pull(device, server);
    step(() => {
      device.doc.getXmlFragment(field).delete(1, 1);
      write(textAt(device.doc, 0), line);
    });
    web.transact(() => {
      write(textAt(web, 1), line);
      web.getXmlFragment(field).delete(2, 1);
      insertLine(web, 2, [`${again}#${filler}#${words(2500, 23)}#${LAST}`]);
    });
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    const shown = [0, 1].map((block) =>
      textAt(server, block)
        .toDelta()
        .map(({ insert }: { insert: unknown }) => (typeof insert === "string" ? insert : "@"))
        .join(""),
    );
    expect(shown.join("\n").split(LAST)).toHaveLength(times + 1);
  },
  60_000,
);
