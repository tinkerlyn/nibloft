import assert from "node:assert/strict";
import { test } from "node:test";
import {
  localTimerTime,
  reviewLimit,
  TIMER_MINUTE,
  timerLogLongEnough,
  timerLogNeedsReview,
  timerLogRangeInvalid,
  timerPromptSchedule,
  timerReviewDuration,
  timerReviewMinutes,
  validateTimerReview,
} from "../src/timer-review.js";

const start = "2026-03-29T01:30";
const end = "2026-03-29T02:30";
const minute = TIMER_MINUTE;
const max = { maxHours: 1 };

test("validates calendar components, range, decimal minutes and millisecond rounding", () => {
  for (const invalid of ["2026-02-29T01:30", "2026-03-29T24:00", "2026-03-29T01:30:00", "2026-03-29", ""]) {
    assert.deepEqual(validateTimerReview(invalid, end, "5"), { error: "endBeforeStart" });
    assert.deepEqual(validateTimerReview(start, invalid, "5"), { error: "endBeforeStart" });
  }
  assert.deepEqual(validateTimerReview(end, start, "0"), { error: "endBeforeStart" });
  for (const invalid of ["", " ", "60.001", "-0.1", "-0.000001", "NaN", "1e1000", "0x1"]) {
    assert.deepEqual(validateTimerReview(start, end, invalid), { error: "logRange" });
  }
  assert.deepEqual(validateTimerReview(start, end, " 1,25 "), { focusMs: 75_000 });
  assert.deepEqual(validateTimerReview(start, end, "60"), { focusMs: 60 * minute });
  assert.deepEqual(validateTimerReview(start, start, "0"), { focusMs: 0 });
  assert.equal(timerReviewMinutes(1), "0.000017");
  for (const focusMs of [1, 59_999, 60_001, 4_319_999]) {
    assert.deepEqual(validateTimerReview(start, "2026-03-29T12:30", timerReviewMinutes(focusMs)), { focusMs });
  }
});

test("asks for review at the tracker maximum or by preference, and uses the exact minimum", () => {
  const belowMaximum = { start, end: "2026-03-29T02:29", focusMs: 30 * minute, durationMs: 59 * minute };
  assert.equal(timerLogNeedsReview(belowMaximum, false, max), false);
  assert.equal(timerLogNeedsReview(belowMaximum, true, max), true);
  assert.equal(timerLogNeedsReview(belowMaximum, false), false);
  assert.equal(timerLogNeedsReview({ ...belowMaximum, end }, false, max), false);
  assert.equal(timerLogNeedsReview({ ...belowMaximum, end, durationMs: 60 * minute }, false, max), true);
  assert.equal(timerReviewDuration("stopwatch", 0, 60 * minute, 5 * minute), 5 * minute);
  assert.equal(timerReviewDuration("countdown", 0, 60 * minute, 5 * minute), 60 * minute);
  assert.equal(timerLogLongEnough({ focusMs: minute - 1 }, { minMinutes: 1 }), false);
  assert.equal(timerLogLongEnough({ focusMs: minute }, { minMinutes: 1 }), true);
});

