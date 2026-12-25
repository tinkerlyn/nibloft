import type { ClockReading } from "../connection/credentials";

export type DeadlineHeaders = { serverTime?: string; authorizedUntil?: string };
export type PolicyClock = () => ClockReading;

function timestamp(value?: string) {
  if (!value || !/^\d+$/.test(value)) return;
  const parsed = Number(value);
  if (Number.isSafeInteger(parsed)) return parsed;
}

export function deadlineDuration(headers: DeadlineHeaders) {
  const server = timestamp(headers.serverTime);
  const end = timestamp(headers.authorizedUntil);
  if (server !== undefined && end !== undefined) return end - server;
}

export function elapsedBetween(start: ClockReading, end: ClockReading) {
  if (start.bootId === null || start.bootId !== end.bootId) return;
  const elapsed = end.elapsedMs - start.elapsedMs;
  if (Number.isFinite(elapsed) && elapsed >= 0) return elapsed;
}
