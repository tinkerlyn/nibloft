import { expect } from "vitest";
import { count } from "./model.mjs";

/** The run's seed: `NIBLOFT_MIXED_SEED`, or a fresh one that the test's name prints. */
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

class SetupBroken extends Error {}

/**
 * The setup of a scenario that documents a known fault with `it.fails`. An error here is not that fault: `knownFault`
 * then lets the test body return normally, so Vitest reports the expected failure as missing instead of counting a
 * broken setup as the fault.
 */
export async function arrange(setup) {
  try {
    return await setup();
  } catch (error) {
    throw new SetupBroken(`The setup broke before the known fault could show: ${error?.stack ?? error}`);
  }
}

/** Wraps the body of an `it.fails` scenario; see `arrange`. */
export function knownFault(body) {
  return async () => {
    try {
      await body();
    } catch (error) {
      if (!(error instanceof SetupBroken)) throw error;
      console.error(error.message);
    }
  };
}
