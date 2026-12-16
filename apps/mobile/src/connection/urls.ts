import { ConnectionError } from "./errors";

// Reject paths that intermediaries can interpret differently after decoding or collapsing segments.
const ambiguousPath = /%(?:2f|5c|2e|25|23|3b|3f|0[0-9a-f]|1[0-9a-f]|7f)|[;]|\/\//i;
const controls = /[\u0000-\u0020\u007f\\]/u;
const loopback = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

export function parseWebUrl(input: string, allowLoopbackHttp = false): URL {
  if (controls.test(input) || !/^https?:\/\/[^/?#]+/i.test(input)) throw new ConnectionError("invalid_url");
  const authority = input.split(/[/?#]/, 3)[2];
  if (authority.includes("@")) throw new ConnectionError("invalid_url");
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new ConnectionError("invalid_url");
  }
  if (url.protocol !== "https:" && !(allowLoopbackHttp && url.protocol === "http:" && loopback.test(url.hostname))) {
    throw new ConnectionError("insecure_url");
  }
  if (url.username || url.password || !url.hostname || ambiguousPath.test(url.pathname)) throw new ConnectionError("invalid_url");
  return url;
}

export function normalizeServerUrl(input: string, allowLoopbackHttp = false): string {
  if (input.length > 2_048) throw new ConnectionError("invalid_url");
  const trimmed = input.trim();
  const address = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  if (/[?#]/.test(address)) throw new ConnectionError("invalid_url");
  const url = parseWebUrl(address, allowLoopbackHttp);
  const issuer = url.origin + url.pathname.replace(/\/$/, "");
  if (issuer.length > 2_048) throw new ConnectionError("invalid_url");
  return issuer;
}

export function containsUrl(issuer: string, url: URL): boolean {
  const base = new URL(issuer);
  const prefix = base.pathname.replace(/\/$/, "");
  return base.origin === url.origin && (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`));
}

export function pinnedUrl(issuer: string, address: string, allowLoopbackHttp: boolean): URL {
  const url = parseWebUrl(address, allowLoopbackHttp);
  if (address.includes("#") || !containsUrl(issuer, url)) throw new ConnectionError("outside_issuer");
  return url;
}

export function requestAddress(issuer: string, path: string, allowLoopbackHttp: boolean): URL {
  const address = path.startsWith("/") ? `${issuer}${path}` : path;
  return pinnedUrl(issuer, address, allowLoopbackHttp);
}

/** Only offer direct HTTPS card images on ordinary DNS hosts. Use the same canonical host for display and dispatch. */
export function externalCardImage(value: string | null, issuer?: string) {
  // linkCards slices strings at 2,000 characters. Never send a possibly truncated URL.
  if (!issuer || !value || value.length >= 2000 || value.includes("#") || /%(?![\da-f]{2})/i.test(value)) return;
  try {
    const url = parseWebUrl(value);
    const host = url.hostname;
    if (
      url.port ||
      url.href.length >= 2000 ||
      host === new URL(issuer).hostname.replace(/\.$/, "") ||
      host.length > 253 ||
      !/^[a-z0-9.-]+$/i.test(host) ||
      !/\.[a-z][a-z0-9-]+$/i.test(host) ||
      host.split(".").some((part) => !part || part.length > 63 || part.startsWith("-") || part.endsWith("-")) ||
      /\.(?:localhost|local|lan|home|internal|intranet|arpa|onion)$/i.test(host) ||
      /^\/(?:api\/attachments|file)\//i.test(url.pathname)
    )
      return;
    return { url: url.href, host };
  } catch {
    return;
  }
}
