import { isValidElement, type ReactElement, type ReactNode } from "react";
import { setLocaleResolver, t } from "@nibloft/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Opening, QUIET, QuietSkeletons, STAY, type Wait } from "../src/page-types/Opening";

/*
 * The web tests run without a DOM: the component is called as a function, with hooks that keep what they need here (as
 * in lockedPageStaysOpen.test.ts). Each `mount` is a component of its own, in the place of the one before.
 */
const at = vi.hoisted(() => ({
  wait: {} as object,
  said: undefined as unknown,
  deps: undefined as unknown[] | undefined,
  stop: undefined as unknown,
  draw: () => {},
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useContext: () => at.wait,
  useState: (first: () => unknown) => [
    (at.said ??= first()),
    (to: unknown) => {
      const changed = to !== at.said;
      at.said = to;
      if (changed) at.draw();
    },
  ],
  useEffect: (run: () => unknown, deps: unknown[]) => {
    if (at.deps?.every((dep, i) => dep === deps[i])) return;
    at.deps = deps;
    (at.stop as (() => void) | undefined)?.();
    at.stop = run();
  },
}));

let shown: ReactNode;
function draw(ready: boolean) {
  at.draw = () => draw(ready);
  shown = Opening({ type: "whiteboard", ready, children: "the board" });
}
function mount(ready = false) {
  (at.stop as (() => void) | undefined)?.();
  at.said = at.deps = at.stop = undefined;
  draw(ready);
}
const words = () => (isValidElement(shown) ? (shown as ReactElement<{ children: ReactNode }>).props.children : undefined);

beforeEach(() => {
  setLocaleResolver(() => "en");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  at.wait = { since: performance.now() } satisfies Wait;
});
afterEach(() => vi.useRealTimers());

describe("a page that opens", () => {
  it("shows its body at once when it is there", () => {
    mount(true);
    expect(shown).toBe("the board");
  });

  it("says nothing before its body when that comes soon, through all it waits for", () => {
    mount();
    vi.advanceTimersByTime(QUIET / 2);
    expect(words()).toBe(false);
    mount();
    vi.advanceTimersByTime(QUIET / 2 - 1);
    expect(words()).toBe(false);
    draw(true);
    expect(shown).toBe("the board");
  });

  it("says that it is opening once it takes long, counted from the start and not from each thing it waits for", () => {
    mount();
    vi.advanceTimersByTime(QUIET - 100);
    mount();
    vi.advanceTimersByTime(100);
    expect(words()).toBe(t("whiteboard.loading"));
    // The next thing it waits for goes on with the words.
    mount();
    expect(words()).toBe(t("whiteboard.loading"));
  });

  it("keeps words just shown for a moment, then shows the body", () => {
    mount();
    vi.advanceTimersByTime(QUIET);
    draw(true);
    vi.advanceTimersByTime(STAY - 1);
    expect(words()).toBe(t("whiteboard.loading"));
    vi.advanceTimersByTime(1);
    expect(shown).toBe("the board");
  });

  it("does not keep words that have been there for long", () => {
    mount();
    vi.advanceTimersByTime(QUIET + STAY);
    draw(true);
    vi.advanceTimersByTime(0);
    expect(shown).toBe("the board");
  });

  it("lets grey shapes that come next go on with the same wait, and show at once after words", () => {
    // What is left of the 150 ms they wait on their own (`.nt-skeleton`).
    const delay = () => {
      at.said = undefined;
      const { style } = (QuietSkeletons({ children: null }) as ReactElement<{ style: Record<string, string> }>).props;
      return 150 - parseFloat(style["--nt-waited"]!);
    };
    expect(delay()).toBe(QUIET);
    vi.advanceTimersByTime(QUIET - 100);
    expect(delay()).toBe(100);
    vi.advanceTimersByTime(QUIET);
    expect(delay()).toBe(0);
    at.wait = {};
    expect(delay()).toBe(QUIET);
  });

  it("starts counting again for a wait that comes later", () => {
    mount();
    vi.advanceTimersByTime(QUIET + STAY);
    draw(true);
    vi.advanceTimersByTime(60_000);
    draw(false);
    expect(words()).toBe(false);
    vi.advanceTimersByTime(QUIET);
    expect(words()).toBe(t("whiteboard.loading"));
  });
});
