import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { disk, storesBody, storesRow } from "./disk-fault";
import { author, paragraphs, world, type Launch, type TestPane } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * A walk on a disk that fails (the edit README, "Storing a read", step 5), written in the review of the change that
 * holds a page's rows while a repair is not stored; the other walks never fail a write. A page is open, closed and
 * opened again; the iPad types, splits, joins and undoes, a browser types, joins and deletes, and while the page reads,
 * applies bodies and sends, a write of the replica fails: one (`once`), it and the next (`twice`), or every other one
 * (`other`). Every word is on the page or, the person's own, in the recovery text once, no browser's word is in the
 * recovery text, no row is left, and the page shows what the server holds. The person's words whose own write failed were
 * never stored and may be gone. Every draw comes from the seed and the step, never from what the sources did, so one seed
 * takes the same steps on other sources.
 *
 * A write fails in one of two places. At its `start`, `replica.write` is refused before the first statement: the write's
 * own code has not run, so a page has applied nothing of a newer body, and its second try is like a first one. At its
 * `commit`, a write of the page's content (a body or a row) has run in full, the page shows the newer body, and SQLite
 * takes it back: only this reaches what a page does with a body it shows and could not store, and the second try of a body
 * with its repair. In neither: a statement that fails halfway, an app that dies in a write, a second open page, and the real download
 * queue, which the sender asks about before a send to a server without strict updates. The `body-disk` tests and the sweeps of
 * `body-fault.ts` have those.
 *
 * By default a few seeds that go wrong without that change, or with a newer body stored apart from its repair (83060, and
 * those that fail at the commit).
 * The whole walk is opt-in: `NIBLOFT_DISK_SEED_FROM` and `NIBLOFT_DISK_SEEDS` for a range, or `NIBLOFT_DISK_LIST`;
 * `NIBLOFT_DISK_FAULT` (`once`, `twice`, `other`, or `none` for a working disk), `NIBLOFT_DISK_AT` (`start` by default, or
 * `commit`), `NIBLOFT_DISK_STRICT` (`0` or `1`) for one mode, `NIBLOFT_DISK_SHOW=1` for the steps, `NIBLOFT_DISK_OUT` for a
 * file that takes one line of JSON per seed, to compare two versions. A range is not clean: known faults show up in it (the
 * README, "Not yet supported"), so compare it with the same range on the sources before a change.
 */
