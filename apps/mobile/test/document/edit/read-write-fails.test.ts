import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, paragraphs, world, type World } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * One failed write of a read's group (the edit README, [Not yet supported], "One failed write of a read can cost a
 * browser's words"). The iPad has an unsent join of "Beta line" into "Alpha line", and a browser types into Gamma, then
 * into Beta and Gamma again. From the first read's write on, the disk is slow and writes wait in order. Either the page's
 * read (no repair) waits there and the sender's read behind it calls for a rescue of the browser's " wtwo" into the
 * joined paragraph, or the sender's read is the first to wait. One write fails: then the session builds again, the join
 * leaves without the rescue, and " wtwo" is on no device. With the person typing beside Beta's text meanwhile, the page
 * is `failed` too, and that typing is neither sent nor recovery text. `main` loses " wtwo" only when the sender's read
 * fails alone with plain sends (2 of these 8); when the typing's own write fails instead, `main` loses it in both modes,
 * and this change in neither (the last test; the typing whose write failed is lost on both).
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const turns = async (n = 40) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};
const count = (value: string, piece: string) => value.split(piece).length - 1;

function seed(w: World, lines: string[]) {
  const peer = new Y.Doc();
  writeContent(
    peer.getXmlFragment(DOCUMENT_FIELD),
    lines.map((line) => content.paragraph(null, line)),
  );
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

/** A browser that reads the server before each save; it types at the end of a paragraph's text. */
function browser(w: World) {
  const web = author(2);
  cleanup.push(async () => web.destroy());
  const textAt = (index: number) => (web.doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement).get(0) as Y.XmlText;
  return (index: number, value: string) => {
    web.receive(Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(web.doc)));
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(() => textAt(index).insert(textAt(index).length, value));
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
}

type Case = { pull: boolean; typing: boolean; failing: "read" | "typing" };

async function run({ strict, pull, typing, failing }: Case & { strict: boolean }) {
  const w = await world(cleanup, undefined, { strict });
  seed(w, ["Alpha line", "Beta line", "Gamma line"]);
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  const type = browser(w);
  d.sendContext.online = () => false;
  expect(a.edit({ type: "joinBackward", at: { block: a.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("applied");
  await d.settle();
  type(2, " wone");
  // One slow disk: from the first write of a read's group on, writes wait in order, and one of them fails.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
  const write = replica.write.bind(replica);
  const { journal } = d.drafts;
  const queueRead = journal.queueRead.bind(journal);
  let reading = false;
  journal.queueRead = (...args) => {
    reading = true;
    try {
      return queueRead(...args);
    } finally {
      reading = false;
    }
  };
  let held = false;
  let writes = 0;
  let tail: Promise<unknown> = gate;
  replica.write = (...args: unknown[]) => {
    if (!held && !reading) return write(...args);
    writes++;
    const fails = writes === (failing === "read" ? 1 : 2);
    held = true;
    const mine = tail.then(() => {
      if (fails) throw new Error("disk I/O error");
      return write(...args);
    });
    tail = mine.catch(() => undefined);
    return mine;
  };
  const first = pull ? w.time.advance(PROBE_INTERVAL) : Promise.resolve();
  await turns();
  if (pull) expect(held).toBe(true);
  type(1, " wtwo");
  type(2, " wthree");
  d.sendContext.online = () => true;
  const sending = d.drafts.sender.flush(d.sendContext);
  await turns();
  const typed = typing ? a.type(" qbeside", 1).status : "none";
  await turns(5);
  expect(held).toBe(true);
  open();
  await first;
  await sending;
  await d.settle();
  for (let i = 0; i < 5; i++) {
    d.drafts.sender.resume();
    await d.send();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  }
  const page = paragraphs(w.server.doc("p")).join("|");
  const recovered = (await d.recovered()) ?? "";
  // Typing whose own write failed is lost with the page `failed`, on `main` too: only the words of others are counted then.
  const words = ["Alpha", "Beta line", "Gamma", "wone", "wtwo", "wthree", ...(typed === "applied" && failing === "read" ? ["qbeside"] : [])];
  const wrong = words
    .filter((word) => count(page, word) + count(recovered, word) !== 1)
    .map((word) => `${word} x${count(page, word)}+${count(recovered, word)}`);
  expect({ wrong, page, same: a.text().join("|") === page, rows: (await d.rows()).length }).toMatchObject({ wrong: [], same: true, rows: 0 });
}

for (const strict of [false, true])
  describe(`one failed write of a read's group${strict ? " (strict)" : ""}`, { timeout: 30_000 }, () => {
    for (const typing of [false, true])
      for (const pull of [true, false]) {
        // Every plain case loses the browser's word, and every strict one with the person typing.
        const loses = !strict || typing;
        const name = `${pull ? "the page's read fails, the sender's read behind it" : "the sender's read fails"}${typing ? ", the person typing beside the browser's text" : ""}`;
        (loses ? it.fails : it)(`${loses ? "FAULT: " : ""}${name}: every word is on the page or in the recovery text once`, () =>
          run({ strict, pull, typing, failing: "read" }),
        );
      }

    it("the typing's own write fails behind the sender's read: the browser's words are on the page once", () =>
      run({ strict, pull: false, typing: true, failing: "typing" }));
  });
