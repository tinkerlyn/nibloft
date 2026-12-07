import { expect, it, vi } from "vitest";
import { createDocumentQueue, DocumentQueueFull } from "../src/document-tools.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

it("queues document work in order and refuses work beyond the running and waiting limits", async () => {
  const run = createDocumentQueue(2, 2, 15_000);
  const first = deferred<string>();
  const second = deferred<string>();
  const queuedFirst = vi.fn(async () => "queued first");
  const queuedSecond = vi.fn(async () => "queued second");

  const running = [run(() => first.promise), run(() => second.promise)];
  const waiting = [run(queuedFirst), run(queuedSecond)];
  expect(queuedFirst).not.toHaveBeenCalled();
  expect(queuedSecond).not.toHaveBeenCalled();
  await expect(run(async () => "excess")).rejects.toBeInstanceOf(DocumentQueueFull);

  first.resolve("first");
  await expect(Promise.all(waiting)).resolves.toEqual(["queued first", "queued second"]);
  expect(queuedFirst.mock.invocationCallOrder[0]).toBeLessThan(queuedSecond.mock.invocationCallOrder[0]!);
  second.resolve("second");
  await expect(Promise.all(running)).resolves.toEqual(["first", "second"]);
});

it("discards expired jobs and releases the active slot after failure", async () => {
  vi.useFakeTimers();
  try {
    const run = createDocumentQueue(1, 1, 1_000);
    const active = deferred<void>();
    const started = run(() => active.promise);
    const failed = expect(started).rejects.toThrow("failed");
    const expired = vi.fn(async () => "expired");
    const rejected = expect(run(expired)).rejects.toBeInstanceOf(DocumentQueueFull);

    await vi.advanceTimersByTimeAsync(1_000);
    await rejected;
    const next = run(async () => "next");
    active.reject(new Error("failed"));
    await failed;
    await expect(next).resolves.toBe("next");
    expect(expired).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