const env = process.env;
type Fault = "none" | "once" | "twice" | "other";
type At = "start" | "commit";
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  disk.rule = undefined;
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const p = (value: string) => content.paragraph(null, value);
const count = (value: string, piece: string) => value.split(piece).length - 1;
const turns = async (n: number) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};
function random(value: number) {
  let state = Math.imul(value, 2654435761);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const words = (text: string, letter: string) => text.match(new RegExp(`${letter}\\d+z`, "g")) ?? [];

/** The steps of the walk that runs, for an error it throws. */
let steps: string[] = [];

async function walk(n: number, strict: boolean, kind: Fault, at: At) {
  const ids = random(n + 77);
  const w = await world(cleanup, undefined, { strict, clientIds: () => 1000 + Math.floor(ids() * 4_000_000_000) });
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), [p("b1z b2z"), p("b3z b4z"), p("b5z b6z"), p("b7z"), p("b8z b9z")]);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
  const web = author(2);
  cleanup.push(async () => web.destroy());
  const log: string[] = (steps = []);
  let on = false;
  let sends = false;
  const fault = { skip: 0, left: 0, other: false, hit: 0 };
  /** Whether the write at hand fails; `name` for the log. */
  const fails = (name: string) => {
    if (!fault.left || fault.skip-- > 0) return false;
    const hit = !fault.other || fault.left % 2 === 0;
    fault.left--;
    if (hit) {
      fault.hit++;
      log.push(`  a write fails (${name})`);
    }
    return hit;
  };
  if (at === "commit")
    disk.rule = (write, step) =>
      step === "commit" && (storesBody(write) || storesRow(write)) && fails(storesBody(write) ? "a body's" : "a row's") ? "fail" : undefined;
  const start = async () => {
    const d = await w.launch();
    const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
    const write = replica.write.bind(replica);
    if (at === "start")
      replica.write = (...args: unknown[]) =>
        fails(String(args[0]).replace(/\s+/g, " ").slice(0, 60)) ? Promise.reject(new Error("disk I/O error")) : write(...args);
    // Which of the person's words the iPad had stored: noted beside the journal's own promise, which stays the same.
    const { journal } = d.drafts;
    const queue = journal.queue.bind(journal);
    journal.queue = (...args) => {
      const done = queue(...args);
      const typed = words(args[0].typed, "q");
      if (typed.length)
        void done.then(
          () => typed.forEach((token) => stored.add(token)),
          () => undefined,
        );
      return done;
    };
    d.setOnline(() => on);
    d.sendContext.online = () => d.alive() && on && sends;
    return d;
  };
  let d: Launch = await start();
  await d.download();
  let a: TestPane | undefined = d.open();
  await d.settle();
  let made = 0;
  const own = new Set<string>();
  const others = new Set(["b1z", "b2z", "b3z", "b4z", "b5z", "b6z", "b7z", "b8z", "b9z"]);
  const excused = new Set<string>();
  const stored = new Set<string>();
  const failedStates = { failed: 0, ended: 0 };
  const type = (r: () => number) => {
    const token = `q${++made}z`;
    const view = a?.view?.blocks ?? [];
    const spot = r();
    const where = r();
    if (!a || !view.length) return void log.push(`(closed: ${token} not typed)`);
    const at = Math.floor(spot * view.length);
    const text = a.text()[at]!;
    const gaps = [0, text.length, ...[...text].flatMap((c, i) => (c === " " ? [i] : []))];
    const offset = gaps[Math.floor(where * gaps.length)]!;
    const status = a.insert(at, offset, ` ${token}`).status;
    log.push(`types ${token} at ${offset} of "${text}": ${status}`);
    if (status === "applied") own.add(token);
  };
  const edit = (r: () => number) => {
    const op = r();
    if (op < 0.45) return type(r);
    const view = a?.view?.blocks ?? [];
    const spot = r();
    const where = r();
    if (!a || !view.length) return;
    const at = Math.floor(spot * view.length);
    const text = a.text()[at]!;
    if (op < 0.75) {
      if (at) log.push(`joins "${text}" into "${a.text()[at - 1]}": ${a.edit({ type: "joinBackward", at: { block: view[at]!.ref, offset: 0 } }).status}`);
    } else if (op < 0.92) {
      const gaps = [text.length, ...[...text].flatMap((c, i) => (c === " " ? [i] : []))];
      const offset = gaps[Math.floor(where * gaps.length)]!;
      log.push(`splits "${text}" at ${offset}: ${a.edit({ type: "split", at: { block: view[at]!.ref, offset } }).status}`);
    } else {
      const before = words(a.text().join("\n"), "q");
      log.push(`undo: ${a.undo().status}`);
      const after = new Set(words(a.text().join("\n"), "q"));
      for (const token of before) if (!after.has(token)) excused.add(token);
    }
  };
  const browse = (r: () => number) => {
    web.receive(Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(web.doc)));
    const before = Y.encodeStateVector(web.doc);
    const fragment = web.doc.getXmlFragment(DOCUMENT_FIELD);
    const op = r();
    const spot = r();
    const token = `w${++made}z`;
    const text = (i: number) => {
      const block = fragment.get(i) as Y.XmlElement;
      if (!(block.get(0) instanceof Y.XmlText)) block.insert(0, [new Y.XmlText("")]);
      return block.get(0) as Y.XmlText;
    };
    web.doc.transact(() => {
      if (op < 0.5 || fragment.length < 2) {
        const at = Math.floor(spot * fragment.length);
        log.push(`web types ${token} in "${text(at)}"`);
        text(at).insert(text(at).length, ` ${token}`);
        others.add(token);
      } else if (op < 0.85) {
        const at = 1 + Math.floor(spot * (fragment.length - 1));
        log.push(`web joins "${text(at)}" into "${text(at - 1)}"`);
        text(at - 1).insert(text(at - 1).length, ` ${text(at)}`);
        fragment.delete(at, 1);
      } else if (fragment.length > 3) {
        const at = Math.floor(spot * fragment.length);
        const gone = text(at).toString();
        log.push(`web deletes "${gone}"`);
        for (const word of [...words(gone, "q"), ...words(gone, "w"), ...words(gone, "b")]) excused.add(word);
        fragment.delete(at, 1);
      }
    });
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  const mend = async (r: () => number) => {
    const how = r();
    const state = d.sessions.session("p")?.state;
    if (state?.status === "ended") {
      failedStates.ended++;
      a?.close();
      await d.settle();
      a = d.open();
      await d.settle();
    } else if (state?.status === "open" && state.readOnly === "failed") {
      failedStates.failed++;
      if (how < 0.6) d.sessions.session("p")!.retry();
      else if (how < 0.8) {
        a?.close();
        await d.settle();
        a = undefined;
      }
      log.push(`failed: ${how < 0.6 ? "Retry" : how < 0.8 ? "closed" : "left as it is"}`);
      await d.settle();
    }
  };
  for (let step = 0; step < 6; step++) {
    const r = random(n * 1009 + step * 7919 + 13);
    log.push(`-- step ${step}`);
    if (!a && r() < 0.7) {
      a = d.open();
      await d.settle();
      log.push("opened");
    }
    const edits = random(n * 1009 + step * 7919 + 1013);
    for (let i = 1 + Math.floor(r() * 3); i > 0; i--) {
      edit(edits);
      if (r() < 0.5) await d.settle();
    }
    await d.settle();
    const browser = random(n * 1009 + step * 7919 + 2017);
    for (let i = 1 + Math.floor(r() * 2); i > 0; i--) browse(browser);
    on = true;
    sends = r() < 0.6;
    fault.skip = Math.floor(r() * (at === "commit" ? 4 : 6));
    fault.other = kind === "other";
    fault.left = kind === "none" ? 0 : kind === "once" ? 1 : kind === "twice" ? 2 : 24;
    const typing = r() < 0.6;
    const after = Math.floor(r() * 10);
    const refuse = r();
    let refused = false;
    w.fault.send = () => {
      if (refused || refuse > 0.3) return undefined;
      refused = true;
      return refuse < 0.15 ? new ConnectionError("offline", { delivery: "unsent" }) : "lose";
    };
    const work = r();
    log.push(`online${sends ? ", sending" : ""}, ${work < 0.5 ? "polls" : work < 0.75 ? "a body arrives, polls" : "sends first"}`);
    const quiet = (job: Promise<unknown>) => job.catch(() => undefined);
    const running = (async () => {
      if (work >= 0.5 && work < 0.75) await quiet(d.download());
      if (work >= 0.75 && sends) await quiet(d.send());
      await quiet(w.time.advance(PROBE_INTERVAL));
      if (sends) await quiet(d.send());
    })();
    if (typing) {
      await turns(after);
      type(edits);
    }
    await running;
    await quiet(d.settle());
    if (r() < 0.4) browse(browser);
    await quiet(w.time.advance(PROBE_INTERVAL));
    await quiet(d.settle());
    fault.left = 0;
    w.fault.send = undefined;
    const end = r();
    if (end < 0.12) {
      log.push("kill");
      d.kill();
      d = await start();
      a = d.open();
    } else if (end < 0.3 && a) {
      log.push("closed");
      a.close();
      a = undefined;
    }
    await d.settle();
    await mend(random(n * 1009 + step * 7919 + 3001));
    on = r() < 0.3;
    sends = on;
    if (on) await w.time.advance(PROBE_INTERVAL);
    on = sends = false;
    await d.settle();
  }
  on = sends = true;
  if (!a) a = d.open();
  await d.settle();
  for (let i = 0; i < 6; i++) {
    const state = d.sessions.session("p")?.state;
    if (state?.status === "open" && state.readOnly === "failed") d.sessions.session("p")!.retry();
    if (state?.status === "ended") {
      a.close();
      await d.settle();
      a = d.open();
    }
    await d.settle();
    d.drafts.sender.resume();
    await d.send();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  }
  const page = paragraphs(w.server.doc("p")).join("\n");
  const recovered = (await d.recovered()) ?? "";
  const wrong: string[] = [];
  for (const token of others) {
    if (count(page, token) > 1) wrong.push(`twice ${token}`);
    if (!count(page, token) && !excused.has(token)) wrong.push(`lost ${token}`);
    if (count(recovered, token)) wrong.push(`foreign ${token}`);
  }
  for (const token of own) {
    const all = count(page, token) + count(recovered, token);
    if (all > 1) wrong.push(`twice ${token}`);
    if (!all && !excused.has(token)) wrong.push(`lost ${token}`);
  }
  const rows = (await d.rows()).length;
  if (rows) wrong.push(`left ${rows}`);
  if (a.text().join("\n") !== page) wrong.push("shows another page");
  return {
    seed: n,
    strict,
    fault: kind,
    at,
    wrong: wrong.sort(),
    unstored: [...own].filter((token) => !stored.has(token)),
    hit: fault.hit,
    ...failedStates,
    page,
    recovered,
    log,
  };
}

