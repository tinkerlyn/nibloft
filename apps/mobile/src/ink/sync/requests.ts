const encoder = new TextEncoder();

/** Bytes of `value` as the connection client sends it: compact JSON in UTF-8. */
export function jsonBytes(value: unknown) {
  return encoder.encode(JSON.stringify(value)).length;
}

/**
 * The next request of an ink queue: the wire form of its leading entries, within every limit the server applies
 * (archive issue 386). `envelope` is the request body with an empty array where the entries go. A request carries at
 * most `entries` entries, `units` units (a surface operation's mutations) and `bytes` bytes of encoded JSON, measured
 * exactly as the body is sent, so a backlog the server accepts in one request is still sent in one. The first entry
 * always goes, alone if need be, so one large entry never holds back the rest. Only when it alone is over `bytes` or
 * `units` is the answer `"too_large"`: the server refuses it whole whatever else is sent, and its refusal of an
 * oversized body can arrive as a dropped connection that looks like being offline.
 */
export function nextRequest<T, W>(
  queue: readonly T[],
  envelope: unknown,
  limits: { entries: number; bytes: number; units?: number },
  wire: (entry: T, index: number) => W,
  units: (entry: T) => number = () => 0,
): W[] | "too_large" {
  const out: W[] = [];
  let size = jsonBytes(envelope);
  let used = 0;
  for (const [index, entry] of queue.slice(0, Math.max(1, limits.entries)).entries()) {
    const next = wire(entry, index);
    const bytes = jsonBytes(next) + (index ? 1 : 0);
    const count = units(entry);
    if (size + bytes > limits.bytes || (limits.units !== undefined && used + count > limits.units)) {
      if (index === 0) return "too_large";
      break;
    }
    out.push(next);
    size += bytes;
    used += count;
  }
  return out;
}

/** A limit as the server advertises it, or the documented default when it does not. */
export function advertised(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** JSON with object keys sorted, to compare ink content whatever order its keys were written in. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
