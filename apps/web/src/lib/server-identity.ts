import { ApiError } from "./api";
import { retryDeadline } from "./client-policy";
import { authorizationContinuity } from "./offline-authorization";
import { sessionStamp } from "./session-change";

/**
 * Which server this tab talks to. Every policy read and every page opened asks, to notice another server behind the same
 * address, so they share one answer for a short time: a live read of the account goes with each of them. Annotations and
 * uploads ask afresh, since the answer decides whether kept work is shown or sent, and only join a question under way.
 */
const SHARED_FOR = 30_000;
const TIMEOUT = 8_000;

let answer: { scope: string; until: number; instanceId: string | null } | undefined;
let pending: { scope: string; done: Promise<string | null> } | undefined;
/** Set by a 429: nothing is asked before this. */
let limitedUntil = 0;
let forgotten = 0;
let waits = 0;
const listeners = new Set<() => void>();

const scope = () => JSON.stringify([sessionStamp(), authorizationContinuity(), forgotten]);

/** After the server couldn't be reached, or the app was away: another one may answer now. */
export function forgetServerIdentity() {
  forgotten++;
  answer = undefined;
}

/** True while the server has asked for a pause and nothing is known about it yet. */
export const isWaitingForServer = () => waits > 0;
export function subscribeServerWait(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function countWaits(change: 1 | -1) {
  waits += change;
  listeners.forEach((listen) => listen());
}

async function ask(asked: string): Promise<string | null> {
  let waited = false;
  try {
    for (;;) {
      const pause = limitedUntil - Date.now();
      if (pause > 0) {
        if (!waited) {
          waited = true;
          countWaits(1);
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(pause, 2_147_483_647)));
        // Whoever asked has gone: the next question starts again.
        if (asked !== scope()) throw new ApiError(429, "too_many_requests", "", limitedUntil);
      }
      let response: Response;
      try {
        response = await fetch("/api/mobile/discovery?offline-access=1", {
          cache: "no-store",
          credentials: "same-origin",
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT),
        });
      } catch {
        throw new ApiError(0, "offline", "");
      }
      if (response.headers.has("x-nibloft-offline")) throw new ApiError(0, "offline", "");
      const body = (await response.json().catch(() => null)) as { instanceId?: unknown; error?: unknown; retryAfterSeconds?: unknown } | null;
      if (response.status === 429) {
        limitedUntil = retryDeadline(response.headers.get("retry-after"), body?.retryAfterSeconds) ?? Date.now() + 10_000;
        // At least a moment, for a deadline that has just passed.
        limitedUntil = Math.max(limitedUntil, Date.now() + 1_000);
        continue;
      }
      // Self-hosted servers that don't tell who they are.
      const silent = [403, 404].includes(response.status) || (response.status === 503 && body?.error === "mobile_unavailable");
      if (!response.ok && !silent) throw new ApiError(response.status, "discovery_failed", "");
      const id = response.ok ? body?.instanceId : null;
      const instanceId = typeof id === "string" && /^[a-f0-9]{32}$/.test(id) ? id : null;
      answer = { scope: asked, until: Date.now() + SHARED_FOR, instanceId };
      return instanceId;
    }
  } finally {
    if (waited) countWaits(-1);
  }
}

/** The server's identity, or null where it has none. Throws when it can't be read before `signal` ends. */
export async function readServerIdentity(signal: AbortSignal, fresh = false): Promise<string | null> {
  signal.throwIfAborted();
  const asked = scope();
  // While the server asks for a pause, what it said just before still counts.
  if (!fresh && answer?.scope === asked && Date.now() < Math.max(answer.until, limitedUntil)) return answer.instanceId;
  if (pending?.scope !== asked) {
    const own = { scope: asked, done: ask(asked) };
    pending = own;
    const settle = () => {
      if (pending === own) pending = undefined;
    };
    own.done.then(settle, settle);
  }
  const { done } = pending!;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    done.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