type Result = Awaited<ReturnType<typeof walk>> | { seed: number; strict: boolean; fault: Fault; at: At; wrong: string[]; log: string[] };
/** What is wrong, but for the person's words whose own write failed. */
const kept = (line: Result) => line.wrong.filter((item) => !("unstored" in line && line.unstored.some((token) => item === `lost ${token}`)));

const chosen = env.NIBLOFT_DISK_LIST !== undefined || env.NIBLOFT_DISK_SEEDS !== undefined || env.NIBLOFT_DISK_SEED_FROM !== undefined;
const FROM = Number(env.NIBLOFT_DISK_SEED_FROM ?? 1);
const range = env.NIBLOFT_DISK_LIST
  ? env.NIBLOFT_DISK_LIST.split(",").map(Number)
  : Array.from({ length: Number(env.NIBLOFT_DISK_SEEDS ?? 6) }, (_, i) => FROM + i);
type Runs = { fault: Fault; at: At; seeds: number[] };
const FIXED: Runs[] = [
  { fault: "once", at: "start", seeds: [81015, 81036] },
  { fault: "twice", at: "start", seeds: [82024, 82035] },
  { fault: "other", at: "start", seeds: [83014, 83060, 83100] },
  { fault: "once", at: "commit", seeds: [84027, 84069] },
  { fault: "twice", at: "commit", seeds: [85027, 85056] },
  { fault: "other", at: "commit", seeds: [86005, 86084] },
];
const runs: Runs[] = chosen
  ? [{ fault: (env.NIBLOFT_DISK_FAULT ?? "once") as Fault, at: env.NIBLOFT_DISK_AT === "commit" ? "commit" : "start", seeds: range }]
  : FIXED;

