import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { finishSearchPurges } from "../../../src/search/indexing";
import { ALL, bring, chosen, count, FOREIGN, goOn, judge, online, quiet, start, sweep, turns, type Cleanup, type SceneName } from "./body-scenes";
import { disk, storesBody } from "./disk-fault";
import { scanReplica } from "./replica-scan";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * Access ends, or the page goes to the trash, `after` turns after the queue began to bring one or two newer bodies: so
 * before the write, inside it, after its commit and before the page hears of it, with a disk that fails and with typing
 * at that moment (the edit README, "A body stored under an open page"; `body-access.test.ts` has the five places by name).
 * Then nothing of the page is left on the iPad but the person's own words. In the trash the person's unsent edits wait
 * for the page, with a line they joined in them, and nothing else does. Once the page is back every word is there once, but
 * for a recorded fault: a join the page took to the trash before the browser's change was stored (`FAULTS`).
 */
const cleanup: Cleanup = [];
afterEach(async () => {
  disk.rule = undefined;
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
vi.setConfig({ testTimeout: ALL ? 3_600_000 : 120_000 });

type Case = { scene: SceneName; strict: boolean; what: "ends" | "trash"; back: boolean; after: number; fails: number; two: boolean; types: boolean };

/**
 * What is wrong when the page comes back from the trash with an unsent join and the browser's change to the joined lines
 * reaches the iPad only then: the body it was made on went with the purge, so nothing follows the join (the edit README,
 * "Not yet supported"). A strict server refuses the join when the line has new text in it, and the text is kept.
 */
const FAULTS: Partial<Record<SceneName, { strict: boolean; wrong: string[] }>> = {
  "a join into a line joined away": { strict: true, wrong: ["lost beta1"] },
  "a join, the browser types in the line": { strict: false, wrong: ["lost web1"] },
  "typing and a join, the browser types and joins there": { strict: false, wrong: ["lost beta1", "lost web1"] },
};

async function run({ scene, strict, what, back, after, fails, two, types }: Case, recorded = true) {
  const { w, d, a, web, own, others } = await start(cleanup, scene, strict);
  const { frames } = w.catalog;
  let left = fails;
  let stored = false;
  disk.rule = (write, at) => {
    if (at !== "commit" || !storesBody(write)) return undefined;
    stored = !left;
    return left && left-- ? "fail" : undefined;
  };
  const work = [quiet(bring(w, d))];
  if (two) {
    await turns(3);
    web.type(0, " web2");
    others.push("web2");
    work.push(quiet(bring(w, d)));
  }
  await turns(after);
  const typed = types && a.view?.blocks.length ? a.insert(0, 0, "late1 ").status : undefined;
  await quiet(d.publish({ frames: [], ...(what === "trash" ? { trash: ["p"] } : {}) }));
  await Promise.all(work);
  await quiet(d.settle());
  disk.rule = undefined;
  await finishSearchPurges(d.replica);
  const wrong: string[] = [];
  const kept = (await scanReplica(d.replica, FOREIGN)).filter((column) => what === "ends" || column !== "document_updates.bytes");
  if (kept.length) wrong.push(`kept ${kept.join(" ")}`);
  const rows = await d.allRows();
  if (what === "ends" ? rows.length : rows.some(({ origin, acknowledged }) => origin !== "local" || acknowledged)) wrong.push(`kept ${rows.length} rows`);
  const words = `${(await d.recovered()) ?? ""}|${(await d.edits()).map((row) => row.typed).join("")}`;
  for (const word of own) if (count(words, word) !== 1) wrong.push(`${count(words, word) ? "twice" : "lost"} ${word} meanwhile`);
  if (typed === "applied" && count(words, "late1") > 1) wrong.push("twice late1 meanwhile");
  if (!back) return { wrong };
  a.close();
  await quiet(d.publish({ frames, trash: [] }));
  await quiet(d.settle());
  online(w, d);
  const pane = d.open();
  await goOn(w, d, 6);
  const end = await judge(w, d, own, others, pane);
  const fault = what === "trash" && !stored && (!strict || FAULTS[scene]?.strict) ? FAULTS[scene]?.wrong : undefined;
  if (fault && recorded) return { ...end, wrong: end.wrong.join() === fault.join() ? wrong : [...wrong, `not ${fault.join(", ")}`, ...end.wrong] };
  return { ...end, wrong: [...wrong, ...end.wrong] };
}

const SOME: SceneName[] = [
  "typing, its line joined away",
  "typing, its line deleted",
  "a join into a line joined away",
  "a join, the browser types in the line",
  "typing and Enter, the line deleted",
  "typing and a join, the browser types and joins there",
];

describe.each(["ends", "trash"] as const)("access %s while newer bodies are stored", (what) => {
  it.each([false, true])("nothing of other people's stays, and the typing is there once (back again: %s)", async (back) => {
    const cases = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 28, 32, 40, 50].flatMap((after) =>
      SOME.flatMap((scene) =>
        [0, 1, 2].flatMap((fails) =>
          [false, true].flatMap((two) => [false, true].map((types): Case => ({ scene, strict: after % 4 === 0, what, back, after, fails, two, types }))),
        ),
      ),
    );
    expect(await sweep(cleanup, chosen(cases, 8), run)).toEqual([]);
  });
});

describe("a page with an unsent join goes to the trash, and the browser's change to those lines is stored only once it is back", () => {
  for (const [scene, { strict }] of Object.entries(FAULTS) as [SceneName, { strict: boolean }][])
    for (const mode of strict ? [false, true] : [false])
      it.fails(`FAULT: ${scene}: every word is there once${mode ? " (strict)" : ""}`, async () => {
        const { wrong } = await run({ scene, strict: mode, what: "trash", back: true, after: 0, fails: 0, two: false, types: false }, false);
        expect(wrong).toEqual([]);
      });
});
