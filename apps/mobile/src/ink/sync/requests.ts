const encoder = new TextEncoder();

/** Bytes of `value` as the connection client sends it: compact JSON in UTF-8. */
export function jsonBytes(value: unknown) {
  return encoder.encode(JSON.stringify(value)).length;
}

/** Room kept under a server's body limit when several queued entries share one request. */
export const requestMargin = 64 * 1024;

/**
 * The next request of an ink queue: the wire form of its leading entries, within every limit the server applies
 * (archive issue 386). `envelope` is the request body with an empty array where the entries go. A request carries at
 * most `entries` entries, `units` units (a surface operation's mutations) and `bytes` less `requestMargin` bytes,
 * measured on the encoded JSON. The first entry always goes, alone if need be, so one large entry never holds back
 * the rest. Only when it alone makes a body over `bytes` is the answer `"too_large"`: the server refuses such a body
 * whole, and the refusal can arrive as a dropped connection that looks like being offline.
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
    if (index === 0) {
      if (size + bytes > limits.bytes) return "too_large";
    } else if (size + bytes > limits.bytes - requestMargin || (limits.units !== undefined && used + count > limits.units)) break;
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
