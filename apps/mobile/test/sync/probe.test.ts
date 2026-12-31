import { expect, it } from "vitest";
import { Probe } from "../../src/sync/probe";

/** When it is asked, in seconds, if each try takes no time. */
function tries(probe: Probe, count: number) {
  const at = [];
  for (let now = 0; at.length < count; now = probe.at) {
    at.push(now / 1000);
    probe.tried(now);
  }
  return at;
}

it("waits 5 and 10 seconds, and then never longer than 20", () => {
  const probe = new Probe();
  expect(tries(probe, 7)).toEqual([0, 5, 15, 35, 55, 75, 95]);
  probe.reset();
  expect(tries(probe, 4)).toEqual([0, 5, 15, 35]);
});

it("is asked sooner for whoever saves something, but not twice within the first wait", () => {
  const probe = new Probe();
  // Nothing to bring forward before the first try, or during the first wait.
  expect(probe.sooner()).toBe(false);
  probe.tried(100_000);
  expect([probe.sooner(), probe.at]).toEqual([false, 105_000]);
  probe.tried(105_000);
  probe.tried(115_000);
  expect(probe.at).toBe(135_000);
  expect([probe.sooner(), probe.at]).toEqual([true, 120_000]);
  expect([probe.sooner(), probe.at]).toEqual([false, 120_000]);
  // The next wait is as long as it would have been.
  probe.tried(120_000);
  expect(probe.at).toBe(140_000);
});
