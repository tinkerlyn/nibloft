import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POLL_INTERVAL_MS, RESUME_DELAY_MS, RETRY_DELAY_MS, STARTUP_DELAY_MS, UpdateScheduler, type CheckOutcome } from "../src/updates/scheduler.js";

function setup(outcomes: CheckOutcome[] = []) {
  const calls: number[] = [];
  let resume: () => void = () => {};
  let pending: ((o: CheckOutcome) => void) | null = null;
  const manual = { hold: false };
  const check = vi.fn(() => {
    calls.push(Date.now());
    if (manual.hold) return new Promise<CheckOutcome>((r) => (pending = r));
    return Promise.resolve(outcomes.shift() ?? "ok");
  });
  const scheduler = new UpdateScheduler({ check, onResume: (l) => (resume = l) });
  return { scheduler, check, calls, resume: () => resume(), manual, finish: (o: CheckOutcome) => pending?.(o) };
}

describe("update scheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => vi.useRealTimers());

  it("checks 15 seconds after start, then every hour", async () => {
    const { scheduler, check } = setup();
    scheduler.start();
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS - 1);
    expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("checks 15 seconds after the computer wakes up, once for several wake-ups in a row", async () => {
    const { scheduler, check, resume } = setup();
    scheduler.start();
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(1);
    resume();
    await vi.advanceTimersByTimeAsync(5_000);
    resume();
    await vi.advanceTimersByTimeAsync(RESUME_DELAY_MS - 1);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("retries a failed check once, two minutes later", async () => {
    const { scheduler, check } = setup(["failed", "failed", "ok"]);
    scheduler.start();
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(2);
    // The retry failed too: no third try before the next hour.
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS * 5);
    expect(check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("drops the retry when a check succeeds in between", async () => {
    const { scheduler, check, resume } = setup(["failed", "ok"]);
    scheduler.start();
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    resume();
    await vi.advanceTimersByTimeAsync(RESUME_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("never runs two checks at once", async () => {
    const { scheduler, check, resume, manual, finish } = setup();
    manual.hold = true;
    scheduler.start();
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    resume();
    await vi.advanceTimersByTimeAsync(RESUME_DELAY_MS + POLL_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(1);
    finish("ok");
    manual.hold = false;
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("does nothing after stop", async () => {
    const { scheduler, check, resume } = setup(["failed"]);
    scheduler.start();
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    scheduler.stop();
    resume();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
    expect(check).toHaveBeenCalledTimes(1);
  });
});
