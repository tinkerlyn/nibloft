import { PUSH_RATE_LIMITS, type PushRateScope, type RateWindow } from "./limits.js";

/**
 * Rolling-window check. `acceptedAt` holds the times of requests this scope already admitted. Returns null when
 * one more fits in every window, or the whole seconds until it would. A refused request records nothing.
 */
export function rateRetryAfter(windows: readonly RateWindow[], acceptedAt: readonly number[], now: number): number | null {
  let wait = 0;
  for (const window of windows) {
    const inside = acceptedAt.filter((time) => time > now - window.seconds && time <= now).sort((a, b) => a - b);
    if (inside.length < window.count) continue;
    // The window has room again once the oldest event that keeps it full has aged out.
    const blocking = inside[inside.length - window.count];
    wait = Math.max(wait, blocking + window.seconds - now);
  }
  return wait === 0 ? null : Math.min(Math.max(1, wait), 3_600);
}

export function pushRetryAfter(scope: PushRateScope, acceptedAt: readonly number[], now: number): number | null {
  return rateRetryAfter(PUSH_RATE_LIMITS[scope], acceptedAt, now);
}

export type SendUsage = {
  /** Admitted alerts of this send's kind for this installation, across capability rotations. */
  installationKind: readonly number[];
  /** Admitted alerts for this APNs token and route, across every installation and instance. */
  token: readonly number[];
  /** Admitted alerts for this APNs token and route from this instance key. */
  tokenInstance: readonly number[];
  /** Admitted alerts from this instance key. */
  instance: readonly number[];
};

/**
 * Admission for one send. All four scopes are checked together and counted together on success. Pass
 * `instanceLimits` only for an instance the publisher has given a larger allowance.
 */
export function sendRetryAfter(usage: SendUsage, now: number, instanceLimits: readonly RateWindow[] = PUSH_RATE_LIMITS.instance): number | null {
  const waits = [
    rateRetryAfter(PUSH_RATE_LIMITS.installationKind, usage.installationKind, now),
    rateRetryAfter(PUSH_RATE_LIMITS.token, usage.token, now),
    rateRetryAfter(PUSH_RATE_LIMITS.tokenInstance, usage.tokenInstance, now),
    rateRetryAfter(instanceLimits, usage.instance, now),
  ].filter((wait): wait is number => wait !== null);
  return waits.length === 0 ? null : Math.max(...waits);
}
