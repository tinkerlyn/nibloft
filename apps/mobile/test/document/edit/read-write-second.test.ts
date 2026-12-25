import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import type { Task, WriteTransaction } from "../../../src/storage";
import { author, paragraphs, world, type World } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * A second event while a repair is not stored (the edit README, "Storing a read", step 5). The iPad has an unsent join of
 * "Beta line" into "Alpha line". A browser types into Beta, or makes the same join; the page's own read or a body stored
 * under the open page calls for a repair, and the write of both fails, once or twice in a row. From the first failed write until
 * the repair is stored the page's rows wait, and at one point of that wait something else happens (`EVENTS`): the refusal
 * of a request that left before, a further change by the browser, with or without a body that brings it, an edit, the
 * page closed, Retry, a kill, another sign-in, another failed write. The points are the start and the end of every write,
 * every read of the replica and every request of the sender's. In the end the browser's words are on the page once, the
 * person's typing is on the page or in the recovery text once, no row is left, and the page takes edits.
 *
 * `read-write-sweep.test.ts` has one event only, and missed what needs two: a page that stayed read-only after a refusal,
 * and a line shown twice after a newer body. By default every event at the first point and in the middle of two of the
 * eight ways the wait starts; `NIBLOFT_SECOND_EVENT=1` runs every point of all eight (2,764 runs),
 * and `NIBLOFT_SECOND_EVENT_OUT` names a file that takes one line of JSON per run, to compare two versions.
 */
const ALL = process.env.NIBLOFT_SECOND_EVENT === "1";
const OUT = process.env.NIBLOFT_SECOND_EVENT_OUT;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const count = (value: string, piece: string) => value.split(piece).length - 1;

/** What calls for the repair whose write fails: the page's own read, or a body stored under the open page. */
type Start = { by: "read" | "body"; browser: "types" | "joins"; fails: number };
const ANSWERS = ["locked", "forbidden", "hidden", "offline"] as const;
const EVENTS = [
  ...ANSWERS,
  "the browser types",
  "the browser types, a body",
  "the browser joins",
  "the browser joins, a body",
  "the same body again",
  "the person types",
  "the person joins",
  "closed",
  "closed and opened",
  "Retry",
  "killed",
  "signed in again",
  "a write fails",
] as const;
type Event = (typeof EVENTS)[number];
/** The refusal, or the lost connection, of a request with the join that left before the wait began. */
const isAnswer = (event: Event | undefined): event is (typeof ANSWERS)[number] => ANSWERS.includes(event as never);

function browser(w: World) {
  const web = author(2);
  cleanup.push(async () => web.destroy());
  const lines = () => web.doc.getXmlFragment(DOCUMENT_FIELD);
  const text = (index: number) => (lines().get(index) as Y.XmlElement).get(0) as Y.XmlText;
  const save = (change: () => void) => {
    web.receive(Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(web.doc)));
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(change);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  /** The paragraph that holds "Beta line", wherever it went. */
  const beta = () =>
    lines()
      .toArray()
      .findIndex((_, index) => text(index).toString().includes("Beta line"));
  return {
    type: (value: string) => save(() => text(beta()).insert(text(beta()).length, value)),
    /** Joins the paragraph with "Beta line" into the one before it, unless it was joined already. */
    join: () =>
      save(() => {
        const at = beta();
        if (at < 1) return;
        const value = text(at).toString();
        text(at - 1).insert(text(at - 1).length, value);
        lines().delete(at, 1);
      }),
  };
}

