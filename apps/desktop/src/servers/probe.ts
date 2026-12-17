// Checks that an address typed in the picker is a Nibloft server before it is saved. Runs in the main process, never
// in the picker's page: the page can't make requests (its Content-Security-Policy), and the answer shouldn't depend
// on what a page may do.

/** Why a server can't be used. The picker turns `code` into a sentence in the person's language. */
export type ProbeErrorCode = "invalid_url" | "unreachable" | "timeout" | "tls" | "not_nibloft";

export interface ProbeError {
  code: ProbeErrorCode;
  detail?: string;
}

export interface ProbeOk {
  /** The server's origin, as it will be saved and opened. */
  url: string;
  version: string | null;
  /** http:// to a machine that isn't this one: passwords would travel unencrypted. */
  insecure: boolean;
}

export type ProbeResult = ({ ok: true } & ProbeOk) | ({ ok: false } & ProbeError);

/** A `fetch` that follows redirects; the main process passes Chromium's (`session.fetch`), the tests Node's. */
export type Fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

export const PROBE_TIMEOUT_MS = 10_000;

const fail = (code: ProbeErrorCode, detail?: string): ProbeResult => ({ ok: false, code, ...(detail ? { detail } : {}) });

/** "notes.example.org/" → "https://notes.example.org". Only the origin is kept: Nibloft is served at the root. */
export function normalizeUrl(input: string): { ok: true; origin: string } | { ok: false; code: "invalid_url" } {
  const s = input.trim();
  if (!s) return { ok: false, code: "invalid_url" };
  let u: URL;
  try {
    u = new URL(s.includes("://") ? s : `https://${s}`);
  } catch {
    return { ok: false, code: "invalid_url" };
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || !u.hostname) return { ok: false, code: "invalid_url" };
  return { ok: true, origin: u.origin };
}

/** localhost, *.localhost, 127.0.0.0/8 and ::1: this computer, where http:// doesn't cross a network. */
export function isLoopback(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "[::1]") return true;
  // The URL parser has already turned 127.1 and friends into dotted quads.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** What went wrong with a request, from Chromium's (`net::ERR_…`) or Node's (`cause.code`) way of saying it. */
export function classifyFetchError(error: unknown): "timeout" | "tls" | "unreachable" {
  const e = error as { name?: string; message?: string; cause?: { code?: string; message?: string; name?: string } } | null;
  const name = `${e?.name ?? ""} ${e?.cause?.name ?? ""}`;
  const text = `${e?.message ?? ""} ${e?.cause?.code ?? ""} ${e?.cause?.message ?? ""}`;
  if (/TimeoutError/.test(name) || /ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT|UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT/.test(text)) return "timeout";
  if (/ERR_CERT_|ERR_SSL_|ERR_BAD_SSL|CERT_|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|certificate|EPROTO/i.test(text)) return "tls";
  return "unreachable";
}

async function probeOrigin(origin: string, fetch: Fetch, userAgent: string): Promise<ProbeResult> {
  let res: Response;
  try {
    res = await fetch(`${origin}/api/health`, {
      headers: { "User-Agent": userAgent, Accept: "application/json" },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch (error) {
    return fail(classifyFetchError(error), error instanceof Error ? error.message : String(error));
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return fail("not_nibloft", `HTTP ${res.status}`);
  }
  // A redirect to another address (http → https, a new domain) is followed: keep where it led.
  const landed = normalizeUrl(res.url || origin);
  let body: unknown;
  try {
    body = await res.json();
  } catch (error) {
    if (classifyFetchError(error) === "timeout") return fail("timeout");
    return fail("not_nibloft");
  }
  const health = body as { ok?: unknown; version?: unknown } | null;
  if (!landed.ok || typeof health !== "object" || health === null || health.ok !== true) return fail("not_nibloft");
  if (health.version !== undefined && health.version !== null && typeof health.version !== "string") return fail("not_nibloft");
  const insecure = landed.origin.startsWith("http:") && !isLoopback(landed.origin);
  return { ok: true, url: landed.origin, version: health.version ?? null, insecure };
}

/**
 * Asks `<origin>/api/health` for `{ ok: true }`. Without a scheme, https is tried first, then http (a server on the
 * local network often has no certificate), but only if https failed as unreachable or with a certificate error: a server
 * that doesn't answer at all isn't tried twice, which would double the wait.
 */
export async function probe(input: string, fetch: Fetch, appVersion: string): Promise<ProbeResult> {
  const first = normalizeUrl(input);
  if (!first.ok) return fail("invalid_url");
  const userAgent = `Nibloft-Desktop/${appVersion}`;
  const result = await probeOrigin(first.origin, fetch, userAgent);
  if (result.ok || input.includes("://") || (result.code !== "unreachable" && result.code !== "tls")) return result;
  const http = normalizeUrl(`http://${input.trim()}`);
  if (!http.ok) return result;
  const second = await probeOrigin(http.origin, fetch, userAgent);
  return second.ok ? second : result;
}
