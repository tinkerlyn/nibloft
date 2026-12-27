/**
 * Counts what each key (a token, a machine key, a public link) does over a sliding minute; false once the limit is
 * reached. What is refused doesn't count. Kept in memory: each caller has a budget of its own, emptied by a restart.
 */
export function minuteLimiter(perMinute: number) {
  const hits = new Map<string, number[]>();
  return (key: string, now = Date.now()) => {
    const recent = (hits.get(key) ?? []).filter((at) => now - at < 60_000);
    const allowed = recent.length < perMinute;
    if (allowed) recent.push(now);
    hits.set(key, recent);
    // Keys that went quiet are forgotten now and then.
    if (hits.size > 1000) for (const [k, times] of hits) if (!times.length || now - times[times.length - 1]! >= 60_000) hits.delete(k);
    return allowed;
  };
}
