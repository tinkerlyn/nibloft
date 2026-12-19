import type { BatchMember, InputEvent, Selection } from "./protocol";

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const selection = (block: string, from: number, to = from): Selection => ({ from: { block, offset: from }, to: { block, offset: to } });

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export const batches = (events: readonly InputEvent[]) => events.flatMap((event) => (event.type === "edits" ? [event.edits] : []));
export const members = (events: readonly InputEvent[]): BatchMember[] => batches(events).flat();

/** Display timing samples of a stretch of the check, sorted and in arrival order, with median and 95th percentile. */
export function timingStats(events: readonly InputEvent[]) {
  const inOrderMs = events.flatMap((event) => (event.type === "timing" ? [event.milliseconds] : []));
  const samplesMs = [...inOrderMs].sort((a, b) => a - b);
  const count = samplesMs.length;
  check(count > 0 && samplesMs.every((ms) => Number.isFinite(ms) && ms > 0), "Invalid display timing sample");
  return { count, p50Ms: samplesMs[Math.ceil(count / 2) - 1], p95Ms: samplesMs[Math.ceil(count * 0.95) - 1], samplesMs, inOrderMs };
}