test("spring forward fits, fall back requires review and a zone without DST fits both dates", () => {
  const original = process.env.TZ;
  try {
    for (const [zone, expected] of [
      ["Europe/Amsterdam", [false, true]],
      ["Asia/Kolkata", [false, false]],
    ] as const) {
      process.env.TZ = zone;
      const spring = { start: Date.parse("2026-03-29T00:30:00Z"), end: Date.parse("2026-03-29T01:30:00Z") };
      const fall = { start: Date.parse("2026-10-25T00:30:00Z"), end: Date.parse("2026-10-25T01:30:00Z") };
      for (const [index, run] of [spring, fall].entries()) {
        const log = { start: localTimerTime(run.start), end: localTimerTime(run.end), focusMs: run.end - run.start, durationMs: run.end - run.start };
        assert.equal(timerLogRangeInvalid(log), expected[index], zone);
        assert.equal(timerLogNeedsReview(log, false, { maxHours: 8 }), expected[index], zone);
        assert.deepEqual(validateTimerReview(log.start, log.end, "60"), expected[index] ? { error: "logRange" } : { focusMs: 60 * minute });
      }
      if (zone === "Europe/Amsterdam") {
        assert.equal(localTimerTime(spring.start), "2026-03-29T01:30");
        assert.equal(localTimerTime(spring.end), "2026-03-29T03:30");
        assert.equal(
          timerLogNeedsReview({ start: localTimerTime(spring.start), end: localTimerTime(spring.end), focusMs: 60 * minute, durationMs: 60 * minute }, false, {
            maxHours: 1.5,
          }),
          false,
        );
        assert.equal(localTimerTime(fall.end), "2026-10-25T02:30");
        const reversedStart = localTimerTime(Date.parse("2026-10-25T00:45:00Z"));
        const reversedEnd = localTimerTime(Date.parse("2026-10-25T01:15:00Z"));
        assert.deepEqual(validateTimerReview(reversedStart, reversedEnd, "30"), { error: "endBeforeStart" });
      }
    }
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

const begun = 100_000;
const running = { mode: "stopwatch", status: "running", sessionStart: begun, runningSince: begun, phaseElapsed: 0, updatedAt: begun } as const;

test("maximum checks use elapsed stopwatch time, occur once per session and take precedence over idle", () => {
  const resumed = { ...running, runningSince: begun + 10 * minute, phaseElapsed: 20 * minute };
  const maxAt = begun + 50 * minute;
  assert.equal(timerPromptSchedule(resumed, max, { idleMinutes: 0 }, 0).maxAt, maxAt);
  assert.equal(reviewLimit(resumed, maxAt - 1, max, { idleMinutes: 0 }, 0), null);
  assert.deepEqual(reviewLimit(resumed, maxAt, max, { idleMinutes: 1 }, 0), { kind: "max", at: maxAt, session: begun, duration: 60 * minute });
  assert.equal(reviewLimit(resumed, maxAt, max, { idleMinutes: 0 }, 0, begun), null);
  assert.equal(reviewLimit(resumed, maxAt, undefined, { idleMinutes: 1 }, 0), null);
  assert.equal(reviewLimit({ ...resumed, status: "idle" }, maxAt, max, { idleMinutes: 1 }, 0), null);
  assert.equal(reviewLimit({ ...resumed, sessionStart: null }, maxAt, max, { idleMinutes: 1 }, 0), null);
  assert.equal(reviewLimit(resumed, maxAt, { maxHours: 0 }, { idleMinutes: 0 }, 0), null);
});

test("maximum checks use the frozen end when paused and calendar elapsed time in countdown or Pomodoro", () => {
  const checkedAt = begun + 100 * minute;
  const paused = { ...running, status: "paused", runningSince: null, pausedAt: begun + 65 * minute, phaseElapsed: 40 * minute } as const;
  assert.equal(reviewLimit(paused, checkedAt, max, { idleMinutes: 5 }, 0), null);
  assert.deepEqual(reviewLimit({ ...paused, phaseElapsed: 60 * minute }, checkedAt, max, { idleMinutes: 5 }, 0), {
    kind: "max",
    at: checkedAt,
    session: begun,
    duration: 60 * minute,
  });
  for (const mode of ["countdown", "pomodoro"] as const) {
    assert.equal(reviewLimit({ ...paused, mode, pausedAt: begun + 59 * minute }, checkedAt, max, { idleMinutes: 5 }, 0), null);
    assert.deepEqual(reviewLimit({ ...paused, mode }, checkedAt, max, { idleMinutes: 5 }, 0), {
      kind: "max",
      at: checkedAt,
      session: begun,
      duration: 65 * minute,
    });
  }
});

test("idle checks start at the later of last activity and the resumed stopwatch", () => {
  const resumed = { ...running, runningSince: begun + 2 * minute };
  const prefs = { idleMinutes: 3 };
  assert.equal(reviewLimit(resumed, begun + 5 * minute - 1, max, prefs, begun), null);
  assert.deepEqual(reviewLimit(resumed, begun + 5 * minute, max, prefs, begun), { kind: "idle", at: begun + 2 * minute, session: begun });
  const activity = begun + 4 * minute;
  assert.equal(reviewLimit(resumed, begun + 6 * minute, max, prefs, activity), null);
  assert.deepEqual(reviewLimit(resumed, begun + 7 * minute, max, prefs, activity), { kind: "idle", at: activity, session: begun });
  assert.equal(reviewLimit({ ...resumed, mode: "countdown" }, begun + 7 * minute, max, prefs, 0), null);
  assert.equal(reviewLimit({ ...resumed, status: "paused", runningSince: null }, begun + 7 * minute, max, prefs, 0), null);
  assert.equal(reviewLimit(resumed, begun + 7 * minute, max, { idleMinutes: 0 }, 0), null);
});
