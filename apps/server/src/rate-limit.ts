import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Counts what each key (a token, a machine key, a public link) does over a sliding minute; false once the limit is
 * reached. What is refused doesn't count. Kept in memory: each caller has a budget of its own, emptied by a restart.
 */
export function minuteLimiter(perMinute: number) {
  const hits = new Map<string, number[]>();
  /** `admitted`: part of something let in already, counted and never refused. */
  return (key: string, now = Date.now(), admitted = false) => {
    const recent = (hits.get(key) ?? []).filter((at) => now - at < 60_000);
    const allowed = admitted || recent.length < perMinute;
    if (allowed) recent.push(now);
    hits.set(key, recent);
    // Keys that went quiet are forgotten now and then.
    if (hits.size > 1000) for (const [k, times] of hits) if (!times.length || now - times[times.length - 1]! >= 60_000) hits.delete(k);
    return allowed;
  };
}

/**
 * One tool call of the MCP route, across the requests it makes: only the first can be refused for the token's limit, so
 * that a call is refused whole or runs through, and none leaves something half-made.
 */
export const toolCall = new AsyncLocalStorage<{ admitted: boolean }>();
