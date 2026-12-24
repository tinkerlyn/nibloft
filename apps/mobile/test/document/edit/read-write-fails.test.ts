import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { page } from "../../downloads/fixtures";
import { breakBodyWrite } from "./body-fault";
import { author, paragraphs, world, type Launch, type World } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * A repair that could not be stored (the edit README, "Storing a read", step 5). The iPad has an unsent join of "Beta
 * line" into "Alpha line", and a browser types into Beta. The server applies the join as it is: without the repair, the
 * rescue of the browser's words into the joined paragraph, they are on no device, and no later read brings them back. So
 * while a repair is not stored, no row of the page leaves. A read's group that fails is written once more, with the typing
 * behind it; after that the page reads again before it sends. What a read, a stored body or a build called for counts
 * alike, and so does an answer that found the page closed or built again. `read-write-sweep.test.ts` fails and cuts off
 * every write of this way in turn.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const turns = async (n = 40) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};
const count = (value: string, piece: string) => value.split(piece).length - 1;

function seed(w: World, lines: string[], pageId = "p") {
  const peer = new Y.Doc();
  writeContent(
    peer.getXmlFragment(DOCUMENT_FIELD),
    lines.map((line) => content.paragraph(null, line)),
  );
  w.server.web(pageId, Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

/** A browser that reads the server before each save; it types at the end of a paragraph's text. */
function browser(w: World, pageId = "p") {
  const web = author(2);
  cleanup.push(async () => web.destroy());
  const textAt = (index: number) => (web.doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement).get(0) as Y.XmlText;
  return (index: number, value: string) => {
    web.receive(Y.encodeStateAsUpdate(w.server.doc(pageId), Y.encodeStateVector(web.doc)));
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(() => textAt(index).insert(textAt(index).length, value));
    w.server.web(pageId, Y.encodeStateAsUpdate(web.doc, before));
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

const online = (d: Launch, value: boolean) => {
  d.setOnline(() => value);
  d.sendContext.online = () => d.alive() && value;
};

/** The iPad's unsent join of Beta into Alpha, made offline, and a browser that typed " wone" into Beta since. */
async function joined(strict: boolean) {
  const w = await world(cleanup, undefined, { strict });
  seed(w, ["Alpha line", "Beta line", "Gamma line"]);
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  const type = browser(w);
  online(d, false);
  expect(a.edit({ type: "joinBackward", at: { block: a.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("applied");
  await d.settle();
  type(1, " wone");
  return { w, d, a, type };
}

/** The person's " own" typed into Beta offline, and a browser that joined Beta into Alpha since: the repair follows it. */
async function typedAndJoined(strict: boolean) {
  const w = await world(cleanup, undefined, { strict });
  seed(w, ["Alpha line", "Beta line", "Gamma line"]);
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  online(d, false);
  expect(a.type(" own", 1).status).toBe("applied");
  await d.settle();
  const web = author(2);
  cleanup.push(async () => web.destroy());
  web.receive(Y.encodeStateAsUpdate(w.server.doc("p")));
  const before = Y.encodeStateVector(web.doc);
  const textAt = (index: number) => (web.doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement).get(0) as Y.XmlText;
  web.doc.transact(() => {
    textAt(0).insert("Alpha line".length, "Beta line");
    web.doc.getXmlFragment(DOCUMENT_FIELD).delete(1, 1);
  });
  w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  return { w, d, a };
}

/** Fails the next `count` writes of the replica once the journal is handed a repair, and calls `then` in that turn. */
function failRepair(d: Launch, count: number, then: () => void = () => undefined) {
  const { journal } = d.drafts;
  const queue = journal.queue.bind(journal);
  const queueRead = journal.queueRead.bind(journal);
  const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
  const write = replica.write.bind(replica);
  const seen = { armed: false, failed: 0 };
  let left = 0;
  const arm = () => {
    if (seen.armed) return;
    seen.armed = true;
    left = count;
    queueMicrotask(then);
  };
  journal.queue = (...args) => {
    arm();
    return queue(...args);
  };
  journal.queueRead = (...args) => {
    if (args[2].length) arm();
    return queueRead(...args);
  };
  replica.write = (...args: unknown[]) => {
    if (!left) return write(...args);
    left--;
    seen.failed++;
    return Promise.reject(new Error("disk I/O error"));
  };
  return seen;
}

/** Fails the next build's own write, which reads the page. */
function failReload(d: Launch) {
  const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
  const write = replica.write.bind(replica);
  let failed = false;
  replica.write = (...args: unknown[]) => {
    if (failed || !String(args[0]).includes("readSession")) return write(...args);
    failed = true;
    return Promise.reject(new Error("disk I/O error"));
  };
}

/** Sends and polls until all is quiet. */
async function rounds(w: World, d: Launch, times = 4) {
  for (let i = 0; i < times; i++) {
    d.drafts.sender.resume();
    await d.send();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  }
}

const onServer = (w: World) => paragraphs(w.server.doc("p")).join("|");

/** Every word of the page and the browser is on the server's page once, and the iPad has nothing left to send. */
async function kept(w: World, d: Launch, shown: { text(): string[] }, words: readonly string[]) {
  const page = onServer(w);
  expect({
    page,
    twiceOrLost: words.filter((word) => count(page, word) !== 1),
    shown: shown.text().join("|"),
    rows: (await d.rows()).length,
    recovered: await d.recovered(),
  }).toEqual({
    page,
    twiceOrLost: [],
    shown: page,
    rows: 0,
    recovered: undefined,
  });
}

for (const strict of [false, true]) {
  describe(`one failed write of a read's group${strict ? " (strict)" : ""}`, { timeout: 30_000 }, () => {
    for (const typing of [false, true])
      for (const pull of [true, false]) {
        const name = `${pull ? "the page's read fails, the sender's read behind it" : "the sender's read fails"}${typing ? ", the person typing beside the browser's text" : ""}`;
        it(`${name}: every word is on the page or in the recovery text once`, () => run({ strict, pull, typing, failing: "read" }));
      }

    it("the typing's own write fails behind the sender's read: the browser's words are on the page once", () =>
      run({ strict, pull: false, typing: true, failing: "typing" }));
  });

  describe(`a repair that is not stored${strict ? " (strict)" : ""}`, { timeout: 30_000 }, () => {
    for (const ends of ["Retry", "the page closes", "the app is killed"] as const)
      it(`its write fails twice with typing behind it: the page is failed and nothing of it is sent, until ${ends}; then the browser's words are kept`, async () => {
        const { w, d, a } = await joined(strict);
        const seen = failRepair(d, 2, () => void a.type(" own", 1));
        online(d, true);
        d.sendContext.online = () => false;
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
        expect(seen).toEqual({ armed: true, failed: 2 });
        expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "failed" });
        d.sendContext.online = () => d.alive();
        await rounds(w, d);
        // The join waits: sent alone, it takes " wone" from everyone.
        expect(onServer(w)).toBe("Alpha line|Beta line wone|Gamma line");
        // Not even prepared: marked dispatched, it would count as a row the server may hold.
        expect((await d.rows()).map(({ dispatched }) => dispatched)).toEqual([false]);
        if (ends === "Retry") {
          d.sessions.session("p")!.retry();
          await d.settle();
          await rounds(w, d);
          return kept(w, d, a, ["Alpha", "Beta line", "Gamma", "wone"]);
        }
        if (ends === "the page closes") a.close();
        else d.kill();
        const next = d.alive() ? d : await w.launch();
        await rounds(w, next);
        const b = next.open();
        await next.settle();
        await kept(w, next, b, ["Alpha", "Beta line", "Gamma", "wone"]);
      });

    it("its write fails twice and the next read of the server fails too: nothing of the page is sent until a read is stored", async () => {
      const { w, d, a } = await joined(strict);
      failRepair(d, 2, () => d.setOnline(() => false));
      online(d, true);
      d.sendContext.online = () => false;
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
      const wire = d.sendContext.wire as unknown as { snapshot: (...args: unknown[]) => Promise<unknown> };
      const { snapshot } = wire;
      let reads = 0;
      wire.snapshot = async () => {
        reads++;
        throw new ConnectionError("server_error");
      };
      d.sendContext.online = () => true;
      for (let i = 0; i < 3; i++) {
        d.drafts.sender.resume();
        await d.send();
      }
      expect(reads).toBeGreaterThan(1);
      expect(onServer(w)).toBe("Alpha line|Beta line wone|Gamma line");
      wire.snapshot = snapshot;
      online(d, true);
      await rounds(w, d);
      await kept(w, d, a, ["Alpha", "Beta line", "Gamma", "wone"]);
    });

    it("the page's own read calls for it while a request with the join is about to leave, and its write fails twice: the request does not leave", async () => {
      const { w, d, a, type } = await joined(strict);
      const wire = d.sendContext.wire as unknown as { send: (...args: unknown[]) => Promise<unknown> };
      const send = wire.send.bind(wire);
      const pages: string[] = [];
      let seen: { armed: boolean; failed: number } | undefined;
      wire.send = async (...args: unknown[]) => {
        if (seen) return send(...args);
        type(1, " wtwo");
        // Offline once it failed: the page has no other read before the request.
        seen = failRepair(d, 2, () => d.setOnline(() => false));
        await w.time.advance(PROBE_INTERVAL);
        pages.push(onServer(w));
        return send(...args).finally(() => pages.push(onServer(w)));
      };
      online(d, true);
      await d.send();
      expect(seen).toEqual({ armed: true, failed: 2 });
      expect(pages.slice(0, 2)).toEqual(Array(2).fill("Alpha line|Beta line wone wtwo|Gamma line"));
      online(d, true);
      await rounds(w, d);
      await kept(w, d, a, ["Alpha", "Beta line", "Gamma", "wone", "wtwo"]);
    });

    it("a body stored under the open page calls for it, and their write fails once: it is written again", async () => {
      const { w, d, a } = await joined(strict);
      const seen = breakBodyWrite(d, { at: "commit" });
      expect(await d.download()).toBe(true);
      await d.settle();
      expect(seen).toMatchObject({ broken: 1, applied: true });
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
      online(d, true);
      await rounds(w, d);
      await kept(w, d, a, ["Alpha", "Beta line", "Gamma", "wone"]);
    });

    it("the page's own read calls for it between the last check of a request and the request, and its write fails twice: the request does not leave", async () => {
      const { w, d, a, type } = await joined(strict);
      const replica = d.replica as unknown as { prepareDispatch: (...args: unknown[]) => Promise<unknown> };
      const prepare = replica.prepareDispatch.bind(replica);
      let seen: { armed: boolean; failed: number } | undefined;
      let page = "";
      replica.prepareDispatch = async (...args: unknown[]) => {
        const guard = await prepare(...args);
        if (seen) return guard;
        type(1, " wtwo");
        seen = failRepair(d, 2, () => d.setOnline(() => false));
        await w.time.advance(PROBE_INTERVAL);
        return (start: () => Promise<unknown>) => (guard as (start: () => Promise<unknown>) => Promise<unknown>)(start).finally(() => (page = onServer(w)));
      };
      online(d, true);
      await d.send();
      expect(seen).toEqual({ armed: true, failed: 2 });
      expect(page).toBe("Alpha line|Beta line wone wtwo|Gamma line");
      online(d, true);
      await rounds(w, d);
      await kept(w, d, a, ["Alpha", "Beta line", "Gamma", "wone", "wtwo"]);
    });

    for (const reload of [false, true])
      it(`a body stored under the open page calls for it, and their write fails twice${reload ? ", as does the reload's" : ""}: the page is as before the body, the join waits for a read, and the browser's words are kept`, async () => {
        const { w, d, a } = await joined(strict);
        const seen = breakBodyWrite(d, { at: "commit", times: 2 });
        if (reload) failReload(d);
        expect(await d.download()).toBe(false);
        await d.settle();
        expect(seen).toMatchObject({ broken: 2, applied: true });
        expect(d.sessions.session("p")?.state).toEqual(reload ? { status: "ended" } : { status: "open", readOnly: null });
        if (reload) d.sessions.session("p")!.retry();
        await d.settle();
        expect(a.text()).toEqual(["Alpha lineBeta line", "Gamma line"]);
        w.fault.senderSnapshot = () => new ConnectionError("offline");
        d.sendContext.online = () => true;
        await d.send();
        expect(onServer(w)).toBe("Alpha line|Beta line wone|Gamma line");
        w.fault.senderSnapshot = undefined;
        online(d, true);
        await rounds(w, d);
        await kept(w, d, a, ["Alpha", "Beta line", "Gamma", "wone"]);
      });

    it("a body stored under the open page calls for it, and their write fails twice with typing behind it: the page is failed, and the join waits for Retry", async () => {
      const { w, d, a } = await joined(strict);
      const seen = breakBodyWrite(d, { at: "commit", times: 2, applied: () => expect(a.type(" two", 1).status).toBe("applied") });
      expect(await d.download()).toBe(false);
      await d.settle();
      expect(seen).toMatchObject({ broken: 2, applied: true });
      online(d, true);
      await rounds(w, d);
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "failed" });
      expect(onServer(w)).toBe("Alpha line|Beta line wone|Gamma line");
      d.sessions.session("p")!.retry();
      await d.settle();
      await rounds(w, d);
      await kept(w, d, a, ["Alpha", "Beta line", "Gamma", "wone"]);
    });

    it("a body stored under the open page calls for it, and it is stored: a failed write of typing after it holds nothing back", async () => {
      const { w, d, a } = await joined(strict);
      await d.download();
      await d.settle();
      expect(a.text()).toEqual(["Alpha lineBeta line wone", "Gamma line"]);
      const seen = failRepair(d, 1);
      a.type(" two", 1);
      await d.settle();
      expect(seen.failed).toBe(1);
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "failed" });
      d.sendContext.online = () => true;
      await d.send();
      expect(onServer(w)).toBe("Alpha lineBeta line wone|Gamma line");
      expect(await d.rows()).toEqual([]);
    });

    it("lost for a body, with typing alone unsent: a read ends the wait, though a strict send needs none and the server has nothing new", async () => {
      const { w, d } = await typedAndJoined(strict);
      const seen = breakBodyWrite(d, { at: "commit", times: 2 });
      expect(await d.download()).toBe(false);
      await d.settle();
      expect(seen).toMatchObject({ broken: 2, applied: true });
      d.sendContext.online = () => true;
      for (let i = 0; i < 3; i++) {
        d.drafts.sender.resume();
        await d.send();
        await d.settle();
      }
      expect(await d.rows()).toEqual([]);
      expect(count(onServer(w), "own") + count((await d.recovered()) ?? "", "own")).toBe(1);
    });

    it("the page is closed, the browser types as the join is sent, and the write of what the next read calls for fails: the join waits", async () => {
      const { w, d, a, type } = await joined(strict);
      a.close();
      await d.settle();
      const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
      const write = replica.write.bind(replica);
      let sends = 0;
      let failed = 0;
      let left = 0;
      w.fault.send = () => {
        if (++sends > 1) return undefined;
        // The request is lost, or refused by a strict server for the words it would hide.
        type(1, " wtwo");
        left = 1;
        return strict ? undefined : new ConnectionError("offline");
      };
      replica.write = (...args: unknown[]) => {
        // The write that stores the read and its repair, the only one with a remote row.
        if (!left || !String(args[0]).includes('origin: "remote"')) return write(...args);
        left--;
        failed++;
        return Promise.reject(new Error("disk I/O error"));
      };
      online(d, true);
      await rounds(w, d);
      expect(failed).toBe(1);
      const b = d.open();
      await d.settle();
      await rounds(w, d);
      await kept(w, d, b, ["Alpha", "Beta line", "Gamma", "wone", "wtwo"]);
    });

    for (const how of ["closes", "is built again"] as const)
      it(`the page ${how} while the answer to the sender's read is on its way: the next attempt makes it, and the browser's words are kept`, async () => {
        const { w, d, a } = await joined(strict);
        const wire = d.sendContext.wire as unknown as { snapshot: (...args: unknown[]) => Promise<unknown> };
        const snapshot = wire.snapshot;
        let first = true;
        wire.snapshot = async (...args: unknown[]) => {
          const reply = await snapshot(...args);
          if (first && how === "closes") a.close();
          else if (first) {
            const session = d.sessions.session("p") as unknown as { epoch: number; rebuild(epoch: number): void };
            session.rebuild(session.epoch);
          }
          first = false;
          return reply;
        };
        d.sendContext.online = () => true;
        await rounds(w, d);
        expect(first).toBe(false);
        online(d, true);
        await rounds(w, d);
        const shown = how === "closes" ? d.open() : a;
        await d.settle();
        await kept(w, d, shown, ["Alpha", "Beta line", "Gamma", "wone"]);
      });

    if (strict)
      it("still being written, it holds the send back without a read of the sender's own, and goes with it", async () => {
        const { w, d, a } = await typedAndJoined(strict);
        const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
        const write = replica.write.bind(replica);
        const { journal } = d.drafts;
        const queueRead = journal.queueRead.bind(journal);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let held = 0;
        journal.queueRead = (...args) => {
          replica.write = (...task: unknown[]) => {
            replica.write = write;
            held++;
            return gate.then(() => write(...task));
          };
          return queueRead(...args);
        };
        let reads = 0;
        w.fault.senderSnapshot = () => void reads++;
        d.setOnline(() => true);
        const reading = w.time.advance(PROBE_INTERVAL);
        await turns();
        expect(held).toBe(1);
        d.sendContext.online = () => true;
        const sending = d.drafts.sender.flush(d.sendContext);
        await turns();
        expect(onServer(w)).toBe("Alpha lineBeta line|Gamma line");
        release();
        await reading;
        await sending;
        expect(reads).toBe(0);
        expect(onServer(w)).toBe("Alpha lineBeta line own|Gamma line");
        await rounds(w, d);
        await kept(w, d, a, ["Alpha", "Beta line", "own", "Gamma"]);
      });
  });
}

describe("the sender while a repair is not stored", { timeout: 30_000 }, () => {
  it("two pages in a row whose repair is not stored do not end the pass: the page after them is sent", async () => {
    const w = await world(
      cleanup,
      ["p", "q", "r"].map((id) => page(id)),
    );
    for (const id of ["p", "q", "r"]) seed(w, ["Alpha line", "Beta line", "Gamma line"], id);
    const d = await w.launch();
    online(d, false);
    for (const id of ["p", "q", "r"]) await d.download(id);
    const panes = ["p", "q", "r"].map((id) => d.open(id));
    await d.settle();
    for (const [i, id] of (["p", "q"] as const).entries()) {
      expect(panes[i]!.edit({ type: "joinBackward", at: { block: panes[i]!.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("applied");
      await d.settle();
      browser(w, id)(1, " wone");
    }
    expect(panes[2]!.type(" own", 2).status).toBe("applied");
    await d.settle();
    for (const id of ["p", "q"]) {
      const seen = breakBodyWrite(d, { at: "commit", times: 2, applied: () => void panes[id === "p" ? 0 : 1]!.type(" two", 1) });
      expect(await d.download(id)).toBe(false);
      await d.settle();
      expect(seen).toMatchObject({ broken: 2, applied: true });
      expect(d.sessions.session(id)?.state).toEqual({ status: "open", readOnly: "failed" });
    }
    d.sendContext.online = () => true;
    await d.send();
    const lines = (id: string) => paragraphs(w.server.doc(id));
    expect([lines("p"), lines("q"), lines("r")]).toEqual([
      ["Alpha line", "Beta line wone", "Gamma line"],
      ["Alpha line", "Beta line wone", "Gamma line"],
      ["Alpha line", "Beta line", "Gamma line own"],
    ]);
  });

  it("a failed write of typing alone holds nothing back: what the page stored before it is sent", async () => {
    const w = await world(cleanup);
    seed(w, ["Alpha line", "Beta line", "Gamma line"]);
    const d = await w.launch();
    await d.download();
    const a = d.open();
    await d.settle();
    d.sendContext.online = () => false;
    expect(a.type(" one", 1).status).toBe("applied");
    await d.settle();
    const seen = failRepair(d, 1);
    a.type(" two", 1);
    await d.settle();
    expect(seen.failed).toBe(1);
    expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "failed" });
    d.sendContext.online = () => true;
    await d.send();
    expect(onServer(w)).toBe("Alpha line|Beta line one|Gamma line");
    expect(await d.rows()).toEqual([]);
  });

  it("the read after a strict refusal fails: the rows are not sent again before it", async () => {
    const { w, d, a, type } = await joined(true);
    const events: string[] = [];
    let refused = false;
    w.fault.send = () => {
      // The browser types as the join leaves, so the strict server refuses it.
      if (!events.includes("send")) type(1, " wtwo");
      events.push("send");
      return undefined;
    };
    w.fault.senderSnapshot = () => {
      events.push("read");
      if (refused || !events.includes("send")) return undefined;
      refused = true;
      return new ConnectionError("offline");
    };
    d.sendContext.online = () => true;
    await d.send();
    for (let i = 0; i < 3; i++) {
      d.drafts.sender.resume();
      await d.send();
      await d.settle();
    }
    expect({ refused, events: events.slice(events.indexOf("send"), events.indexOf("send") + 3) }).toEqual({ refused: true, events: ["send", "read", "read"] });
    w.fault.send = undefined;
    w.fault.senderSnapshot = undefined;
    online(d, true);
    await rounds(w, d);
    await kept(w, d, a, ["Alpha", "Beta line", "Gamma", "wone", "wtwo"]);
  });

  it("a server that says to wait, asked for the read that would make it again, is not asked again before then", async () => {
    const { w, d, a } = await joined(false);
    failRepair(d, 2, () => d.setOnline(() => false));
    online(d, true);
    d.sendContext.online = () => false;
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    const asked: number[] = [];
    w.fault.senderSnapshot = () => {
      asked.push(w.time.now());
      return asked.length === 1 ? new ConnectionError("throttled", { status: 429, retryAfterMs: 90_000 }) : undefined;
    };
    d.sendContext.online = () => true;
    await d.send();
    for (let i = 0; i < 5; i++) {
      await w.time.advance(30_000);
      await d.settle();
    }
    expect(asked.length).toBeGreaterThan(1);
    expect(asked[1]! - asked[0]!).toBeGreaterThanOrEqual(90_000);
    online(d, true);
    await rounds(w, d);
    await kept(w, d, a, ["Alpha", "Beta line", "Gamma", "wone"]);
  });
});
