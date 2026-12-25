import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, world, type Launch } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * The server takes a join and the repair that corrected it, and the iPad does not hear of it: the reply is lost, or it
 * arrives and the write that stores it fails. A later read is stored, with everything the server has deleted: also what
 * the join itself deleted. The page is then opened from what is stored, which does not say that the server holds the
 * join. Such a build must not take the join's deletions for another person's: the text the repair carried along is on
 * the page once, and taking it away takes it from everyone (the edit README, "Storing a read").
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const LINE = { Beta: "Beta", mention: "@" };
type Case = {
  /** What the browser does while the join waits: types into the joined line, or deletes the line it was joined into. */
  browser: "types into Beta" | "deletes Alpha" | "deletes Alpha, a mention joined into it";
  lost: "the reply" | "the write that stores the reply";
  /** When a body the download queue fetched before the rows arrived is stored: after the later read, if at all. */
  older: "never" | "while closed" | "while open" | "no, a newer one, with the rows in it";
  killed: boolean;
  /** The browser moves the line as the iPad sends, unread by it, and deletes its own copy once it sees both. */
  moves?: boolean;
  /** While the page is closed, the server goes back to its state from before the join, in the same restore generation. */
  back?: boolean;
  /** Opened again, the page sends once; the person joins the last line too and closes it, and the sender goes on alone. */
  joinsAgain?: boolean;
};

/** Each line as text, a mention as "@". */
function shown(doc: Y.Doc): string[] {
  const text = (node: unknown): string => {
    if (node instanceof Y.XmlText) return node.toString();
    const element = node as Y.XmlElement;
    return element.nodeName === "userMention" ? LINE.mention : element.toArray().map(text).join("");
  };
  return doc.getXmlFragment(DOCUMENT_FIELD).toArray().map(text);
}

async function run(strict: boolean, { browser, lost, older, killed, moves = false, back = false, joinsAgain = false }: Case) {
  const w = await world(cleanup, undefined, { strict });
  const [seed, web] = [new Y.Doc(), author(2)];
  cleanup.push(async () => [seed, web].forEach((doc) => doc.destroy()));
  const second = browser.endsWith("joined into it") ? LINE.mention : LINE.Beta;
  writeContent(
    seed.getXmlFragment(DOCUMENT_FIELD),
    ["Title", "Alpha", LINE.Beta, "Omega"].map((line) => content.paragraph(null, line)),
  );
  if (second === LINE.mention) {
    const line = seed.getXmlFragment(DOCUMENT_FIELD).get(2) as Y.XmlElement;
    const mention = new Y.XmlElement("userMention");
    for (const [name, value] of Object.entries({ userId: "u1", name: "Anna" })) mention.setAttribute(name, value);
    line.delete(0, line.length);
    line.insert(0, [mention]);
  }
  w.server.web("p", Y.encodeStateAsUpdate(seed));
  const change = (act: (lines: Y.XmlFragment) => void) => {
    web.receive(Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(web.doc)));
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(() => act(web.doc.getXmlFragment(DOCUMENT_FIELD)));
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  const type = (lines: Y.XmlFragment, line: number, text: string) => {
    const into = (lines.get(line) as Y.XmlElement).get(0) as Y.XmlText;
    into.insert(into.length, text);
  };

  let [online, sends, failing] = [true, false, false];
  const launch = async (): Promise<Launch> => {
    const d = await w.launch();
    const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
    const write = replica.write.bind(replica);
    replica.write = (...args) => (failing ? Promise.reject(new Error("disk I/O error")) : write(...args));
    d.setOnline(() => online);
    d.sendContext.online = () => d.alive() && online && sends;
    return d;
  };
  const read = async () => {
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  };
  let d = await launch();
  await d.download();
  let a = d.open();
  await d.settle();
  online = false;
  expect(a.edit({ type: "joinBackward", at: { block: a.view!.blocks[2]!.ref, offset: 0 } }).status).toBe("applied");
  await d.settle();
  change((lines) => (browser === "types into Beta" ? type(lines, 2, " typed") : lines.delete(1, 1)));
  online = true;
  await read();

  let fetched = { update: w.server.snapshot("p").update, sequence: w.server.sequence("p") };
  let moved = false;
  sends = true;
  w.fault.send = () => {
    if (moves && !moved) {
      moved = true;
      change((lines) => {
        lines.delete(1, 1);
        writeContent(lines, [content.paragraph(null, "Beta")]);
      });
      fetched = { update: w.server.snapshot("p").update, sequence: w.server.sequence("p") };
    }
    if (lost === "the reply") return "lose";
    failing = true;
    return undefined;
  };
  await d.send();
  await d.settle();
  const expected = browser === "types into Beta" ? ["Title", "AlphaBeta typed"] : ["Title", second];
  if (moves) {
    expect(shown(w.server.doc("p"))).toEqual(["Title", "Beta", "Omega", "Beta"]);
    change((lines) => lines.delete(3, 1));
  }
  expect(shown(w.server.doc("p"))).toEqual([...expected, "Omega"]);
  expect((await d.allRows()).filter(({ origin, acknowledged }) => origin === "local" && !acknowledged)).not.toEqual([]);
  [sends, failing, w.fault.send] = [false, false, undefined];

  change((lines) => type(lines, lines.length - 1, " later"));
  await read();
  online = false;
  if (killed) {
    d.kill();
    d = await launch();
  } else {
    a.close();
    await d.settle();
  }
  if (older === "no, a newer one, with the rows in it") {
    await d.download();
    await d.settle();
  }
  const storeOlder = async () => {
    const { snapshot, sequence } = w.server;
    w.server.snapshot = (page) => ({ ...snapshot.call(w.server, page), update: fetched.update });
    w.server.sequence = () => fetched.sequence;
    await d.download();
    Object.assign(w.server, { snapshot, sequence });
    await d.settle();
  };
  if (older === "while closed") await storeOlder();
  if (back) w.server.restore("p", fetched.update);
  a = d.open();
  await d.settle();
  if (older === "while open") await storeOlder();
  const opened = a.text().map((line) => line.replace(/\uFFFC|@Anna/g, LINE.mention));
  // The page may not have read " later" yet: after the failed write it reads again only once that is made up for.
  expect(opened.slice(0, -1)).toEqual(expected);

  online = sends = true;
  if (joinsAgain) {
    d.drafts.sender.resume();
    await d.send();
    expect(a.edit({ type: "joinBackward", at: { block: a.view!.blocks.at(-1)!.ref, offset: 0 } }).status).toBe("applied");
    await d.settle();
    a.close();
    await d.settle();
  }
  for (let i = 0; i < 4; i++) {
    d.drafts.sender.resume();
    await d.send();
    await read();
  }
  const end = joinsAgain ? [...expected.slice(0, -1), `${expected.at(-1)}Omega later`] : [...expected, "Omega later"];
  expect(shown(w.server.doc("p"))).toEqual(end);
  const stored = await d.stored();
  expect(shown(stored)).toEqual(end);
  stored.destroy();
  expect(await d.recovered()).toBeUndefined();
  expect(await d.rows()).toEqual([]);
}

