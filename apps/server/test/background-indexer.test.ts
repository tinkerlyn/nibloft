import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { backgroundIndexer } from "../src/background-indexer.js";

beforeEach(() => {
  vi.useFakeTimers();
  return () => vi.useRealTimers();
});
afterEach(() => vi.clearAllTimers());

it("goes on at once while more is waiting, then every five seconds", () => {
  const refresh = vi
    .fn(() => false)
    .mockReturnValueOnce(true)
    .mockReturnValueOnce(true);
  const indexer = backgroundIndexer(refresh, "test index");
  vi.advanceTimersByTime(60_000);
  expect(refresh).not.toHaveBeenCalled();
  indexer.wake();
  indexer.wake();
  vi.advanceTimersByTime(100);
  expect(refresh).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(4_800);
  expect(refresh).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(200);
  expect(refresh).toHaveBeenCalledTimes(4);
  indexer.wake();
  vi.advanceTimersByTime(100);
  expect(refresh).toHaveBeenCalledTimes(5);
  expect(vi.getTimerCount()).toBe(1);
});

it("names what failed in the log and tries again later", () => {
  const error = vi.fn();
  const err = new Error("locked");
  const refresh = vi
    .fn(() => false)
    .mockImplementationOnce(() => {
      throw err;
    });
  backgroundIndexer(refresh, "test index", { error }).wake();
  vi.advanceTimersByTime(5_000);
  expect(error.mock.calls).toEqual([[{ err }, "test index"]]);
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("does nothing more once stopped, also when that happens during a batch", () => {
  const refresh = vi.fn(() => true);
  const indexer = backgroundIndexer(refresh, "test index");
  indexer.wake();
  indexer.stop();
  indexer.wake();
  vi.advanceTimersByTime(60_000);
  expect(refresh).not.toHaveBeenCalled();

  const during = backgroundIndexer(() => (during.stop(), refresh()), "test index");
  during.wake();
  vi.advanceTimersByTime(60_000);
  expect(refresh).toHaveBeenCalledTimes(1);
});