async function run(strict: boolean, start: Start, second?: { event: Event; point: number }) {
  const w = await world(cleanup, undefined, { strict });
  const peer = new Y.Doc();
  writeContent(
    peer.getXmlFragment(DOCUMENT_FIELD),
    ["Alpha line", "Beta line", "Gamma line"].map((line) => content.paragraph(null, line)),
  );
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
  let d = await w.launch();
  await d.download();
  let a = d.open();
  await d.settle();
  const web = browser(w);
  d.setOnline(() => false);
  d.sendContext.online = () => false;
  expect(a.edit({ type: "joinBackward", at: { block: a.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("applied");
  await d.settle();

  const seen = { points: 0, failed: 0, stopped: false, typed: false, fired: false };
  const work: Promise<unknown>[] = [];
  let armed = false;
  let left = 0;
  let next = 0;
  let answer: (() => void) | undefined;
  const type = (value: string) => {
    if (a.view && d.alive()) seen.typed = a.type(value, 1).status === "applied";
  };
  let changed: number | undefined;
  const fire = (event: Event) => {
    seen.fired = true;
    seen.stopped = true;
    if (isAnswer(event)) answer?.();
    else if (event.startsWith("the browser types")) web.type(" wtwo");
    else if (event.startsWith("the browser joins")) web.join();
    else if (event === "the person types") type(" qown");
    else if (event === "the person joins" && a.view && d.alive() && a.view.blocks.length > 1)
      a.edit({ type: "joinBackward", at: { block: a.view.blocks[1]!.ref, offset: 0 } });
    else if (event.startsWith("closed")) a.close();
    else if (event === "Retry") d.sessions.session("p")?.retry();
    else if (event === "killed") d.kill();
    else if (event === "signed in again") work.push(d.publish({ session: "session-2" }));
    else if (event === "a write fails") next = 1;
    // Not in the turn of the write it falls into: nothing in the app starts another call from inside the replica's.
    if (event.endsWith("body") || event === "the same body again") work.push(Promise.resolve().then(() => d.download()));
    if (event === "closed and opened") a = d.open();
    if (event.startsWith("the browser")) changed = Number(w.server.sequence("p"));
  };
  const point = () => {
    if (!seen.failed || seen.stopped) return;
    // The wait is over once the session marks no repair as not stored.
    const unstored = (d.sessions.session("p") as unknown as { unstored?: Set<object> } | undefined)?.unstored;
    if (unstored && !unstored.size) return void (seen.stopped = true);
    seen.points++;
    if (second && !seen.fired && seen.points === second.point) fire(second.event);
  };
  const around = <T>(run: () => Promise<T>): Promise<T> => {
    point();
    const done = run();
    void done.then(point, point);
    return done;
  };
  const replica = d.replica as unknown as Record<"write" | "readSnapshot", (...args: unknown[]) => Promise<unknown>>;
  const write = replica.write.bind(replica);
  const readSnapshot = replica.readSnapshot.bind(replica);
  replica.readSnapshot = (...args) => around(() => readSnapshot(...args));
  replica.write = (...args) => {
    // The journal's own writes: other writes of the page go on beside them.
    const journals = String(args[0]).includes("recoveryLocked");
    // A body's write fails as it commits: the page has applied the body. Before that, the page knows nothing of it.
    if (start.by === "body" && armed && journals && left > 0) {
      const work = args[0] as (tx: WriteTransaction) => Task<unknown>;
      return around(() =>
        write(function* (tx: WriteTransaction) {
          yield* work(tx);
          left--;
          seen.failed++;
          throw new Error("disk I/O error");
        }),
      );
    }
    if ((armed && journals && left > 0) || (seen.failed && next > 0)) {
      if (left > 0) left--;
      else next--;
      seen.failed++;
      return around(() => Promise.reject(new Error("disk I/O error")));
    }
    return around(() => write(...args));
  };
  const { journal } = d.drafts;
  const queueRead = journal.queueRead.bind(journal);
  const queueBody = journal.queueBody.bind(journal);
  let arming = false;
  const arm = () => {
    if (!arming || armed) return;
    armed = true;
    left = start.fails;
  };
  journal.queueRead = (...args) => {
    if (args[2].length) arm();
    return queueRead(...args);
  };
  journal.queueBody = (...args) => {
    if (start.by === "body") arm();
    return queueBody(...args);
  };
  const wire = d.sendContext.wire;
  const send = wire.send.bind(wire);
  const snapshot = wire.snapshot!.bind(wire);
  wire.snapshot = (...args) => around(() => snapshot(...args));
  let first = isAnswer(second?.event);
  const held = new Promise<void>((resolve) => (answer = resolve));
  const event = second?.event;
  wire.send = (...args) => {
    if (!first || !isAnswer(event)) return around(() => send(...args));
    // A request with the join is on its way before the browser changes the page; its answer arrives as the event.
    first = false;
    if (event !== "offline") w.server.access.set("p", event);
    else w.fault.send = () => new ConnectionError("offline", { delivery: "unsent" });
    return send(...args).then(
      () => undefined,
      async (error: unknown) => {
        w.server.access.delete("p");
        w.fault.send = undefined;
        await held;
        throw error;
      },
    );
  };

  const quiet = (job: Promise<unknown>) => job.catch(() => undefined);
  let sending: Promise<unknown> | undefined;
  if (isAnswer(event)) {
    d.sendContext.online = () => d.alive();
    sending = quiet(d.drafts.sender.flush(d.sendContext));
    for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(first).toBe(false);
  }
  if (start.browser === "types") web.type(" wone");
  else web.join();
  arming = true;
  d.setOnline(() => d.alive());
  d.sendContext.online = () => d.alive();
  if (start.by === "body") await quiet(d.download());
  else await quiet(w.time.advance(PROBE_INTERVAL));
  if (!sending) await quiet(d.drafts.sender.flush(d.sendContext));
  for (let i = 0; i < 2; i++) {
    await quiet(w.time.advance(PROBE_INTERVAL));
    await quiet(d.settle());
  }
  seen.stopped = true;
  answer?.();
  await sending;
  await Promise.all(work.map(quiet));
  if (!d.alive()) {
    d = await w.launch();
    a = d.open();
  } else if (event === "closed") a = d.open();
  await quiet(d.settle());
  if (isAnswer(event)) await d.publish();
  let lost = false;
  for (let i = 0; i < 7; i++) {
    const state = d.sessions.session("p")?.state;
    if (state?.status === "open" && state.readOnly === "failed") {
      lost = true;
      d.sessions.session("p")!.retry();
    } else if (state?.status === "ended") {
      lost = true;
      a.close();
      await d.settle();
      a = d.open();
    }
    await quiet(d.settle());
    d.drafts.sender.resume();
    await quiet(d.send());
    await quiet(w.time.advance(PROBE_INTERVAL));
    await quiet(d.settle());
  }
  const page = paragraphs(w.server.doc("p")).join("|");
  const recovered = (await d.recovered()) ?? "";
  // What a browser saves after the last read before a send is not kept beside a join in that send, with a working disk too
  // (the README, "Edits that move text"): a read stands for ten seconds.
  const after = changed === undefined ? undefined : w.sent.find(({ order }) => order > changed!);
  const raced = !!after && !w.reads.some(({ order }) => order >= changed! && order < after.order);
  const words = ["Alpha line", "Beta line", "Gamma line"];
  if (start.browser === "types") words.push("wone");
  if (seen.fired && !raced && event?.startsWith("the browser types")) words.push("wtwo");
  const twice = raced && event?.startsWith("the browser joins");
  const wrong = words
    .filter((word) => !count(page, word) || (count(page, word) > 1 && !twice) || count(recovered, word))
    .map((word) => `${word} x${count(page, word)}+${count(recovered, word)}`);
  const own = count(page, "qown") + count(recovered, "qown");
  if (own > 1 || (seen.typed && !own && !lost)) wrong.push(`qown x${own}`);
  const rows = (await d.rows()).length;
  if (rows) wrong.push(`${rows} rows left`);
  const state = d.sessions.session("p")?.state;
  if (state?.status !== "open" || state.readOnly !== null) wrong.push(`state ${JSON.stringify(state)}`);
  if (a.text().join("|") !== page) wrong.push("shows another page");
  return { wrong, page, recovered, points: seen.points, failed: seen.failed, fired: seen.fired, raced };
}

/**
 * A recorded fault, not one of the wait: a body with the browser's join of the line the person joined too is stored after
 * another sign-in and before the page's rows are placed in it, so nothing repairs it and the line shows twice, with a working
 * disk too (the README, "Not yet supported", "A line joined here and by another device"). Here the sign-in falls between
 * the failed write of that body and its second try, which leaves the body out; the queue then stores it itself.
 */
const recorded = (start: Start, event: Event, point: number) =>
  start.by === "body" && start.browser === "joins" && start.fails === 1 && event === "signed in again" && point <= 2;

const STARTS: Start[] = ALL
  ? (["read", "body"] as const).flatMap((by) => (["types", "joins"] as const).flatMap((browser) => [1, 2].map((fails) => ({ by, browser, fails }))))
  : [
      { by: "read", browser: "types", fails: 2 },
      { by: "body", browser: "joins", fails: 1 },
    ];

for (const strict of [false, true])
  describe.each(STARTS)(
    `a second event while a repair is not stored (strict: ${strict}): a $by, the browser $browser, $fails failed`,
    { timeout: 3_600_000 },
    (start) => {
      /** How many points the wait has without the event; a request on its way keeps the sender's own read out of it. */
      const lengths = new Map<boolean, Promise<number>>();
      it.each(EVENTS)("%s", async (event) => {
        if (!lengths.has(isAnswer(event)))
          lengths.set(
            isAnswer(event),
            run(strict, start, { event, point: Infinity }).then((end) => end.points),
          );
        const points = await lengths.get(isAnswer(event))!;
        expect(points).toBeGreaterThan(2);
        const bad: string[] = [];
        for (const point of ALL ? Array.from({ length: points }, (_, i) => i + 1) : [1, Math.ceil(points / 2)]) {
          const end = await run(strict, start, { event, point });
          if (OUT)
            appendFileSync(
              OUT,
              `${JSON.stringify({ cell: `${strict ? "strict" : "plain"} ${start.by} ${start.browser} ${start.fails} ${event}`, point, ...end })}\n`,
            );
          if (!end.fired) bad.push(`point ${point}: nothing happened`);
          else if (recorded(start, event, point)) expect(end.wrong).toEqual(["Beta line x2+0"]);
          else if (end.wrong.length) bad.push(`point ${point}: ${end.wrong.join(", ")} | ${end.page} | ${end.recovered}`);
          for (const stop of cleanup.splice(0).reverse()) await stop();
        }
        expect(bad).toEqual([]);
      });
    },
  );
