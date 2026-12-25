import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ALL, bring, chosen, goOn, judge, quiet, start, sweep, type Cleanup, type SceneName } from "./body-scenes";
import { disk, storesBody, storesRow } from "./disk-fault";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * Another sign-in and a newer body, on a page with an unsent change (the edit README, "Not yet supported", "A line joined
 * here and by another device"): before the body with a working disk, or as the first or the second write of the page's
 * content fails, so between the two tries of one that carries the body. The body is then stored without the repair an
 * unsent join needs: a line joined on both sides shows twice. Those cases are pinned as `FAULT:` tests, each with what is
 * wrong; typing is kept in all of them, and so is a line joined into one the browser joined away ("A line put back").
 */
const cleanup: Cleanup = [];
afterEach(async () => {
  disk.rule = undefined;
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
vi.setConfig({ testTimeout: ALL ? 3_600_000 : 60_000 });

const WHEN = ["before the body", "as the first write fails", "as the second write fails"] as const;
const PAGES = ["open", "closed", "closed, opened after"] as const;
type Case = { scene: SceneName; strict: boolean; when: (typeof WHEN)[number]; page: (typeof PAGES)[number] };

async function run({ scene, strict, when, page }: Case) {
  const { w, d, a, own, others } = await start(cleanup, scene, strict);
  if (page !== "open") a.close();
  await d.settle();
  const again = { session: "session-2" };
  const signIn = () => quiet(d.publish(again));
  const work: Promise<unknown>[] = [];
  const nth = WHEN.indexOf(when);
  let writes = 0;
  if (nth)
    disk.rule = (write, at) => {
      if (at !== "commit" || !(storesBody(write) || storesRow(write)) || ++writes !== nth) return undefined;
      queueMicrotask(() => work.push(signIn()));
      return "fail";
    };
  await quiet(bring(w, d, nth ? {} : again));
  await quiet(d.settle());
  await Promise.all(work);
  await quiet(d.settle());
  disk.rule = undefined;
  // There was no such write: the sign-in comes after the body.
  if (writes < nth) await signIn();
  const pane = page === "open" ? a : page === "closed" ? undefined : d.open();
  await quiet(d.settle());
  await goOn(w, d);
  return judge(w, d, own, others, pane);
}

/** What is wrong when a sign-in comes before the page's join is placed in the newer body. */
const FAULTS: Partial<Record<SceneName, string>> = {
  "the same join": "twice beta1",
  "two joins, the browser makes the first": "twice beta1",
};
/** On a page closed all along the join is sent as it is; an open one repaired it before a sign-in that found no second write. */
const faultOf = ({ scene, when, page }: Case) => (page === "closed" || (page === "open" && when === "as the second write fails") ? undefined : FAULTS[scene]);

const cases = [false, true].flatMap((strict) =>
  ([...Object.keys(FAULTS), "a join into a line joined away", "typing, its line joined away", "typing, its line deleted"] as SceneName[]).flatMap((scene) =>
    WHEN.flatMap((when) => PAGES.map((page): Case => ({ scene, strict, when, page }))),
  ),
);
const some = ALL ? chosen(cases, 0) : cases.filter(({ when, page }) => when !== "as the second write fails" && page !== "closed, opened after");

describe("another sign-in around a newer body: every word is there once", () => {
  for (const one of some) {
    const name = `${one.scene}; signed in again ${one.when}, the page ${one.page}${one.strict ? " (strict)" : ""}`;
    const fault = faultOf(one);
    if (!fault) it(name, async () => expect(await sweep(cleanup, [one], run)).toEqual([]));
    else
      it.fails(`FAULT: ${name}: ${fault}`, async () => {
        const other = await sweep(cleanup, [one], run, () => [fault]);
        // Right, or wrong in another way than recorded: this test passes then, which `it.fails` reports.
        if (!other.length) throw new Error(fault);
      });
  }
});