describe("a page on a failing disk", () => {
  describe.each(runs)("writes that fail: $fault, at the $at", ({ fault, at, seeds }) => {
    it.each(env.NIBLOFT_DISK_STRICT === undefined ? [false, true] : [env.NIBLOFT_DISK_STRICT === "1"])(
      `seeds ${chosen ? `${seeds[0]} to ${seeds[seeds.length - 1]}` : seeds.join(", ")} (strict: %s)`,
      async (strict) => {
        const failures: string[] = [];
        for (const seed of seeds) {
          const line: Result = await walk(seed, strict, fault, at).catch((error: Error) => ({
            seed,
            strict,
            fault,
            at,
            wrong: [`error ${error.message}`],
            log: steps,
          }));
          if (env.NIBLOFT_DISK_SHOW === "1") console.log(JSON.stringify(line, null, 1));
          if (env.NIBLOFT_DISK_OUT) appendFileSync(env.NIBLOFT_DISK_OUT, `${JSON.stringify({ ...line, log: undefined })}\n`);
          const wrong = kept(line);
          if (wrong.length) failures.push(`seed ${seed}: ${wrong.join(", ")}`);
          for (const stop of cleanup.splice(0).reverse()) await stop();
        }
        expect(failures).toEqual([]);
      },
      3_600_000,
    );
  });
});