const cases: Case[] = (["types into Beta", "deletes Alpha", "deletes Alpha, a mention joined into it"] as const).flatMap((browser) =>
  [true, false].flatMap((killed) => [
    { browser, lost: "the reply", older: "never", killed } as const,
    { browser, lost: "the reply", older: "while closed", killed } as const,
    { browser, lost: "the reply", older: "while open", killed } as const,
    { browser, lost: "the reply", older: "no, a newer one, with the rows in it", killed } as const,
    { browser, lost: "the write that stores the reply", older: "never", killed } as const,
  ]),
);

describe.each([false, true])("rows the server took without the iPad hearing back (strict: %s)", { timeout: 30_000 }, (strict) => {
  it.each(cases)("the browser $browser; $lost is lost; an older body stored: $older; killed: $killed", (how) => run(strict, how));
});

// The iPad then sends back what the server lost, with every deletion it knows of, also its own join's, and the server says
// so in the next reply while it still lacks the join.
describe.each([false, true])("the server goes back to before the join (strict: %s)", { timeout: 30_000 }, (strict) => {
  const back = cases.filter(({ older, lost }) => older === "never" && lost === "the reply");
  it.each(back)("the browser $browser; killed: $killed", (how) => run(strict, { ...how, back: true }));
  it.each(back)("the browser $browser; killed: $killed; the person joins another line and closes the page", (how) =>
    run(strict, { ...how, back: true, joinsAgain: true }),
  );
});

// The older body says that the browser moved the line, and not that the server took the iPad's: the copy deleted since
// was the browser's. Only the plain way sends past the browser's move; the strict one is refused, and reads first.
it.each(["while closed", "while open"] as const)("the browser moves the line put back and then keeps the iPad's; an older body stored: %s", (older) =>
  run(false, { browser: "deletes Alpha", lost: "the reply", older, killed: true, moves: true }),
);

/**
 * A body made before the iPad's join reached the server, stored after its reply was lost, with the page closed and nothing
 * read since: the body holds all the iPad knows, and still says nothing of the join. The browser had moved the line by then;
 * once it saw both, it kept the iPad's.
 */
