import { apiError, ConnectionError } from "./errors";

export type WireRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxResponseBytes?: number;
  signal?: AbortSignal;
};
export type WireResponse = { status: number; headers: Record<string, string>; body: string };
/** The transport must disable redirect following, cookies and implicit credentials. */
export type WireTransport = (request: WireRequest) => Promise<WireResponse>;

export const controlResponseLimit = 256 * 1024;
export const defaultResponseLimit = 8 * 1024 * 1024;
export const defaultTimeoutMs = 8_000;

export const isRedirect = (status: number) => [301, 302, 303, 307, 308].includes(status);
export const successful = (status: number) => status >= 200 && status < 300;

export function json(response: WireResponse): unknown {
  try {
    return JSON.parse(response.body);
  } catch {
    throw new ConnectionError("malformed", { status: response.status });
  }
}

export function responseError(response: WireResponse, oauth = false): ConnectionError {
  let body: unknown;
  try {
    body = JSON.parse(response.body);
  } catch {
    // Status remains usable for a proxy error page.
  }
  return apiError(response.status, body, retryAfter(response.headers), oauth);
}

export function retryAfter(headers: WireResponse["headers"]): number | undefined {
  const value = headers["retry-after"];
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER);
  const date = Date.parse(value);
  const serverDate = Date.parse(headers.date ?? "");
  return Number.isFinite(date) && Number.isFinite(serverDate) ? Math.max(0, date - serverDate) : undefined;
}

export function assertActive(signal?: AbortSignal) {
  if (signal?.aborted) throw new ConnectionError("cancelled");
}

export function abortable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new ConnectionError("cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function receiveHttp(transport: WireTransport, request: WireRequest): Promise<WireResponse> {
  assertActive(request.signal);
  const maxResponseBytes = request.maxResponseBytes ?? defaultResponseLimit;
  if (
    !Number.isSafeInteger(maxResponseBytes) ||
    maxResponseBytes < 1 ||
    maxResponseBytes > 32 * 1024 * 1024 ||
    !Number.isFinite(request.timeoutMs) ||
    request.timeoutMs < 1 ||
    request.timeoutMs > 120_000
  )
    throw new ConnectionError("invalid_request");
  const response = await transport({ ...request, maxResponseBytes });
  assertActive(request.signal);
  const hasBody = request.method !== "HEAD" && response.status !== 204 && response.status !== 304;
  const declaredLength = Number(response.headers["content-length"]);
  if ((hasBody && declaredLength > maxResponseBytes) || exceedsUtf8Limit(response.body, maxResponseBytes)) {
    throw new ConnectionError("response_too_large", { status: response.status });
  }
  return response;
}

function exceedsUtf8Limit(body: string, limit: number) {
  if (body.length > limit) return true;
  if (body.length * 3 <= limit) return false;
  let bytes = 0;
  for (const scalar of body) {
    const first = scalar.charCodeAt(0);
    bytes += scalar.length === 2 ? 4 : first < 0x80 ? 1 : first < 0x800 ? 2 : 3;
    if (bytes > limit) return true;
  }
  return false;
}

export async function exchangeHttp(transport: WireTransport, request: WireRequest): Promise<WireResponse> {
  const response = await receiveHttp(transport, request);
  if (isRedirect(response.status)) throw new ConnectionError("redirect_blocked", { status: response.status });
  return response;
}
