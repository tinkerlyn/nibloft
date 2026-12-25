import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditingHold } from "../../../src/downloads/queue";
import { DownloadFenced } from "../../../src/downloads/store";
import { ALL, bring, chosen, count, goOn, judge, online, quiet, scenes, start, sweep, turns, type Cleanup, type SceneName } from "./body-scenes";
import { disk, storesBody, storesRow } from "./disk-fault";
import type { TestPane } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * A newer body under an open page with an unsent change, on a disk that fails (the edit README, "A body stored under an
 * open page"): a write of the page's content fails as it commits, or is committed and answers with an error, and in that
 * turn something else happens; the page opens or closes while the body is on its way; the queue refuses the second try.
 * In the end every word is there once, no row is left, and the page shows what the server holds and takes edits. By
 * default a sample of each sweep; the switches in `body-scenes.ts` run more.
 */
const cleanup: Cleanup = [];
afterEach(async () => {
  disk.rule = undefined;
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
vi.setConfig({ testTimeout: ALL ? 3_600_000 : 120_000 });
const modes = [false, true];

const BREAKS = ["fail", "lost", "the app dies before", "the app dies after"] as const;
const MEANWHILE = ["nothing", "types", "closes", "another body", "signs in"] as const;
const THEN = ["open", "closed", "closed, opened", "ended, opened", "ended, closed"] as const;
type Broken = {
  scene: SceneName;
  strict: boolean;
  /** The sender is at work too. */
  sending: boolean;
  breaks: (typeof BREAKS)[number];
  /** The first write that breaks, and how many in a row. */
  from: number;
  times: number;
  meanwhile: (typeof MEANWHILE)[number];
  then: (typeof THEN)[number];
};

async function broken({ scene, strict, sending, breaks, from, times, meanwhile, then }: Broken) {
  const { w, d: first, a: pane, web, own, others } = await start(cleanup, scene, strict);
  let d = first;
  let a = pane;
  const dies = breaks.startsWith("the app dies");
  const seen = { writes: 0, broken: 0, happened: false };
  const work: Promise<unknown>[] = [];
  let late: string | undefined;
  const happen = () => {
    if (seen.happened || !d.alive()) return;
    seen.happened = true;
    if (meanwhile === "types" && a.view?.blocks.length) late = a.insert(0, 0, "late1 ").status;
    if (meanwhile === "closes") a.close();
    if (meanwhile === "another body") {
      web.type(0, " web2");
      others.push("web2");
      work.push(quiet(bring(w, d)));
    }
    if (meanwhile === "signs in") work.push(quiet(d.publish({ session: "session-2" })));
  };
  disk.rule = (write, at) => {
    if (at !== "commit" || !(storesBody(write) || storesRow(write)) || !d.alive()) return undefined;
    if (++seen.writes < from || seen.broken >= times) return undefined;
    seen.broken++;
    const dying = d;
    queueMicrotask(dies ? () => dying.kill() : happen);
    return breaks === "fail" || breaks === "the app dies before" ? "fail" : "lost";
  };
  if (sending) d.sendContext.online = () => d.alive();
  await quiet(bring(w, d));
  await quiet(d.settle());
  if (sending) await quiet(d.send());
  await quiet(d.settle());
  await Promise.all(work);
  await quiet(d.settle());
  if (d.alive()) disk.rule = undefined;
  if (then.startsWith("closed")) a.close();
  if (!d.alive() || then.startsWith("ended")) {
    d.kill();
    disk.rule = undefined;
    d = await w.launch({ realQueue: true });
    d.sendContext.online = () => d.alive();
    if (then === "open" || then.endsWith("opened")) a = d.open();
  } else if (then === "closed, opened") a = d.open();
  await quiet(d.settle());
  await goOn(w, d, 3);
  if (!d.sessions.session("p") || d.sessions.session("p")!.state.status === "ended") {
    if (d.sessions.session("p")) a.close();
    a = d.open();
    await quiet(d.settle());
  }
  await goOn(w, d, 3);
  const end = await judge(w, d, own, others, a);
  // Typing behind a write that failed may be gone: the page said so. It is never there twice.
  const again = late === "applied" && count(end.page, "late1") + count(end.recovered, "late1") > 1;
  return { ...end, wrong: again ? [...end.wrong, "twice late1"] : end.wrong, writes: seen.writes, broken: seen.broken };
}

/** A sign-in between the body's two tries: a recorded fault with a working disk too (`body-disk.signin.test.ts`). */
const signsIn = ({ meanwhile }: Broken) => meanwhile === "signs in";

describe.each(scenes)("%s: the write that stores the page's content breaks", (scene) => {
  it("every word is there once, whatever happens then", async () => {
    const cases = modes.flatMap((strict) =>
      modes.flatMap((sending) =>
        BREAKS.flatMap((breaks) => {
          const dies = breaks.startsWith("the app dies");
          return [1, 2, 3].flatMap((from) =>
            (dies ? [1] : [1, 2, 3]).flatMap((times) =>
              (dies ? (["nothing"] as const) : MEANWHILE).flatMap((meanwhile) =>
                THEN.map((then): Broken => ({ scene, strict, sending, breaks, from, times, meanwhile, then })),
              ),
            ),
          );
        }),
      ),
    );
    const some = chosen(ALL ? cases : cases.filter((one) => !signsIn(one)), 6);
    expect(await sweep(cleanup, some, broken)).toEqual([]);
  });
});

type Meeting = { scene: SceneName; strict: boolean; what: "opens" | "closes" | "closes and opens" | "asks again"; after: number; fails: number };

/** The page opens or closes, or its person presses Retry, `after` turns after the queue began to bring the body. */
async function meeting({ scene, strict, what, after, fails }: Meeting) {
  const { w, d, a: pane, own, others } = await start(cleanup, scene, strict);
  let a: TestPane | undefined = pane;
  // A reader keeps the page selected once the editor is closed.
  const close = d.queue!.viewPage("p");
  if (what === "opens") {
    a.close();
    a = undefined;
    await d.settle();
  }
  let left = fails;
  disk.rule = (write, at) => (at === "commit" && (storesBody(write) || storesRow(write)) && left ? (left--, "fail") : undefined);
  const brought = quiet(bring(w, d));
  await turns(after);
  if (what === "opens") a = d.open();
  else if (what === "asks again") d.sessions.session("p")?.retry();
  else {
    a!.close();
    a = what === "closes and opens" ? d.open() : undefined;
  }
  await turns(3);
  const typed = a?.view?.blocks.length ? a.insert(0, 0, "late1 ").status : undefined;
  await brought;
  await quiet(d.settle());
  disk.rule = undefined;
  const state = d.sessions.session("p")?.state;
  // Typing whose own write failed was never stored, and the page says so.
  if (typed === "applied" && !(state?.status === "open" && state.readOnly === "failed")) own.push("late1");
  online(w, d);
  a ??= d.open();
  await goOn(w, d);
  close();
  return judge(w, d, own, others, a);
}

describe("the page opens, closes or asks again while the queue brings the body", () => {
  it.each(modes)("every word is there once (strict: %s)", async (strict) => {
    const cases = [0, 1, 2, 3, 4, 6, 8, 10, 12, 14, 16, 18, 20, 24, 28, 32, 40, 50, 60, 80].flatMap((after) =>
      scenes.flatMap((scene) =>
        (["opens", "closes", "closes and opens", "asks again"] as const).flatMap((what) =>
          [0, 1, 2].map((fails): Meeting => ({ scene, strict, what, after, fails })),
        ),
      ),
    );
    expect(await sweep(cleanup, chosen(cases, 12), meeting)).toEqual([]);
  });
});

type Refused = { scene: SceneName; strict: boolean; how: "throws" | "answers no"; line: number; then: "open" | "closed, opened" | "ended, opened" };

/**
 * The first try fails once the page has applied the body, the person types in the `line`th line at once, and the queue
 * refuses the second try, as when the catalog or the choice of downloads changed. It stores the body on its next.
 */
async function refused({ scene, strict, how, line, then }: Refused) {
  const { w, d: first, a: pane, own, others } = await start(cleanup, scene, strict);
  let d = first;
  let a = pane;
  const queue = d.queue as unknown as { session: (pageId: string) => EditingHold | undefined };
  const session = queue.session.bind(queue);
  let tries = 0;
  queue.session = (pageId) => {
    const hold = session(pageId);
    return (
      hold && {
        applies: hold.applies,
        store: (body, write) =>
          hold.store(body, function* (tx) {
            if (++tries !== 2) return yield* write(tx);
            if (how === "throws") throw new DownloadFenced();
            return false;
          }),
      }
    );
  };
  let typed: string | undefined;
  disk.rule = (write, at) => {
    if (at !== "commit" || !storesBody(write) || tries !== 1) return undefined;
    queueMicrotask(() => (typed = a.insert(Math.min(line, a.view!.blocks.length - 1), 0, "late1 ").status));
    return "fail";
  };
  await quiet(bring(w, d));
  await quiet(d.settle());
  disk.rule = undefined;
  own.push("late1");
  if (then === "closed, opened") a.close();
  if (then === "ended, opened") {
    d.kill();
    d = await w.launch({ realQueue: true });
  }
  await quiet(d.settle());
  online(w, d);
  if (then !== "open") a = d.open();
  await goOn(w, d);
  const end = await judge(w, d, own, others, a);
  return typed === "applied" && tries > 1 ? end : { ...end, wrong: [`typed: ${typed}, tries: ${tries}`, ...end.wrong] };
}

describe("the queue refuses the second try, with typing on the body the page had applied", () => {
  it.each(modes)("every word is there once, and the page takes edits again (strict: %s)", async (strict) => {
    const cases = scenes.flatMap((scene) =>
      (["throws", "answers no"] as const).flatMap((how) =>
        [0, 1, 9].flatMap((line) => (["open", "closed, opened", "ended, opened"] as const).map((then): Refused => ({ scene, strict, how, line, then }))),
      ),
    );
    expect(await sweep(cleanup, chosen(cases, 8), refused)).toEqual([]);
  });
});
