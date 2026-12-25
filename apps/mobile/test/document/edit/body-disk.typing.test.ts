import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ALL, bring, chosen, count, goOn, judge, online, quiet, start, sweep, turns, type Cleanup, type SceneName } from "./body-scenes";
import { disk, storesBody, storesRow } from "./disk-fault";
import { paragraphs, type TestPane } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * Typing around a newer body that cannot be stored (the edit README, "A body stored under an open page"): typing whose line
 * the body takes away, and what the person types on another page meanwhile, is not lost; what they type on the page itself
 * between the two tries is, and is pinned. The disk fails as the write commits (`disk-fault.ts`). By default the cases that
 * lost typing on a server without strict updates; the switches in `body-scenes.ts` run all of them.
 */
const cleanup: Cleanup = [];
afterEach(async () => {
  disk.rule = undefined;
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
vi.setConfig({ testTimeout: ALL ? 3_600_000 : 120_000 });

type Fails = 0 | 1 | 2 | "the app dies there";
const DIES = ["ended, not opened", "ended and opened"] as const;
const THEN = ["open", "closed", "closed offline", "closed and opened", ...DIES] as const;
type Taken = { scene: SceneName; strict: boolean; fails: Fails; then: (typeof THEN)[number] };

async function taken({ scene, strict, fails, then }: Taken) {
  const { w, d: first, a, own, others } = await start(cleanup, scene, strict);
  let d = first;
  let pane: TestPane | undefined = a;
  let left = fails === "the app dies there" ? 1 : fails;
  disk.rule = (write, at) => {
    if (at !== "commit" || !storesRow(write) || !left) return undefined;
    left--;
    if (fails === "the app dies there") queueMicrotask(() => d.kill());
    return "fail";
  };
  await quiet(bring(w, d));
  await quiet(d.settle());
  disk.rule = undefined;
  if (then.startsWith("ended")) {
    d.kill();
    d = await w.launch({ realQueue: true });
    pane = undefined;
  } else if (then === "closed offline") {
    a.close();
    await d.settle();
  }
  online(w, d);
  if (then === "closed" || then === "closed and opened") a.close();
  if (then.endsWith("opened") && then !== "ended, not opened") pane = d.open();
  else if (then !== "open") pane = undefined;
  await d.settle();
  await goOn(w, d);
  const end = await judge(w, d, own, others, pane);
  return left ? { ...end, wrong: ["the write did not fail", ...end.wrong] } : end;
}

describe.each(["typing, its line joined away", "typing, its line deleted"] as const)("%s, and the write of the body fails", (scene) => {
  it("the typing is there once, on the page or as recovery text, whatever the page does then", async () => {
    const cases = [false, true].flatMap((strict) =>
      ([0, 1, 2, "the app dies there"] as const).flatMap((fails) =>
        (fails === "the app dies there" ? DIES : THEN).map((then): Taken => ({ scene, strict, fails, then })),
      ),
    );
    const some = ALL ? chosen(cases, 0) : cases.filter(({ strict, fails }) => !strict && (fails === 2 || fails === "the app dies there"));
    expect(await sweep(cleanup, some, taken)).toEqual([]);
  });
});

type Beside = { strict: boolean; breaks: "commit" | "statement"; times: 1 | 2; after: number };

/** The body of one page cannot be stored, and the person types on another one `after` turns after its write failed: a full disk takes a few words and not a long page. */
async function beside({ strict, breaks, times, after }: Beside) {
  const { w, d, a, q, own, others } = await start(cleanup, "typing, its line joined away", strict, { otherPage: true });
  let left: number = times;
  let typing: Promise<string> | undefined;
  disk.rule = (write, at, sql) => {
    const here = breaks === "commit" ? at === "commit" && storesBody(write) : sql.includes("UPDATE download_pages SET version = ?");
    if (!here || !left) return undefined;
    left--;
    typing ??= turns(after).then(() => q!.type(" late1", 0).status);
    return "fail";
  };
  await bring(w, d);
  await d.settle();
  const typed = await typing;
  await d.settle();
  disk.rule = undefined;
  const wrong: string[] = [];
  if (left || typed !== "applied") wrong.push(`not typed: ${typed}`);
  const state = d.sessions.session("q")?.state;
  if (state?.status !== "open" || state.readOnly !== null) wrong.push(`the other page: ${JSON.stringify(state)}`);
  await goOn(w, d);
  const page = paragraphs(w.server.doc("q")).join("|");
  if (page !== "qone1 late1|qtwo1") wrong.push(`the other page: ${page}`);
  if (count(q!.text().join("|"), "late1") !== 1) wrong.push("the other page shows something else");
  const end = await judge(w, d, own, others, a);
  return { ...end, wrong: [...wrong, ...end.wrong] };
}

describe("typing on another open page while a page's newer body cannot be stored", () => {
  it("is stored and sent, and that page takes edits without Retry", async () => {
    const cases = [false, true].flatMap((strict) =>
      (["commit", "statement"] as const).flatMap((breaks) =>
        // A write whose first statement fails has applied no body, and is not tried a second time.
        (breaks === "commit" ? ([1, 2] as const) : ([1] as const)).flatMap((times) => [0, 1, 3].map((after): Beside => ({ strict, breaks, times, after }))),
      ),
    );
    const some = ALL ? chosen(cases, 0) : cases.filter(({ breaks, times }) => breaks === "commit" && times === 2);
    expect(await sweep(cleanup, some, beside)).toEqual([]);
  });
});

/**
 * Only the body does not fit on the disk, twice in a row, and the person types on its page after the first failure. That
 * typing builds on the body the page shows, so it is rejected with it, and the page takes no edits until Retry; its rows
 * are still sent meanwhile, and nothing repairs them against what the server holds.
 */
async function behind(scene: SceneName, strict: boolean) {
  const { w, d, a, own, others } = await start(cleanup, scene, strict);
  let left = 2;
  let typed: string | undefined;
  disk.rule = (write, at) => {
    if (at !== "commit" || !storesBody(write) || !left) return undefined;
    if (left-- === 2) queueMicrotask(() => (typed = a.insert(0, 0, "late1 ").status));
    return "fail";
  };
  d.sendContext.online = () => d.alive();
  await quiet(bring(w, d));
  await quiet(d.settle());
  await quiet(d.send());
  await quiet(d.settle());
  expect({ left, typed, state: d.sessions.session("p")?.state }).toEqual({ left: 0, typed: "applied", state: { status: "open", readOnly: "failed" } });
  disk.rule = undefined;
  await goOn(w, d);
  const end = await judge(w, d, own, others, a);
  return { ...end, late: count(end.page, "late1") + count(end.recovered, "late1") };
}

describe.each([false, true])("typing on the page itself between the two tries of a body that does not fit on the disk (strict: %s)", (strict) => {
  // Before the editor is switched on (README, Not yet supported).
  it.fails("FAULT: is kept", async () => {
    expect((await behind("typing, its line joined away", strict)).late).toBe(1);
  });
  it.fails("FAULT: takes no typing with it that was stored before, in a line a browser deleted", async () => {
    expect((await behind("typing, its line deleted", strict)).wrong).toEqual([]);
  });
  it("takes nothing else with it: that typing alone is gone, where the browser joined the line away", async () => {
    expect(await behind("typing, its line joined away", strict)).toMatchObject({ wrong: [], late: 0 });
  });
});

/**
 * The body's write is stored and yet answers with an error, and the person types on the page in that moment. The second try
 * writes the repair's row once more, which is there already, so it fails too and takes that typing with it.
 */
describe.each([false, true])("typing on the page right after its newer body was stored with an error for an answer (strict: %s)", (strict) => {
  // Before the editor is switched on (README, Not yet supported).
  it.fails("FAULT: is kept", async () => {
    const { w, d, a, own, others } = await start(cleanup, "typing, its line joined away", strict);
    let left = 1;
    let typed: string | undefined;
    disk.rule = (write, at) => {
      if (at !== "commit" || !storesBody(write) || !left) return undefined;
      left--;
      queueMicrotask(() => (typed = a.insert(0, 0, "late1 ").status));
      return "lost";
    };
    await quiet(bring(w, d));
    await quiet(d.settle());
    disk.rule = undefined;
    await goOn(w, d);
    const end = await judge(w, d, own, others, a);
    // Red when nothing was typed as meant, or when something else is wrong.
    if (left || typed !== "applied" || end.wrong.length) return;
    expect(count(end.page, "late1") + count(end.recovered, "late1")).toBe(1);
  });
});

/**
 * A server without strict updates, and the newer body cannot be stored: the sender reads the page first and turns typing
 * whose line is gone into recovery text, in a write after the one that stores the read. That second write fails once.
 */
describe("the recovery text a send calls for cannot be stored at first", () => {
  // Before the editor is switched on (README, Not yet supported).
  it.fails("FAULT: the typing is there once", async () => {
    const { w, d, a, own, others } = await start(cleanup, "typing, its line deleted", false);
    const left = { body: 2, text: 1 };
    disk.rule = (write, at) => {
      if (at !== "commit") return undefined;
      if (storesBody(write)) return left.body && left.body-- ? "fail" : undefined;
      return left.text && write.sql.some((sql) => sql.includes("INSERT INTO sync_detached_updates")) ? (left.text--, "fail") : undefined;
    };
    online(w, d);
    await quiet(bring(w, d));
    await quiet(d.settle());
    await goOn(w, d);
    const { wrong } = await judge(w, d, own, others, a);
    // Red when the writes did not fail as meant, or when something else is wrong.
    if (left.body || left.text || !["", "lost mine1"].includes(wrong.join())) return;
    expect(wrong).toEqual([]);
  });
});
