// What kind of failure a check or a download met, from the errors electron-updater 6.8 throws. Only the kind reaches
// people (`i18n/main.ts` words it); the error itself goes to the log.
//
// - `offline`: the network or the server couldn't be reached (Chromium's `net::ERR_…`, Node's `E…` codes).
// - `not-found`: nothing to update from, yet or at all: the repository is private (GitHub answers 404 to everyone
//   else), there are no releases, the newest release has no desktop files (`latest-mac.yml`…) or not yet, or an
//   installer it lists isn't uploaded yet.
// - `other`: everything else (a manifest that doesn't parse, a checksum or signature that doesn't match, a full disk…).

import { withoutCredentials } from "./policy.js";

export type UpdateErrorKind = "offline" | "not-found" | "other";

const OFFLINE =
  /net::ERR_(INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|NETWORK_CHANGED|NETWORK_IO_SUSPENDED|NETWORK_ACCESS_DENIED|ADDRESS_UNREACHABLE|CONNECTION_(REFUSED|RESET|CLOSED|ABORTED|FAILED|TIMED_OUT)|TIMED_OUT|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|EMPTY_RESPONSE)|\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENETDOWN)\b/;

/** electron-updater's codes for "there is nothing there". */
const NOT_FOUND_CODES = new Set([
  "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
  "ERR_UPDATER_LATEST_VERSION_NOT_FOUND",
  "ERR_UPDATER_NO_PUBLISHED_VERSIONS",
  "ERR_UPDATER_ZIP_FILE_NOT_FOUND",
  "ERR_UPDATER_NO_FILES_PROVIDED",
  // An empty `releases.atom`: "No published versions on GitHub".
  "ERR_XML_MISSED_ELEMENT",
  "HTTP_ERROR_404",
]);

export function classifyUpdateError(error: unknown): UpdateErrorKind {
  const e = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; statusCode?: unknown; message?: unknown };
  const code = typeof e.code === "string" ? e.code : "";
  const message = typeof e.message === "string" ? e.message : String(error);
  // First: electron-updater wraps the cause's message into its own errors ("Unable to find latest version on GitHub…:
  // net::ERR_INTERNET_DISCONNECTED"), and a code that says "not found" can hide a network that is down.
  if (OFFLINE.test(code) || OFFLINE.test(message)) return "offline";
  if (NOT_FOUND_CODES.has(code) || e.statusCode === 404 || /\bHttpError: 404\b|^404 /m.test(message)) return "not-found";
  return "other";
}

/**
 * One line for the log: the code and the message's first line, without the response headers GitHub sends back, and
 * without a password in an address.
 */
export function describeError(error: unknown): string {
  const e = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; message?: unknown };
  const message = typeof e.message === "string" ? e.message : String(error);
  const code = typeof e.code === "string" ? `${e.code}: ` : "";
  return withoutCredentials(`${code}${message.split("\n")[0]}`);
}
