import { expect } from "vitest";
import { count } from "./model.mjs";

/** The run's seed: `NIBLOFT_MIXED_SEED`, or a fresh one, which the scenario prints on failure. */
export function runSeed() {
  const fixed = process.env.NIBLOFT_MIXED_SEED;
  return fixed ? Number(fixed) : Math.floor(Math.random() * 2 ** 31);
}

/**
 * Every token appears exactly once in every observed text, and each chain (tokens one client typed one after the
 * other at the same place) in its typed order.
 */
export function expectOnceInOrder(texts, chains) {
  for (const [side, text] of Object.entries(texts)) {
    for (const chain of chains) {
      for (const token of chain) expect(count(text, token), `${token} in ${side}: ${JSON.stringify(text)}`).toBe(1);
      const positions = chain.map((token) => text.indexOf(token));
      expect(
        positions.every((position, index) => index === 0 || position > positions[index - 1]),
        `${chain.join(", ")} in typed order in ${side}`,
      ).toBe(true);
    }
  }
}

/** The state of an editing session that takes edits, and of one whose page is closed because its access ended. */
export const OPEN = { status: "open", readOnly: null };
export const ENDED = { status: "ended" };

/**
 * The pins that wait for the fix of issue 124: the page of an iPad that was relaunched offline, that has been offline for
 * 12 minutes, or that opens a page before its first sync, is closed as if its access had ended. Each such scenario takes
 * `see`, which it calls with the session's state where the fault shows and then goes on. The pin passes `pinnedFault`'s
 * check there. Once the fault is fixed the pin fails, and the test becomes an ordinary one by calling the scenario
 * without `see`: `it("…", () => scenario(…))`.
 */
export const seesOpen = (state) => expect(state).toEqual(OPEN);
export const waitsFor124 = (scenario, correct = OPEN) =>
  pinnedFault(
    { what: "a page is closed only because the iPad is offline or has not synced yet; waits for the fix of issue 124", correct, observed: ENDED },
    scenario,
  );

class PinnedFault extends Error {}
class NotTheFault extends Error {}

const same = (actual, value) => {
  try {
    expect(actual).toStrictEqual(value);
    return true;
  } catch {
    return false;
  }
};
const show = (value) => JSON.stringify(value);

/**
 * The body of an `it.fails` scenario that keeps asserting the correct behaviour while a known fault exists. `body`
 * runs the scenario and ends by passing the one observation where the fault shows to `check`. The test counts as the
 * expected failure only when that observation equals `observed`, what the fault produces today. It fails when:
 *
 * - anything else throws, before the observation or instead of it: a broken setup is not the fault;
 * - the observation equals `correct`: the fault is fixed, and the scenario becomes a plain test asserting `correct`;
 * - the observation is anything else;
 * - the body ends without the observation, or has not reached it 5 seconds before the test's timeout (half way, for a
 *   timeout under 10 seconds): a hang is not the fault either. (`it.fails` alone would count a timeout as the failure.)
 *
 * Each of these makes the test return normally, which `it.fails` reports as a failure; the reason is printed.
 */
export function pinnedFault({ what, correct, observed }, body) {
  return async (context) => {
    const pinned = new PinnedFault(`${what}: ${show(observed)}, where the correct behaviour is ${show(correct)}`);
    const check = (actual) => {
      if (same(actual, correct)) throw new NotTheFault(`the correct behaviour shows (${show(actual)}): the fault is fixed; make this a plain test`);
      if (same(actual, observed)) throw pinned;
      throw new NotTheFault(`neither the known fault (${show(observed)}) nor the correct behaviour (${show(correct)}): ${show(actual)}`);
    };
    // Well before the test's own timeout, which `it.fails` would count as the expected failure.
    const timeout = context?.task?.timeout || 180_000;
    const within = Math.max(timeout / 2, timeout - 5_000);
    let timer;
    const run = (async () => body(check))();
    const outcome = await Promise.race([
      run.then(
        () => "ended",
        (error) => error,
      ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve("hung"), within);
      }),
    ]);
    clearTimeout(timer);
    if (outcome === pinned) throw pinned;
    // The scenario may still be running after a hang; what it throws later must not surface as an unhandled error.
    run.catch(() => undefined);
    const reason =
      outcome === "hung"
        ? `the scenario did not reach its observation within ${within} ms`
        : outcome === "ended"
          ? "the scenario ended without its observation"
          : outcome instanceof NotTheFault
            ? outcome.message
            : `another error came first: ${outcome?.stack ?? outcome}`;
    console.error(`Not the known fault "${what}": ${reason}`);
  };
}