it.each([false, true])(
  "the browser moves the line before the join arrives, then keeps the iPad's; a body from between is stored (killed: %s)",
  async (killed) => {
    const w = await world(cleanup);
    const [seed, web] = [new Y.Doc(), author(2)];
    cleanup.push(async () => [seed, web].forEach((doc) => doc.destroy()));
    writeContent(
      seed.getXmlFragment(DOCUMENT_FIELD),
      ["Title", "Alpha", "Beta", "Omega"].map((line) => content.paragraph(null, line)),
    );
    w.server.web("p", Y.encodeStateAsUpdate(seed));
    const change = (act: (lines: Y.XmlFragment) => void) => {
      web.receive(Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(web.doc)));
      const before = Y.encodeStateVector(web.doc);
      web.doc.transact(() => act(web.doc.getXmlFragment(DOCUMENT_FIELD)));
      w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
    };
    let [online, sends] = [true, false];
    const launch = async () => {
      const d = await w.launch();
      d.setOnline(() => online);
      d.sendContext.online = () => d.alive() && online && sends;
      return d;
    };
    let d = await launch();
    await d.download();
    let a = d.open();
    await d.settle();
    online = false;
    expect(a.edit({ type: "joinBackward", at: { block: a.view!.blocks[2]!.ref, offset: 0 } }).status).toBe("applied");
    await d.settle();
    change((lines) => {
      lines.delete(2, 1);
      writeContent(lines, [content.paragraph(null, "Beta")]);
    });
    const { snapshot, sequence } = w.server;
    const [update, at] = [w.server.snapshot("p").update, w.server.sequence("p")];
    // The read before the send fails, so the join leaves as it is; the server takes it, and its reply is lost.
    online = sends = true;
    w.fault.senderSnapshot = w.fault.send = () => "lose";
    await d.send();
    await d.settle();
    [w.fault.senderSnapshot, w.fault.send, sends] = [undefined, undefined, false];
    expect(shown(w.server.doc("p"))).toEqual(["Title", "AlphaBeta", "Omega", "Beta"]);
    change((lines) => lines.delete(3, 1));
    if (killed) {
      d.kill();
      d = await launch();
    } else {
      a.close();
      await d.settle();
    }
    w.server.snapshot = (page) => ({ ...snapshot.call(w.server, page), update });
    w.server.sequence = () => at;
    // Asked for before the join left.
    await d.download("p", new Set());
    Object.assign(w.server, { snapshot, sequence });
    sends = true;
    a = d.open();
    await d.settle();
    for (let i = 0; i < 4; i++) {
      d.drafts.sender.resume();
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    expect(shown(w.server.doc("p"))).toEqual(["Title", "AlphaBeta", "Omega"]);
    expect(a.text()).toEqual(["Title", "AlphaBeta", "Omega"]);
    expect(await d.rows()).toEqual([]);
  },
);

it("the same through the download queue: the join leaves while the body is on its way", { timeout: 30_000 }, async () => {
  const w = await world(cleanup);
  const [seed, web] = [new Y.Doc(), author(2)];
  cleanup.push(async () => [seed, web].forEach((doc) => doc.destroy()));
  writeContent(
    seed.getXmlFragment(DOCUMENT_FIELD),
    ["Title", "Alpha", "Beta", "Omega"].map((line) => content.paragraph(null, line)),
  );
  w.server.web("p", Y.encodeStateAsUpdate(seed));
  const change = (act: (lines: Y.XmlFragment) => void) => {
    web.receive(Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(web.doc)));
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(() => act(web.doc.getXmlFragment(DOCUMENT_FIELD)));
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  let sends = false;
  const d = await w.launch({ realQueue: true });
  d.sendContext.online = () => d.alive() && sends;
  await d.replica.write((tx) => tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind, id) VALUES ('page', 'p')"));
  const a = d.open();
  await d.settle();
  expect(a.edit({ type: "joinBackward", at: { block: a.view!.blocks[2]!.ref, offset: 0 } }).status).toBe("applied");
  await d.settle();
  a.close();
  await d.settle();
  change((lines) => {
    lines.delete(2, 1);
    writeContent(lines, [content.paragraph(null, "Beta")]);
  });
  // The queue's answer is made; before it is stored, the join leaves without its read, arrives, and its reply is lost. The
  // iPad knows of the newer page, so only a read the server refuses lets the join go (`newerBodyWaits`).
  const snapshot = w.server.snapshot.bind(w.server);
  let meanwhile: Promise<void> | undefined;
  w.server.snapshot = (page) => {
    const made = snapshot(page);
    w.server.snapshot = snapshot;
    sends = true;
    w.fault.senderSnapshot = () => refuse(413, "document_too_large");
    w.fault.send = () => "lose";
    d.drafts.sender.resume();
    meanwhile = d.send().then(() => {
      [w.fault.senderSnapshot, w.fault.send, sends] = [undefined, undefined, false];
      expect(shown(w.server.doc("p"))).toEqual(["Title", "AlphaBeta", "Omega", "Beta"]);
      change((lines) => lines.delete(3, 1));
    });
    return made;
  };
  const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
  const write = replica.write.bind(replica);
  replica.write = async (...args) => {
    // The queue's write of finished bodies, by its call of each body's own.
    if (/\bwrite\(tx[,)]/.test(String(args[0]))) await meanwhile;
    return write(...args);
  };
  await w.time.advance(300_000);
  d.queue!.wake();
  await d.settle();
  expect(meanwhile).toBeDefined();
  sends = true;
  d.open();
  await d.settle();
  for (let i = 0; i < 4; i++) {
    d.drafts.sender.resume();
    await d.send();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  }
  expect(shown(w.server.doc("p"))).toEqual(["Title", "AlphaBeta", "Omega"]);
  expect(await d.rows()).toEqual([]);
});
