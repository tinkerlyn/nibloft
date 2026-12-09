import { posix } from "node:path";
import { MOBILE_CLIENT_ID, mobileRedirectUriSchema } from "@nibloft/shared";

export const MOBILE_CLIENT_NAME = "Nibloft for iPad";

const DEFAULT_REDIRECTS = ["https://nibloft.com/ipad/callback", "nibloft://oauth/callback"];

export function mobileRedirectsFromEnv(value?: string): string[] {
  const values = value === undefined ? DEFAULT_REDIRECTS : value.split(",").map((uri) => uri.trim());
  if (values.length > 10 || values.some((uri) => !mobileRedirectUriSchema.safeParse(uri).success))
    throw new Error(
      "MOBILE_OAUTH_REDIRECT_URIS must contain up to 10 comma-separated HTTPS or private-use callback URIs without credentials, queries or fragments.",
    );
  return [...new Set(values)];
}

export function mobileClient(config: { mobileOAuthRedirectUris?: string[] }) {
  return { clientId: MOBILE_CLIENT_ID, redirectUris: config.mobileOAuthRedirectUris ?? DEFAULT_REDIRECTS };
}

export function isReservedMobileName(name: string | undefined) {
  const folded =
    name
      ?.normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "") ?? "";
  return folded.includes("nibloftforipad") || folded.includes("nibloftipad");
}

/** Reserve the normalized callback and its descendants. Mobile approval still uses exact strings. */
export function isReservedMobileRedirect(uri: string, config: { mobileOAuthRedirectUris?: string[] }) {
  const callback = callbackTarget(uri);
  return (
    callback !== null &&
    [...DEFAULT_REDIRECTS, ...mobileClient(config).redirectUris].some((reserved) => {
      const target = callbackTarget(reserved);
      return target?.origin === callback.origin && (callback.path === target.path || callback.path.startsWith(target.path + "/"));
    })
  );
}

function callbackTarget(uri: string) {
  try {
    const url = new URL(uri);
    const host = url.hostname.replace(/\.+$/, "").toLowerCase();
    let path = url.pathname;
    while (/%[a-f0-9]{2}/i.test(path)) {
      // Decode escaped octets even if a different octet in the same path isn't valid UTF-8.
      path = path.replace(/%([a-f0-9]{2})/gi, (_, octet: string) => String.fromCharCode(Number.parseInt(octet, 16)));
    }
    const normalized = posix
      .normalize(path.replaceAll("\\", "/").replace(/;[^/]*/g, ""))
      .replace(/\/+$/, "")
      .toLowerCase();
    return { origin: `${url.protocol}//${host}:${url.port}`, path: normalized };
  } catch {
    return null;
  }
}
