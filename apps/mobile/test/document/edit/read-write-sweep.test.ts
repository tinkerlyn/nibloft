import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, paragraphs, world, type Launch, type World } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * Every write of the way a read and its repair take to the server, failed or cut off by a kill (the edit README,
 * "Storing a read", step 5). The iPad has an unsent join of "Beta line" into "Alpha line"; a browser types into Beta. The
 * writes are counted from the moment the browser has typed: the page's read and the repair it calls for, the sender's
 * read, the typing beside the browser's text, the send. For each of them the write fails, once, twice or three times in a
 * row, or the app is killed just before or just after it. The browser's words end on the page once, whatever happens. The
 * typing ends on the page or in the recovery text once, unless its own write failed too: then the page says so
 * (`failed`, or `ended` when it cannot be opened again either), and it is there once or nowhere, as after any failed
 * write of typing.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const count = (value: string, piece: string) => value.split(piece).length - 1;
const FOREIGN = ["Alpha line", "Beta line", "Gamma line", "wone", "wtwo", "wthree"];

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
  return (index: number, value: string) => {
    web.receive(Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(web.doc)));
    const before = Y.encodeStateVector(web.doc);
    const text = (web.doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement).get(0) as Y.XmlText;
    web.doc.transact(() => text.insert(text.length, value));
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
}

type Way = { strict: boolean; closed: boolean; typing: boolean };
type Fault = { at: number; fails: number } | { at: number; kill: "before" | "after" };

/** Counts the replica's writes from now on, and fails or cuts off the one the fault names. */
function meddle(d: Launch, fault: Fault | undefined) {
  const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
  const write = replica.write.bind(replica);
  const seen = { writes: 0, failed: 0 };
  replica.write = (...args: unknown[]) => {
    const mine = ++seen.writes;
    if (!fault) return write(...args);
    if ("fails" in fault) {
      if (mine < fault.at || mine >= fault.at + fault.fails) return write(...args);
      seen.failed++;
      return Promise.reject(new Error("disk I/O error"));
    }
    if (mine === fault.at && fault.kill === "before") d.kill();
    const result = write(...args);
    if (mine === fault.at && fault.kill === "after") void result.then(d.kill, d.kill);
    return result;
  };
  return seen;
}

async function run({ strict, closed, typing }: Way, fault?: Fault) {
  const w = await world(cleanup, undefined, { strict });
  seed(w, ["Alpha line", "Beta line", "Gamma line"]);
  let d = await w.launch();
  await d.download();
  let a = d.open();
  await d.settle();
  const type = browser(w);
  d.sendContext.online = () => false;
  expect(a.edit({ type: "joinBackward", at: { block: a.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("applied");
  await d.settle();
  if (closed) {
    a.close();
    await d.settle();
  }
  type(1, " wone");
  const seen = meddle(d, fault);
  let failed = false;
  let typed = false;
  const failure = () => {
    const state = closed ? undefined : d.sessions.session("p")?.state;
    // `ended`: the reload after the failed write could not write either.
    if (state?.status === "ended" || (state?.status === "open" && state.readOnly === "failed")) failed = true;
    return state;
  };
  const quiet = async (work: () => Promise<unknown>) => {
    await work().catch(() => undefined);
  };
  // The page's read, then the sender's, with more of the browser's words before each.
  await quiet(() => w.time.advance(PROBE_INTERVAL));
  await quiet(() => d.settle());
  type(1, " wtwo");
  type(2, " wthree");
  d.sendContext.online = () => d.alive();
  const sending = d.drafts.sender.flush(d.sendContext).catch(() => undefined);
  // Typed while the sender's read is stored: beside the browser's text once it shows.
  for (let i = 0; i < 12; i++) await new Promise((resolve) => setImmediate(resolve));
  if (typing && a.view && !closed && d.alive()) typed = a.type(" qbeside", 1).status === "applied";
  await sending;
  await quiet(() => d.settle());
  const writes = seen.writes;
  const round = async () => {
    d.drafts.sender.resume();
    await quiet(() => d.send());
    await quiet(() => w.time.advance(PROBE_INTERVAL));
    await quiet(() => d.settle());
    failure();
  };
  for (let i = 0; i < 4 && d.alive(); i++) await round();
  const killed = !d.alive();
  // A page that is `failed` waits for Retry; one whose reload could not write is opened again, and its writes can fail too.
  for (let i = 0; i < 3 && !killed && !closed; i++) {
    const state = failure();
    if (state?.status === "open" && state.readOnly !== "failed") break;
    if (state?.status === "open") d.sessions.session("p")!.retry();
    else {
      a.close();
      await d.settle();
      a = d.open();
    }
    await d.settle();
  }
  if (killed) {
    d = await w.launch();
    if (!closed) a = d.open();
    await d.settle();
  }
  for (let i = 0; i < 4; i++) await round();
  if (closed) {
    a = d.open();
    await d.settle();
    await round();
  }
  const page = paragraphs(w.server.doc("p")).join("|");
  const recovered = (await d.recovered()) ?? "";
  const wrong = FOREIGN.filter((word) => count(page, word) !== 1 || count(recovered, word)).map(
    (word) => `${word} x${count(page, word)}+${count(recovered, word)}`,
  );
  const own = count(page, "qbeside") + count(recovered, "qbeside");
  // Typing whose own write failed, or that a kill cut off, was never stored.
  if (own > 1 || (typed && !own && !failed && !killed)) wrong.push(`qbeside x${own}`);
  return { wrong, shows: a.text().join("|") === page, rows: (await d.rows()).length, writes, page, recovered, failed };
}

const label = (fault: Fault) => ("fails" in fault ? `write ${fault.at} fails, ${fault.fails} in a row` : `killed ${fault.kill} write ${fault.at}`);

for (const strict of [false, true])
  for (const closed of [false, true])
    for (const typing of closed ? [false] : [false, true])
      describe(
        `${closed ? "the page closed" : "the page open"}${typing ? ", the person typing" : ""}${strict ? " (strict)" : ""}`,
        { timeout: 120_000 },
        () => {
          const way = { strict, closed, typing };
          let without: ReturnType<typeof run> | undefined;
          const sweep = async (faults: (at: number) => Fault[]) => {
            const whole = await (without ??= run(way));
            expect(whole).toMatchObject({ wrong: [], shows: true, rows: 0, failed: false });
            expect(whole.writes).toBeGreaterThan(2);
            const bad: string[] = [];
            for (let at = 1; at <= whole.writes; at++)
              for (const fault of faults(at)) {
                const end = await run(way, fault);
                if (end.wrong.length || !end.shows || end.rows) bad.push(`${label(fault)}: ${JSON.stringify(end)}`);
                for (const stop of cleanup.splice(0).reverse()) await stop();
              }
            expect(bad).toEqual([]);
          };
          it.each(strict ? [1, 2] : [1, 2, 3])("every write fails in turn, %i in a row: the browser's words stay, once", (fails) =>
            sweep((at) => [{ at, fails }]),
          );
          it.each(["before", "after"] as const)("the app is killed just %s every write in turn: the browser's words stay, once", (kill) =>
            sweep((at) => [{ at, kill }]),
          );
        },
      );
