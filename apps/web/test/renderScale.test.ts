import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTLED, useRenderScale } from "../src/reader/renderScale";

/* No DOM here: the hook is called as a function, with hooks that keep what they need (as in opening.test.tsx). */
const at = vi.hoisted(() => ({ cells: [] as unknown[], next: 0, again: false, deps: undefined as unknown[] | undefined, stop: undefined as unknown }));
vi.mock("react", () => ({
  useState: (first: unknown) => {
    const i = at.next++;
    if (!(i in at.cells)) at.cells[i] = first;
    const set = (to: unknown) => {
      at.again ||= at.cells[i] !== to;
      at.cells[i] = to;
    };
    return [at.cells[i], set];
  },
  useCallback: (f: unknown) => f,
  useEffect: (run: () => unknown, deps: unknown[]) =>
    void (at.deps?.every((dep, i) => dep === deps[i]) || ((at.deps = deps), (at.stop as (() => void) | undefined)?.(), (at.stop = run()))),
}));

let current: ReturnType<typeof useRenderScale>;
/** The zooms pages would be drawn at, in turn. */
let draws: number[];
function show(scale: number) {
  do {
    at.again = false;
    at.next = 0;
    current = useRenderScale(scale);
  } while (at.again);
  if (draws.at(-1) !== current.renderScale) draws.push(current.renderScale);
}
function wait(ms: number, scale: number) {
  vi.advanceTimersByTime(ms);
  show(scale);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  Object.assign(at, { cells: [], next: 0, again: false, deps: undefined, stop: undefined });
  draws = [];
});
afterEach(() => vi.useRealTimers());

describe("the zoom that PDF pages are drawn at", () => {
  it("is the measured one at once while nothing is drawn, and stays so", () => {
    show(1);
    show(1.25);
    // The other pages have another size than the first.
    show(1.1);
    expect(current.renderScale).toBe(1.1);
    current.onDrawn();
    wait(SETTLED * 2, 1.1);
    expect(draws).toEqual([1, 1.25, 1.1]);
  });

  it("follows a zoom only once that has been still, with one drawing for the whole gesture", () => {
    show(1);
    current.onDrawn();
    show(1);
    for (let i = 1; i <= 20; i++) wait(16, 1 + i / 20);
    expect(draws).toEqual([1]);
    wait(SETTLED - 1, 2);
    expect(draws).toEqual([1]);
    wait(1, 2);
    expect(draws).toEqual([1, 2]);
  });

  it("draws nothing again after a zoom that ends where it began", () => {
    show(1);
    current.onDrawn();
    show(1);
    wait(50, 1.5);
    wait(50, 1);
    wait(SETTLED * 2, 1);
    expect(draws).toEqual([1]);
  });
});
