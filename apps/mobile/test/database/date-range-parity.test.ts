import { expect, it } from "vitest";
import { changeDate, dateDraft, dateValue, type DateDraft } from "../../src/database/cells/advanced/date";

// Browser DateEditor (apps/web/src/database/Cell.tsx): each change saves, and an end before the start
// is written AND shown as the start, so the next change starts from the clamped end.
function browserSequence(steps: Partial<DateDraft>[]) {
  let state = { start: "", startTime: "", hasEnd: false, end: "", endTime: "", withTime: false };
  let stored: unknown = null;
  for (const patch of steps) {
    const next = { ...state, ...patch };
    if (!next.start) {
      stored = null;
      state = next;
      continue;
    }
    const from = next.withTime && next.startTime ? `${next.start}T${next.startTime}` : next.start;
    let to = next.hasEnd && next.end ? (next.withTime && next.endTime ? `${next.end}T${next.endTime}` : next.end) : null;
    if (to && to < from) {
      to = from;
      next.end = next.start;
      next.endTime = next.startTime;
    }
    stored = { start: from, end: to };
    state = next;
  }
  return stored;
}

// Each iPad picker change updates the visible draft before the next tap.
function ipadSequence(steps: Partial<DateDraft>[]) {
  let draft = dateDraft(null);
  for (const patch of steps) draft = changeDate(draft, patch);
  return dateValue(draft);
}

it("stores the same range as the browser for the same sequence of choices", () => {
  const steps: Partial<DateDraft>[] = [
    { start: "2026-05-10" },
    { hasEnd: true, end: "2026-05-10" },
    { end: "2026-05-05" }, // end before start: the browser clamps and shows 10 May
    { start: "2026-05-03" }, // move the start earlier
  ];
  expect(browserSequence(steps)).toEqual({ start: "2026-05-03", end: "2026-05-10" });
  expect(ipadSequence(steps)).toEqual(browserSequence(steps));
});
