import type { ClockReading } from "../connection/credentials";

/** `mode` says whether the server limits offline use. A server that doesn't send it sets no limit. */
export type DeadlineHeaders = { mode?: string; serverTime?: string; authorizedUntil?: string };
export type PolicyClock = () => ClockReading;

/**
 * How much longer a scope may be used offline, as of a clock reading. Nothing `remaining` locks it. It lasts until the
 * server's next answer for the scope, also over a new sign-in to the account: an ended session is a refusal of its own.
 */
export type OfflineLimit = { remaining: number; at: ClockReading | null };
/** Access the server refused, or a limit it stated without a usable time. Only a new answer from the server ends it. */
export const noOfflineUse: OfflineLimit = { remaining: 0, at: null };

function timestamp(value?: string) {
  if (!value || !/^\d+$/.test(value)) return;
  const parsed = Number(value);
  if (Number.isSafeInteger(parsed)) return parsed;
}

/** What a policy answer says about offline use. `null`: the server sets no limit. */
export function offlineLimit(headers: DeadlineHeaders, sent?: ClockReading, received?: ClockReading): OfflineLimit | null {
  if (headers.mode === undefined || headers.mode === "disabled") return null;
  const server = timestamp(headers.serverTime);
  const end = timestamp(headers.authorizedUntil);
  const elapsed = sent && received && elapsedBetween(sent, received);
  if (server === undefined || end === undefined || elapsed === undefined || !received) return noOfflineUse;
  return { remaining: end - server - elapsed, at: received };
}

/**
 * Since the same start of the device, its continuous clock counts and the wall clock doesn't. After a restart only the
 * wall clock is left. A clock that went back gives no answer.
 */
export function elapsedBetween(start: ClockReading, end: ClockReading) {
  if (start.bootId === null || end.bootId === null) return;
  const elapsed = start.bootId === end.bootId ? end.elapsedMs - start.elapsedMs : end.wallMs - start.wallMs;
  if (Number.isFinite(elapsed) && elapsed >= 0) return elapsed;
}

/** The limit as of `now`. When the time that passed can't be told, nothing of it is left. */
export function spendLimit(limit: OfflineLimit, now: ClockReading | undefined): OfflineLimit {
  if (limit.remaining <= 0) return limit;
  const elapsed = limit.at && now && elapsedBetween(limit.at, now);
  return elapsed === undefined || elapsed === null || !now ? { ...limit, remaining: 0 } : { ...limit, remaining: limit.remaining - elapsed, at: now };
}
